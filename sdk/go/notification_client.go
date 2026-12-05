// Package cfnotifications is the Go client for the Notification Manager API
// (Cloudflare Workers). It has no dependencies outside the standard library.
//
// Reading is public; writing needs an API key.
//
// Keep a local copy of several channels in sync with one request per poll:
//
//	client := cfnotifications.New("https://your-worker.workers.dev")
//	sync := client.NewFeedSync([]string{"my-shop", "server-alerts"}, nil)
//	err := sync.Watch(ctx, func(r *cfnotifications.SyncResult) {
//		for _, n := range r.Added {
//			fmt.Println(n.Title, n.BodyText)
//		}
//	}, nil)
//
// Publish (server side):
//
//	admin := cfnotifications.New(url, cfnotifications.WithAPIKey(os.Getenv("API_KEY")))
//	n, err := admin.Notify(ctx, cfnotifications.NotifyInput{
//		Channel: "my-shop", Title: "New order", Body: "Order #1042", Format: "text",
//	}, &cfnotifications.WriteOptions{IdempotencyKey: "order-1042"})
package cfnotifications

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Version of this SDK.
const Version = "2.0.0"

// maxResponseBytes caps how much of a response body is read.
const maxResponseBytes = 4 << 20

// ─── Types ────────────────────────────────────────────────────────────────────

// NotificationType is one of info, success, warning, error.
type NotificationType string

const (
	TypeInfo    NotificationType = "info"
	TypeSuccess NotificationType = "success"
	TypeWarning NotificationType = "warning"
	TypeError   NotificationType = "error"
)

// Notification as returned by the API.
type Notification struct {
	ID        string                 `json:"id"`
	Channel   string                 `json:"channel"`
	Title     string                 `json:"title"`
	Body      string                 `json:"body"`     // sanitized HTML
	BodyText  string                 `json:"bodyText"` // plain-text version of Body
	Type      NotificationType       `json:"type"`
	URL       string                 `json:"url,omitempty"`
	Data      map[string]interface{} `json:"data,omitempty"`
	CreatedAt int64                  `json:"createdAt"` // Unix ms
	UpdatedAt int64                  `json:"updatedAt"` // Unix ms
	ExpiresAt int64                  `json:"expiresAt"` // Unix ms
}

// CreatedAtTime returns CreatedAt as a time.Time.
func (n Notification) CreatedAtTime() time.Time { return time.UnixMilli(n.CreatedAt) }

// ExpiresAtTime returns ExpiresAt as a time.Time.
func (n Notification) ExpiresAtTime() time.Time { return time.UnixMilli(n.ExpiresAt) }

// Expired reports whether the notification has passed its expiry time.
func (n Notification) Expired() bool { return n.ExpiresAt <= time.Now().UnixMilli() }

// ChannelStats holds active notification counts.
type ChannelStats struct {
	Total  int                      `json:"total"`
	ByType map[NotificationType]int `json:"byType"`
}

// Channel with its counts.
type Channel struct {
	Name           string       `json:"name"`
	CreatedAt      int64        `json:"createdAt"`
	TotalSent      int          `json:"totalSent"`
	LastActivityAt *int64       `json:"lastActivityAt"`
	Stats          ChannelStats `json:"stats"`
}

// PageMeta contains pagination metadata for GetNotifications.
type PageMeta struct {
	Count   int    `json:"count"`
	Cursor  string `json:"cursor"`
	HasMore bool   `json:"hasMore"`
}

// NotificationPage is one page of GetNotifications.
type NotificationPage struct {
	Notifications []Notification
	Meta          PageMeta
}

// GetNotificationsOptions configures GetNotifications.
type GetNotificationsOptions struct {
	Type   NotificationType
	Limit  int    // 0 → server default (20)
	Order  string // "asc" | "desc" (empty → "desc")
	Cursor string
}

// FeedOptions configures Feed.
type FeedOptions struct {
	Since string // meta cursor from the previous Feed call; empty for a snapshot
	Limit int    // 1-100, 0 → server default (50)
}

// Removal describes a notification removed since the cursor.
type Removal struct {
	Channel string `json:"channel"`
	ID      string `json:"id"`
	Reason  string `json:"reason"` // deleted | expired | evicted
}

// Clear describes a channel that was emptied or deleted since the cursor.
type Clear struct {
	Channel string `json:"channel"`
	Reason  string `json:"reason"` // cleared | channel_deleted
}

// FeedResult is the response of Feed.
type FeedResult struct {
	Items     []Notification
	Deleted   []Removal
	Cleared   []Clear
	Cursor    string
	HasMore   bool
	Reset     bool
	Missing   []string
	PollAfter int // seconds
}

// NotifyInput is the body of Notify.
type NotifyInput struct {
	Channel string                 `json:"channel"`
	Title   string                 `json:"title"`
	Body    string                 `json:"body"`
	Format  string                 `json:"format,omitempty"` // "html" (default) or "text"
	Type    NotificationType       `json:"type,omitempty"`
	URL     string                 `json:"url,omitempty"`
	Data    map[string]interface{} `json:"data,omitempty"`
	TTL     int                    `json:"ttl,omitempty"` // seconds, >= 60
}

// BroadcastInput is the body of Broadcast. Set either Channels or All.
type BroadcastInput struct {
	Channels []string               `json:"channels,omitempty"`
	All      bool                   `json:"all,omitempty"`
	Title    string                 `json:"title"`
	Body     string                 `json:"body"`
	Format   string                 `json:"format,omitempty"`
	Type     NotificationType       `json:"type,omitempty"`
	URL      string                 `json:"url,omitempty"`
	Data     map[string]interface{} `json:"data,omitempty"`
	TTL      int                    `json:"ttl,omitempty"`
}

// BroadcastResult is the response of Broadcast.
type BroadcastResult struct {
	Sent          int      `json:"sent"`
	Channels      []string `json:"channels"`
	Notifications []struct {
		Channel string `json:"channel"`
		ID      string `json:"id"`
	} `json:"notifications"`
}

// Patch lists the fields to change in UpdateNotification. Nil pointers are left unchanged.
type Patch struct {
	Title      *string
	Body       *string
	Format     *string
	Type       *NotificationType
	URL        *string
	Data       map[string]interface{}
	RemoveURL  bool // sends "url": null
	RemoveData bool // sends "data": null
}

// WriteOptions configures Notify and Broadcast.
type WriteOptions struct {
	// IdempotencyKey makes retries safe: the same key and body within 24 hours
	// returns the original result instead of sending again.
	IdempotencyKey string
}

// String returns a pointer to s, for Patch fields.
func String(s string) *string { return &s }

// ─── Errors ───────────────────────────────────────────────────────────────────

// ErrorDetail is one validation problem.
type ErrorDetail struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

// APIError is returned for API errors and for TIMEOUT / NETWORK_ERROR / PARSE_ERROR.
type APIError struct {
	Code       string
	Message    string
	HTTPStatus int
	Details    []ErrorDetail
	RetryAfter int // seconds; 0 if the server did not send Retry-After
}

func (e *APIError) Error() string {
	return fmt.Sprintf("[%s] %s (HTTP %d)", e.Code, e.Message, e.HTTPStatus)
}

// ─── Client ───────────────────────────────────────────────────────────────────

// Client talks to one deployment of the API. It is safe for concurrent use.
type Client struct {
	baseURL    string
	apiKey     string
	userAgent  string
	httpClient *http.Client
}

// Option configures a Client.
type Option func(*Client)

// WithHTTPClient replaces the default HTTP client.
func WithHTTPClient(hc *http.Client) Option {
	return func(c *Client) {
		if hc != nil {
			c.httpClient = hc
		}
	}
}

// WithTimeout sets the request timeout (default 15 s) without changing a shared client.
func WithTimeout(d time.Duration) Option {
	return func(c *Client) {
		copied := *c.httpClient
		copied.Timeout = d
		c.httpClient = &copied
	}
}

// WithAPIKey sets the key used by write methods.
func WithAPIKey(key string) Option { return func(c *Client) { c.apiKey = key } }

// WithUserAgent sets the User-Agent header.
func WithUserAgent(ua string) Option { return func(c *Client) { c.userAgent = ua } }

// New creates a Client for baseURL (for example https://name.account.workers.dev).
func New(baseURL string, opts ...Option) *Client {
	c := &Client{
		baseURL:    strings.TrimRight(baseURL, "/"),
		userAgent:  "cf-notifications-go/" + Version,
		httpClient: &http.Client{Timeout: 15 * time.Second},
	}
	for _, o := range opts {
		o(c)
	}
	return c
}

// ─── Reading ──────────────────────────────────────────────────────────────────

// Feed returns a snapshot (no Since) or the changes after Since, for up to 50 channels.
func (c *Client) Feed(ctx context.Context, channels []string, opts *FeedOptions) (*FeedResult, error) {
	if len(channels) == 0 {
		return nil, errors.New("cfnotifications: channels must not be empty")
	}
	params := url.Values{"channels": {strings.Join(channels, ",")}}
	if opts != nil {
		if opts.Since != "" {
			params.Set("since", opts.Since)
		}
		if opts.Limit > 0 {
			params.Set("limit", strconv.Itoa(opts.Limit))
		}
	}
	var out struct {
		Data struct {
			Items   []Notification `json:"items"`
			Deleted []Removal      `json:"deleted"`
			Cleared []Clear        `json:"cleared"`
		} `json:"data"`
		Meta struct {
			Cursor    string   `json:"cursor"`
			HasMore   bool     `json:"hasMore"`
			Reset     bool     `json:"reset"`
			Missing   []string `json:"missing"`
			PollAfter int      `json:"pollAfter"`
		} `json:"meta"`
	}
	if err := c.do(ctx, http.MethodGet, "/feed?"+params.Encode(), nil, false, "", &out); err != nil {
		return nil, err
	}
	return &FeedResult{
		Items:     out.Data.Items,
		Deleted:   out.Data.Deleted,
		Cleared:   out.Data.Cleared,
		Cursor:    out.Meta.Cursor,
		HasMore:   out.Meta.HasMore,
		Reset:     out.Meta.Reset,
		Missing:   out.Meta.Missing,
		PollAfter: out.Meta.PollAfter,
	}, nil
}

// GetNotifications returns one page of a channel.
func (c *Client) GetNotifications(ctx context.Context, channel string, opts *GetNotificationsOptions) (*NotificationPage, error) {
	params := url.Values{}
	if opts != nil {
		if opts.Type != "" {
			params.Set("type", string(opts.Type))
		}
		if opts.Limit > 0 {
			params.Set("limit", strconv.Itoa(opts.Limit))
		}
		if opts.Order != "" {
			params.Set("order", opts.Order)
		}
		if opts.Cursor != "" {
			params.Set("cursor", opts.Cursor)
		}
	}
	path := "/notifications/" + url.PathEscape(channel)
	if len(params) > 0 {
		path += "?" + params.Encode()
	}
	var out struct {
		Data []Notification `json:"data"`
		Meta PageMeta       `json:"meta"`
	}
	if err := c.do(ctx, http.MethodGet, path, nil, false, "", &out); err != nil {
		return nil, err
	}
	if out.Data == nil {
		out.Data = []Notification{}
	}
	return &NotificationPage{Notifications: out.Data, Meta: out.Meta}, nil
}

// GetNotification fetches one notification.
func (c *Client) GetNotification(ctx context.Context, channel, id string) (*Notification, error) {
	var out struct {
		Data Notification `json:"data"`
	}
	path := "/notifications/" + url.PathEscape(channel) + "/" + url.PathEscape(id)
	if err := c.do(ctx, http.MethodGet, path, nil, false, "", &out); err != nil {
		return nil, err
	}
	return &out.Data, nil
}

// IterateNotifications calls fn for every notification of a channel, page by page.
// Return an error from fn to stop early.
func (c *Client) IterateNotifications(ctx context.Context, channel string, opts *GetNotificationsOptions, fn func(Notification) error) error {
	o := &GetNotificationsOptions{Limit: 100}
	if opts != nil {
		o.Type, o.Order = opts.Type, opts.Order
	}
	for {
		page, err := c.GetNotifications(ctx, channel, o)
		if err != nil {
			return err
		}
		for _, n := range page.Notifications {
			if err := fn(n); err != nil {
				return err
			}
		}
		if !page.Meta.HasMore || page.Meta.Cursor == "" {
			return nil
		}
		o.Cursor = page.Meta.Cursor
	}
}

// MultiChannelResult is returned by GetNotificationsFromChannels.
type MultiChannelResult struct {
	Notifications []Notification
	Errors        map[string]error // kept for v1 compatibility; always empty now
	Missing       []string
}

// GetNotificationsFromChannels returns the newest notifications of several channels,
// newest first, using one Feed request. opts.Limit caps the merged list (max 100).
func (c *Client) GetNotificationsFromChannels(ctx context.Context, channels []string, opts *GetNotificationsOptions) (*MultiChannelResult, error) {
	if len(channels) == 0 {
		return &MultiChannelResult{Errors: map[string]error{}}, nil
	}
	limit := 50
	if opts != nil && opts.Limit > 0 {
		limit = opts.Limit
	}
	if limit > 100 {
		limit = 100
	}
	res, err := c.Feed(ctx, channels, &FeedOptions{Limit: limit})
	if err != nil {
		return nil, err
	}
	out := make([]Notification, 0, len(res.Items))
	for _, n := range res.Items {
		if opts == nil || opts.Type == "" || n.Type == opts.Type {
			out = append(out, n)
		}
	}
	sortNewestFirst(out)
	return &MultiChannelResult{Notifications: out, Errors: map[string]error{}, Missing: res.Missing}, nil
}

// Health returns the service status and version.
func (c *Client) Health(ctx context.Context) (status, version string, err error) {
	var out struct {
		Data struct {
			Status  string `json:"status"`
			Version string `json:"version"`
		} `json:"data"`
	}
	if err := c.do(ctx, http.MethodGet, "/health", nil, false, "", &out); err != nil {
		return "", "", err
	}
	return out.Data.Status, out.Data.Version, nil
}

// ─── Writing (API key required) ───────────────────────────────────────────────

// Notify sends a notification to one channel.
func (c *Client) Notify(ctx context.Context, in NotifyInput, opts *WriteOptions) (*Notification, error) {
	var out struct {
		Data Notification `json:"data"`
	}
	if err := c.do(ctx, http.MethodPost, "/notify", in, true, idemKey(opts), &out); err != nil {
		return nil, err
	}
	return &out.Data, nil
}

// Broadcast sends the same notification to in.Channels, or to every channel when in.All is true.
func (c *Client) Broadcast(ctx context.Context, in BroadcastInput, opts *WriteOptions) (*BroadcastResult, error) {
	if (len(in.Channels) > 0) == in.All {
		return nil, errors.New("cfnotifications: set either Channels or All")
	}
	var out struct {
		Data BroadcastResult `json:"data"`
	}
	if err := c.do(ctx, http.MethodPost, "/broadcast", in, true, idemKey(opts), &out); err != nil {
		return nil, err
	}
	return &out.Data, nil
}

// UpdateNotification edits a notification. Its expiry does not change.
func (c *Client) UpdateNotification(ctx context.Context, channel, id string, p Patch) (*Notification, error) {
	body := map[string]interface{}{}
	if p.Title != nil {
		body["title"] = *p.Title
	}
	if p.Body != nil {
		body["body"] = *p.Body
	}
	if p.Format != nil {
		body["format"] = *p.Format
	}
	if p.Type != nil {
		body["type"] = *p.Type
	}
	if p.RemoveURL {
		body["url"] = nil
	} else if p.URL != nil {
		body["url"] = *p.URL
	}
	if p.RemoveData {
		body["data"] = nil
	} else if p.Data != nil {
		body["data"] = p.Data
	}
	var out struct {
		Data Notification `json:"data"`
	}
	path := "/notifications/" + url.PathEscape(channel) + "/" + url.PathEscape(id)
	if err := c.do(ctx, http.MethodPatch, path, body, true, "", &out); err != nil {
		return nil, err
	}
	return &out.Data, nil
}

// DeleteNotification deletes one notification.
func (c *Client) DeleteNotification(ctx context.Context, channel, id string) error {
	path := "/notifications/" + url.PathEscape(channel) + "/" + url.PathEscape(id)
	return c.do(ctx, http.MethodDelete, path, nil, true, "", nil)
}

// ClearChannel deletes every notification in a channel and returns how many were deleted.
func (c *Client) ClearChannel(ctx context.Context, channel string) (int, error) {
	var out struct {
		Data struct {
			Deleted int `json:"deleted"`
		} `json:"data"`
	}
	err := c.do(ctx, http.MethodDelete, "/notifications/"+url.PathEscape(channel), nil, true, "", &out)
	return out.Data.Deleted, err
}

// ListChannels returns all channels with counts.
func (c *Client) ListChannels(ctx context.Context) ([]Channel, error) {
	var out struct {
		Data []Channel `json:"data"`
	}
	err := c.do(ctx, http.MethodGet, "/channels", nil, true, "", &out)
	return out.Data, err
}

// CreateChannel creates a channel; it is not an error if it already exists.
func (c *Client) CreateChannel(ctx context.Context, name string) (*Channel, error) {
	var out struct {
		Data Channel `json:"data"`
	}
	if err := c.do(ctx, http.MethodPost, "/channels", map[string]string{"name": name}, true, "", &out); err != nil {
		return nil, err
	}
	return &out.Data, nil
}

// DeleteChannel deletes a channel and returns how many notifications were removed.
func (c *Client) DeleteChannel(ctx context.Context, name string) (int, error) {
	var out struct {
		Data struct {
			NotificationsRemoved int `json:"notificationsRemoved"`
		} `json:"data"`
	}
	err := c.do(ctx, http.MethodDelete, "/channels/"+url.PathEscape(name), nil, true, "", &out)
	return out.Data.NotificationsRemoved, err
}

// ChannelStats returns active counts for one channel.
func (c *Client) ChannelStats(ctx context.Context, name string) (*ChannelStats, error) {
	var out struct {
		Data ChannelStats `json:"data"`
	}
	if err := c.do(ctx, http.MethodGet, "/channels/"+url.PathEscape(name)+"/stats", nil, true, "", &out); err != nil {
		return nil, err
	}
	return &out.Data, nil
}

// ─── Transport ────────────────────────────────────────────────────────────────

func idemKey(opts *WriteOptions) string {
	if opts == nil {
		return ""
	}
	return opts.IdempotencyKey
}

func (c *Client) do(ctx context.Context, method, path string, body interface{}, auth bool, idempotencyKey string, out interface{}) error {
	var reader io.Reader
	if body != nil {
		buf, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("cfnotifications: encode request: %w", err)
		}
		reader = bytes.NewReader(buf)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, reader)
	if err != nil {
		return fmt.Errorf("cfnotifications: build request: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", c.userAgent)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if auth {
		if c.apiKey == "" {
			return &APIError{Code: "UNAUTHORIZED", Message: "this method needs WithAPIKey"}
		}
		req.Header.Set("Authorization", "Bearer "+c.apiKey)
	}
	if idempotencyKey != "" {
		req.Header.Set("Idempotency-Key", idempotencyKey)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return transportError(err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if err != nil {
		return transportError(err)
	}
	retryAfter, _ := strconv.Atoi(resp.Header.Get("Retry-After"))

	var envelope struct {
		Success bool `json:"success"`
		Error   *struct {
			Code    string        `json:"code"`
			Message string        `json:"message"`
			Details []ErrorDetail `json:"details"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		snippet := string(raw)
		if len(snippet) > 200 {
			snippet = snippet[:200]
		}
		return &APIError{Code: "PARSE_ERROR", Message: "invalid JSON: " + snippet, HTTPStatus: resp.StatusCode, RetryAfter: retryAfter}
	}
	if !envelope.Success {
		e := &APIError{Code: "UNKNOWN", Message: fmt.Sprintf("HTTP %d", resp.StatusCode), HTTPStatus: resp.StatusCode, RetryAfter: retryAfter}
		if envelope.Error != nil {
			e.Code, e.Message, e.Details = envelope.Error.Code, envelope.Error.Message, envelope.Error.Details
		}
		return e
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			return &APIError{Code: "PARSE_ERROR", Message: err.Error(), HTTPStatus: resp.StatusCode}
		}
	}
	return nil
}

func transportError(err error) error {
	var netErr net.Error
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &netErr) && netErr.Timeout()) {
		return &APIError{Code: "TIMEOUT", Message: err.Error()}
	}
	if errors.Is(err, context.Canceled) {
		return err
	}
	return &APIError{Code: "NETWORK_ERROR", Message: err.Error()}
}

func sortNewestFirst(list []Notification) {
	sort.SliceStable(list, func(i, j int) bool { return list[i].CreatedAt > list[j].CreatedAt })
}
