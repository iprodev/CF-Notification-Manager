// Package cfnotifications provides a read-only client for the Cloudflare
// Worker Notification API.
//
// No API key is required — GET /notifications/:channel is public.
//
// Usage:
//
//	client := cfnotifications.New("https://your-worker.workers.dev")
//
//	page, err := client.GetNotifications(ctx, "my-app", nil)
//	for _, n := range page.Notifications {
//	    fmt.Println(n.Title)
//	}
package cfnotifications

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

// ─── Types ────────────────────────────────────────────────────────────────────

// NotificationType is one of info, success, warning, error.
type NotificationType string

const (
	TypeInfo    NotificationType = "info"
	TypeSuccess NotificationType = "success"
	TypeWarning NotificationType = "warning"
	TypeError   NotificationType = "error"
)

// Notification represents a single notification returned by the API.
type Notification struct {
	ID        string                 `json:"id"`
	Channel   string                 `json:"channel"`
	Title     string                 `json:"title"`
	Body      string                 `json:"body"` // HTML string
	Type      NotificationType       `json:"type"`
	Data      map[string]interface{} `json:"data,omitempty"`
	CreatedAt int64                  `json:"createdAt"` // Unix ms
	ExpiresAt int64                  `json:"expiresAt"` // Unix ms
}

// CreatedAtTime returns CreatedAt as a time.Time.
func (n Notification) CreatedAtTime() time.Time {
	return time.UnixMilli(n.CreatedAt)
}

// PageMeta contains pagination metadata.
type PageMeta struct {
	Count   int    `json:"count"`
	Cursor  string `json:"cursor"`
	HasMore bool   `json:"hasMore"`
}

// NotificationPage is the result of a paginated list call.
type NotificationPage struct {
	Notifications []Notification
	Meta          PageMeta
}

// GetNotificationsOptions configures a GET /notifications/:channel request.
type GetNotificationsOptions struct {
	Type   NotificationType
	Limit  int    // 0 → server default (20)
	Order  string // "asc" | "desc" (empty → "desc")
	Cursor string
}

// ─── Error ────────────────────────────────────────────────────────────────────

// APIError is returned when the API responds with success=false.
type APIError struct {
	Code       string `json:"code"`
	Message    string `json:"message"`
	HTTPStatus int    `json:"-"`
}

func (e *APIError) Error() string {
	return fmt.Sprintf("[%s] %s (HTTP %d)", e.Code, e.Message, e.HTTPStatus)
}

// ─── Client ───────────────────────────────────────────────────────────────────

// Client is the read-only Cloudflare Worker Notification API client.
type Client struct {
	baseURL    string
	httpClient *http.Client
}

// Option configures a Client.
type Option func(*Client)

// WithHTTPClient replaces the default HTTP client.
func WithHTTPClient(hc *http.Client) Option {
	return func(c *Client) { c.httpClient = hc }
}

// WithTimeout sets a request timeout (default 10 s).
func WithTimeout(d time.Duration) Option {
	return func(c *Client) { c.httpClient.Timeout = d }
}

// New creates a new read-only Client.
func New(baseURL string, opts ...Option) *Client {
	c := &Client{
		baseURL:    strings.TrimRight(baseURL, "/"),
		httpClient: &http.Client{Timeout: 10 * time.Second},
	}
	for _, o := range opts {
		o(c)
	}
	return c
}

// ─── Read operations ──────────────────────────────────────────────────────────

// GetNotifications lists notifications for a channel (paginated).
func (c *Client) GetNotifications(ctx context.Context, channel string, opts *GetNotificationsOptions) (*NotificationPage, error) {
	params := url.Values{}
	if opts != nil {
		if opts.Type != ""   { params.Set("type",   string(opts.Type)) }
		if opts.Limit > 0    { params.Set("limit",  fmt.Sprint(opts.Limit)) }
		if opts.Order != ""  { params.Set("order",  opts.Order) }
		if opts.Cursor != "" { params.Set("cursor", opts.Cursor) }
	}

	path := fmt.Sprintf("/notifications/%s", url.PathEscape(channel))
	if len(params) > 0 {
		path += "?" + params.Encode()
	}

	var result struct {
		Data []Notification `json:"data"`
		Meta PageMeta       `json:"meta"`
	}
	if err := c.request(ctx, path, &result); err != nil {
		return nil, err
	}
	if result.Data == nil {
		result.Data = []Notification{}
	}
	return &NotificationPage{Notifications: result.Data, Meta: result.Meta}, nil
}

// GetNotification fetches a single notification by ID.
func (c *Client) GetNotification(ctx context.Context, channel, id string) (*Notification, error) {
	var result struct {
		Data Notification `json:"data"`
	}
	path := fmt.Sprintf("/notifications/%s/%s", url.PathEscape(channel), url.PathEscape(id))
	if err := c.request(ctx, path, &result); err != nil {
		return nil, err
	}
	return &result.Data, nil
}

// ─── Multi-channel ────────────────────────────────────────────────────────────

// MultiChannelResult holds the merged notifications and any per-channel errors.
type MultiChannelResult struct {
	Notifications []Notification
	Errors        map[string]error // channel → error
}

// GetNotificationsFromChannels fetches notifications from multiple channels
// concurrently using goroutines, merges the results, and sorts by createdAt
// descending (newest first).
//
// Channels that fail are recorded in MultiChannelResult.Errors.
// Returns an error only if every channel fails.
func (c *Client) GetNotificationsFromChannels(
	ctx      context.Context,
	channels []string,
	opts     *GetNotificationsOptions,
) (*MultiChannelResult, error) {
	if len(channels) == 0 {
		return &MultiChannelResult{}, nil
	}

	type chanResult struct {
		channel string
		page    *NotificationPage
		err     error
	}

	resultCh := make(chan chanResult, len(channels))

	for _, ch := range channels {
		ch := ch
		go func() {
			page, err := c.GetNotifications(ctx, ch, opts)
			resultCh <- chanResult{channel: ch, page: page, err: err}
		}()
	}

	var (
		all    []Notification
		errors = make(map[string]error)
	)

	for range channels {
		r := <-resultCh
		if r.err != nil {
			errors[r.channel] = r.err
		} else {
			all = append(all, r.page.Notifications...)
		}
	}
	close(resultCh)

	if len(all) == 0 && len(errors) == len(channels) {
		return nil, fmt.Errorf("cfnotifications: all channel requests failed")
	}

	sort.Slice(all, func(i, j int) bool {
		return all[i].CreatedAt > all[j].CreatedAt
	})

	return &MultiChannelResult{Notifications: all, Errors: errors}, nil
}

// ─── Pagination helper ────────────────────────────────────────────────────────

// IterateNotifications calls fn for every notification in a channel,
// fetching pages automatically. Return a non-nil error from fn to stop early.
func (c *Client) IterateNotifications(
	ctx     context.Context,
	channel string,
	opts    *GetNotificationsOptions,
	fn      func(Notification) error,
) error {
	o := &GetNotificationsOptions{Limit: 100}
	if opts != nil {
		o.Type  = opts.Type
		o.Order = opts.Order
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
			break
		}
		o.Cursor = page.Meta.Cursor
	}
	return nil
}

// ─── HTTP transport ───────────────────────────────────────────────────────────

func (c *Client) request(ctx context.Context, path string, out interface{}) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+path, bytes.NewReader(nil))
	if err != nil {
		return fmt.Errorf("cfnotifications: build request: %w", err)
	}
	req.Header.Set("Accept", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("cfnotifications: http: %w", err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return fmt.Errorf("cfnotifications: read body: %w", err)
	}

	var envelope struct {
		Success bool            `json:"success"`
		Data    json.RawMessage `json:"data"`
		Meta    json.RawMessage `json:"meta"`
		Error   *struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}

	if err := json.Unmarshal(raw, &envelope); err != nil {
		return fmt.Errorf("cfnotifications: parse response (HTTP %d): %w", resp.StatusCode, err)
	}

	if !envelope.Success {
		apiErr := &APIError{HTTPStatus: resp.StatusCode}
		if envelope.Error != nil {
			apiErr.Code    = envelope.Error.Code
			apiErr.Message = envelope.Error.Message
		} else {
			apiErr.Code    = "UNKNOWN"
			apiErr.Message = fmt.Sprintf("HTTP %d", resp.StatusCode)
		}
		return apiErr
	}

	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			return fmt.Errorf("cfnotifications: unmarshal response: %w", err)
		}
	}

	return nil
}
