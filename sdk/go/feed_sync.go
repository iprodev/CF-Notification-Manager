package cfnotifications

import (
	"context"
	"errors"
	"sort"
	"sync"
	"time"
)

// FeedSyncState is the JSON-serializable state of a FeedSync, for persistence.
type FeedSyncState struct {
	Version  int            `json:"version"`
	Channels []string       `json:"channels"`
	Cursor   string         `json:"cursor,omitempty"`
	Items    []Notification `json:"items"`
}

// FeedSyncOptions configures NewFeedSync.
type FeedSyncOptions struct {
	State *FeedSyncState // resume from saved state (ignored if the channels differ)
	Limit int            // changes per request and snapshot size, 1-100 (default 50)
}

// SyncResult describes what changed in one Sync.
type SyncResult struct {
	Notifications []Notification // active, newest first
	Added         []Notification
	Updated       []Notification
	Removed       []string // IDs
	Changed       bool
	PollAfter     int // seconds to wait before the next Sync
	Missing       []string
}

// FeedSync keeps a local, consistent copy of channels using Feed. It is safe for concurrent use.
type FeedSync struct {
	client   *Client
	channels []string
	limit    int

	mu        sync.Mutex
	items     map[string]Notification
	cursor    string
	pollAfter int
	missing   []string
}

// NewFeedSync creates a FeedSync for 1-50 channels.
func (c *Client) NewFeedSync(channels []string, opts *FeedSyncOptions) *FeedSync {
	s := &FeedSync{client: c, channels: uniqueSorted(channels), limit: 50, items: map[string]Notification{}, pollAfter: 60}
	if opts != nil {
		if opts.Limit > 0 {
			s.limit = opts.Limit
		}
		if st := opts.State; st != nil && equalStrings(uniqueSorted(st.Channels), s.channels) {
			s.cursor = st.Cursor
			for _, n := range st.Items {
				s.items[n.ID] = n
			}
		}
	}
	return s
}

// Cursor returns the current feed cursor.
func (s *FeedSync) Cursor() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cursor
}

// Notifications returns the active notifications, newest first.
func (s *FeedSync) Notifications() []Notification {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.activeLocked()
}

// State returns a snapshot for persistence (marshal it with encoding/json).
func (s *FeedSync) State() FeedSyncState {
	s.mu.Lock()
	defer s.mu.Unlock()
	items := make([]Notification, 0, len(s.items))
	for _, n := range s.items {
		items = append(items, n)
	}
	sortNewestFirst(items)
	return FeedSyncState{Version: 1, Channels: append([]string(nil), s.channels...), Cursor: s.cursor, Items: items}
}

// Sync fetches all pending changes (following HasMore) and applies them.
func (s *FeedSync) Sync(ctx context.Context) (*SyncResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	before := make(map[string]Notification, len(s.items))
	for id, n := range s.items {
		before[id] = n
	}

	var page *FeedResult
	for rounds := 0; rounds < 50; rounds++ {
		var err error
		page, err = s.client.Feed(ctx, s.channels, &FeedOptions{Since: s.cursor, Limit: s.limit})
		if err != nil {
			return nil, err
		}
		s.applyLocked(page)
		if !page.HasMore {
			break
		}
	}

	now := time.Now().UnixMilli()
	for id, n := range s.items {
		if n.ExpiresAt <= now {
			delete(s.items, id)
		}
	}
	if page.PollAfter > 0 {
		s.pollAfter = page.PollAfter
	}
	s.missing = page.Missing

	res := &SyncResult{PollAfter: s.pollAfter, Missing: s.missing}
	for id, n := range s.items {
		old, ok := before[id]
		switch {
		case !ok:
			res.Added = append(res.Added, n)
		case old.UpdatedAt != n.UpdatedAt:
			res.Updated = append(res.Updated, n)
		}
	}
	for id := range before {
		if _, ok := s.items[id]; !ok {
			res.Removed = append(res.Removed, id)
		}
	}
	sortNewestFirst(res.Added)
	sortNewestFirst(res.Updated)
	sort.Strings(res.Removed)
	res.Changed = len(res.Added)+len(res.Updated)+len(res.Removed) > 0
	res.Notifications = s.activeLocked()
	return res, nil
}

func (s *FeedSync) applyLocked(page *FeedResult) {
	if page.Reset || s.cursor == "" {
		s.items = map[string]Notification{}
	}
	// Cleared channels (any reason, including access_revoked) and channels the key can no
	// longer read (listed in Missing) lose their local notifications.
	gone := map[string]bool{}
	for _, c := range page.Cleared {
		gone[c.Channel] = true
	}
	for _, ch := range page.Missing {
		gone[ch] = true
	}
	if len(gone) > 0 {
		for id, n := range s.items {
			if gone[n.Channel] {
				delete(s.items, id)
			}
		}
	}
	for _, d := range page.Deleted {
		delete(s.items, d.ID)
	}
	for _, n := range page.Items {
		s.items[n.ID] = n
	}
	s.cursor = page.Cursor
}

func (s *FeedSync) activeLocked() []Notification {
	now := time.Now().UnixMilli()
	out := make([]Notification, 0, len(s.items))
	for _, n := range s.items {
		if n.ExpiresAt > now {
			out = append(out, n)
		}
	}
	sortNewestFirst(out)
	return out
}

// Watch syncs until ctx is cancelled. onChange runs after the first sync and
// whenever something changed. It waits PollAfter seconds between syncs, honours
// Retry-After and backs off on errors (1, 2, 4 … 15 minutes). onError may be nil.
// It returns ctx.Err() when stopped.
func (s *FeedSync) Watch(ctx context.Context, onChange func(*SyncResult), onError func(error)) error {
	first := true
	failures := 0
	for {
		var wait time.Duration
		res, err := s.Sync(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			failures++
			if onError != nil {
				onError(err)
			}
			wait = backoff(failures)
			var apiErr *APIError
			if errors.As(err, &apiErr) && apiErr.RetryAfter > 0 {
				wait = time.Duration(apiErr.RetryAfter) * time.Second
			}
		} else {
			failures = 0
			if first || res.Changed {
				onChange(res)
			}
			first = false
			wait = time.Duration(res.PollAfter) * time.Second
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}

func backoff(failures int) time.Duration {
	d := time.Minute
	for i := 1; i < failures && d < 15*time.Minute; i++ {
		d *= 2
	}
	if d > 15*time.Minute {
		d = 15 * time.Minute
	}
	return d
}

func uniqueSorted(in []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(in))
	for _, s := range in {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	sort.Strings(out)
	return out
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
