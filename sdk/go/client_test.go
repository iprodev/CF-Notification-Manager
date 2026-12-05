package cfnotifications

// End-to-end tests run against a Worker when NM_BASE_URL and NM_API_KEY are set
// (see sdk/e2e/run.sh); the other tests always run.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestTimeoutIsAPIError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(500 * time.Millisecond)
	}))
	defer srv.Close()
	_, _, err := New(srv.URL, WithTimeout(50*time.Millisecond)).Health(context.Background())
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Code != "TIMEOUT" {
		t.Fatalf("want TIMEOUT, got %v", err)
	}
}

func TestWithTimeoutDoesNotMutateSharedClient(t *testing.T) {
	shared := &http.Client{Timeout: time.Minute}
	New("http://x", WithHTTPClient(shared), WithTimeout(time.Second))
	if shared.Timeout != time.Minute {
		t.Fatal("shared client was modified")
	}
}

func TestPatchEncodesNulls(t *testing.T) {
	var got map[string]interface{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&got)
		fmt.Fprint(w, `{"success":true,"data":{"id":"1"}}`)
	}))
	defer srv.Close()
	_, err := New(srv.URL, WithAPIKey("k")).UpdateNotification(context.Background(), "c", "1",
		Patch{Title: String("T"), RemoveURL: true, RemoveData: true})
	if err != nil {
		t.Fatal(err)
	}
	if got["title"] != "T" || got["url"] != nil || got["data"] != nil || len(got) != 3 {
		t.Fatalf("unexpected patch body: %v", got)
	}
	if _, ok := got["url"]; !ok {
		t.Fatal("url: null missing")
	}
}

func TestWritesNeedAPIKey(t *testing.T) {
	_, err := New("http://x").Notify(context.Background(), NotifyInput{Channel: "a", Title: "t", Body: "b"}, nil)
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Code != "UNAUTHORIZED" {
		t.Fatalf("want UNAUTHORIZED, got %v", err)
	}
}

func e2e(t *testing.T) (*Client, *Client) {
	base := os.Getenv("NM_BASE_URL")
	if base == "" {
		t.Skip("NM_BASE_URL not set")
	}
	return New(base, WithAPIKey(os.Getenv("NM_API_KEY"))), New(base)
}

func uniq() string { return fmt.Sprintf("go-%d", time.Now().UnixNano()) }

func TestEndToEnd(t *testing.T) {
	admin, reader := e2e(t)
	ctx := context.Background()
	a, b := uniq(), uniq()+"b"

	sync := reader.NewFeedSync([]string{a, b}, nil)
	r, err := sync.Sync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Notifications) != 0 || len(r.Missing) != 2 {
		t.Fatalf("unexpected first sync: %+v", r)
	}

	in := NotifyInput{Channel: a, Title: "One", Body: "first\nsecond", Format: "text", Data: map[string]interface{}{"n": 1}}
	n1, err := admin.Notify(ctx, in, &WriteOptions{IdempotencyKey: "k-" + a})
	if err != nil {
		t.Fatal(err)
	}
	again, err := admin.Notify(ctx, in, &WriteOptions{IdempotencyKey: "k-" + a})
	if err != nil || again.ID != n1.ID {
		t.Fatalf("idempotent retry: %v %v", again, err)
	}
	if n1.BodyText != "first\nsecond" {
		t.Fatalf("bodyText = %q", n1.BodyText)
	}

	sent, err := admin.Broadcast(ctx, BroadcastInput{Channels: []string{a, b}, Title: "Two", Body: "<b>bold</b><script>x()</script>"}, nil)
	if err != nil || sent.Sent != 2 {
		t.Fatalf("broadcast: %+v %v", sent, err)
	}

	r, err = sync.Sync(ctx)
	if err != nil || len(r.Added) != 3 || r.PollAfter != 5 {
		t.Fatalf("sync after publish: %+v %v", r, err)
	}
	for _, n := range r.Notifications {
		if strings.Contains(n.Body, "script") {
			t.Fatal("body not sanitized")
		}
	}

	if _, err := admin.UpdateNotification(ctx, a, n1.ID, Patch{Title: String("One!"), RemoveData: true}); err != nil {
		t.Fatal(err)
	}
	r, _ = sync.Sync(ctx)
	if len(r.Updated) != 1 || r.Updated[0].Title != "One!" || r.Updated[0].Data != nil {
		t.Fatalf("update not seen: %+v", r.Updated)
	}

	if err := admin.DeleteNotification(ctx, a, n1.ID); err != nil {
		t.Fatal(err)
	}
	r, _ = sync.Sync(ctx)
	if len(r.Removed) != 1 || r.Removed[0] != n1.ID {
		t.Fatalf("delete not seen: %+v", r.Removed)
	}

	if n, err := admin.ClearChannel(ctx, b); err != nil || n != 1 {
		t.Fatalf("clear: %d %v", n, err)
	}
	r, _ = sync.Sync(ctx)
	if len(r.Removed) != 1 || len(r.Notifications) != 1 {
		t.Fatalf("clear not seen: %+v", r)
	}

	// Resume from JSON state.
	raw, _ := json.Marshal(sync.State())
	var st FeedSyncState
	_ = json.Unmarshal(raw, &st)
	resumed := reader.NewFeedSync([]string{b, a}, &FeedSyncOptions{State: &st})
	if len(resumed.Notifications()) != 1 {
		t.Fatal("state not restored")
	}
	if r, err := resumed.Sync(ctx); err != nil || r.Changed {
		t.Fatalf("resumed sync: %+v %v", r, err)
	}

	page, err := reader.GetNotifications(ctx, a, &GetNotificationsOptions{Limit: 10})
	if err != nil || len(page.Notifications) != 1 {
		t.Fatalf("page: %+v %v", page, err)
	}
	count := 0
	_ = reader.IterateNotifications(ctx, a, nil, func(Notification) error { count++; return nil })
	merged, _ := reader.GetNotificationsFromChannels(ctx, []string{a, b}, nil)
	if count != 1 || len(merged.Notifications) != 1 {
		t.Fatalf("iterate=%d merged=%d", count, len(merged.Notifications))
	}

	stats, err := admin.ChannelStats(ctx, a)
	if err != nil || stats.Total != 1 {
		t.Fatalf("stats: %+v %v", stats, err)
	}
	if removed, err := admin.DeleteChannel(ctx, a); err != nil || removed != 1 {
		t.Fatalf("delete channel: %d %v", removed, err)
	}
	if r, _ := sync.Sync(ctx); len(r.Notifications) != 0 {
		t.Fatal("channel deletion not seen")
	}
}

func TestEndToEndErrors(t *testing.T) {
	admin, _ := e2e(t)
	ctx := context.Background()
	_, err := admin.Notify(ctx, NotifyInput{Channel: "BAD NAME", Title: "t", Body: "b"}, nil)
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Code != "INVALID_CHANNEL" || apiErr.HTTPStatus != 400 {
		t.Fatalf("want INVALID_CHANNEL, got %v", err)
	}
	_, err = admin.Notify(ctx, NotifyInput{Channel: "ok", Title: "", Body: "b"}, nil)
	if !errors.As(err, &apiErr) || len(apiErr.Details) == 0 || apiErr.Details[0].Path != "title" {
		t.Fatalf("want details for title, got %v", err)
	}
}

func TestWatchStops(t *testing.T) {
	admin, reader := e2e(t)
	ch := uniq()
	if _, err := admin.Notify(context.Background(), NotifyInput{Channel: ch, Title: "Watched", Body: "x", Format: "text"}, nil); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var got *SyncResult
	err := reader.NewFeedSync([]string{ch}, nil).Watch(ctx, func(r *SyncResult) { got = r; cancel() }, nil)
	if !errors.Is(err, context.Canceled) || got == nil || got.Notifications[0].Title != "Watched" {
		t.Fatalf("watch: %v %+v", err, got)
	}
}

func TestEndToEndPrivateChannels(t *testing.T) {
	admin, anonClient := e2e(t)
	ctx := context.Background()
	prefix := uniq() + "p"
	ch := prefix + "-a"
	created, err := admin.CreateChannel(ctx, ch, Private)
	if err != nil || created.Visibility != Private {
		t.Fatalf("create private: %+v %v", created, err)
	}
	if _, err := admin.Notify(ctx, NotifyInput{Channel: ch, Title: "Secret", Body: "x", Format: "text"}, nil); err != nil {
		t.Fatal(err)
	}

	anon := anonClient.NewFeedSync([]string{ch}, nil)
	r, err := anon.Sync(ctx)
	if err != nil || len(r.Notifications) != 0 || len(r.Missing) != 1 {
		t.Fatalf("anonymous sync should see nothing: %+v %v", r, err)
	}

	key, err := admin.CreateKey(ctx, CreateKeyInput{Name: "go e2e", Scopes: []Scope{ScopeRead}, Channels: []string{prefix + "-*"}})
	if err != nil || !strings.HasPrefix(key.Token, "nmk_") {
		t.Fatalf("create key: %+v %v", key, err)
	}
	reader := New(os.Getenv("NM_BASE_URL"), WithAPIKey(key.Token))
	if info, err := reader.Session(ctx); err != nil || len(info.Scopes) != 1 || info.Scopes[0] != ScopeRead {
		t.Fatalf("session: %+v %v", info, err)
	}
	sync := reader.NewFeedSync([]string{ch}, nil)
	if r, err := sync.Sync(ctx); err != nil || len(r.Notifications) != 1 || r.Notifications[0].Title != "Secret" {
		t.Fatalf("key sync: %+v %v", r, err)
	}
	_, err = reader.Notify(ctx, NotifyInput{Channel: ch, Title: "t", Body: "b"}, nil)
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Code != "FORBIDDEN" || apiErr.HTTPStatus != 403 {
		t.Fatalf("want FORBIDDEN, got %v", err)
	}

	if _, err := admin.SetChannelVisibility(ctx, ch, Public); err != nil {
		t.Fatal(err)
	}
	if r, err := anon.Sync(ctx); err != nil || len(r.Notifications) != 1 {
		t.Fatalf("public again: %+v %v", r, err)
	}
	if _, err := admin.SetChannelVisibility(ctx, ch, Private); err != nil {
		t.Fatal(err)
	}
	if r, err := anon.Sync(ctx); err != nil || len(r.Notifications) != 0 || len(r.Removed) != 1 {
		t.Fatalf("private again: %+v %v", r, err)
	}

	keys, err := admin.ListKeys(ctx)
	if err != nil || len(keys) == 0 {
		t.Fatalf("list keys: %v", err)
	}
	if revoked, err := admin.RevokeKey(ctx, key.Key.ID); err != nil || revoked.RevokedAt == nil {
		t.Fatalf("revoke: %+v %v", revoked, err)
	}
	if _, err := sync.Sync(ctx); !errors.As(err, &apiErr) || apiErr.HTTPStatus != 401 {
		t.Fatalf("want 401 after revoke, got %v", err)
	}
}

func TestEndToEndTemplatesAndScheduling(t *testing.T) {
	admin, reader := e2e(t)
	ctx := context.Background()
	tpl, ch := uniq()+"t", uniq()+"s"

	tm, err := admin.PutTemplate(ctx, tpl, TemplateInput{Title: "Order {{orderId}} shipped", Body: "Hi {{name|there}}", Format: "text"})
	if err != nil || len(tm.Variables) != 2 {
		t.Fatalf("put template: %+v %v", tm, err)
	}
	n, err := admin.Notify(ctx, NotifyInput{Channel: ch, Template: tpl, Vars: map[string]interface{}{"orderId": 42}}, nil)
	if err != nil || n.Title != "Order 42 shipped" || n.BodyText != "Hi there" {
		t.Fatalf("notify with template: %+v %v", n, err)
	}
	var apiErr *APIError
	if _, err := admin.Notify(ctx, NotifyInput{Channel: ch, Template: tpl}, nil); !errors.As(err, &apiErr) || apiErr.Details[0].Path != "vars.orderId" {
		t.Fatalf("missing variable: %v", err)
	}

	once, err := admin.Schedule(ctx, ScheduleInput{Channel: ch, Title: "Later", Body: "x", Format: "text", SendAt: time.Now().Add(2 * time.Second)}, nil)
	if err != nil || once.Repeat != nil {
		t.Fatalf("schedule once: %+v %v", once, err)
	}
	weekly, err := admin.Schedule(ctx, ScheduleInput{
		Channel: ch, Template: tpl, Vars: map[string]interface{}{"orderId": 7},
		SendAt: time.Now().Add(24 * time.Hour),
		Repeat: &Repeat{Every: "week", Timezone: "Europe/Stockholm", Count: 3},
	}, nil)
	if err != nil || weekly.Title != "Order 7 shipped" || weekly.Repeat.Count != 3 {
		t.Fatalf("schedule weekly: %+v %v", weekly, err)
	}
	if list, err := admin.ListScheduled(ctx); err != nil || len(list) == 0 {
		t.Fatalf("list: %v", err)
	}
	if err := admin.CancelScheduled(ctx, weekly.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.GetScheduled(ctx, weekly.ID); !errors.As(err, &apiErr) || apiErr.HTTPStatus != 404 {
		t.Fatalf("want 404 after cancel, got %v", err)
	}

	sync := reader.NewFeedSync([]string{ch}, nil)
	found := false
	for i := 0; i < 20 && !found; i++ {
		r, err := sync.Sync(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for _, x := range r.Notifications {
			found = found || x.Title == "Later"
		}
		if !found {
			time.Sleep(500 * time.Millisecond)
		}
	}
	if !found {
		t.Fatal("the scheduled notification was not published")
	}
	if err := admin.DeleteTemplate(ctx, tpl); err != nil {
		t.Fatal(err)
	}
}

func TestVerifyWebhook(t *testing.T) {
	body := []byte(`{"event":"webhook.test","webhookId":"wh_1"}`)
	sig := "v1=1cd7bd9cb356ca83c08e98a2ff35196fc27ee87515a54432941cf5c4f20e461f"
	if !VerifyWebhook("whsec_test-secret", body, "1700000000", sig, 0) {
		t.Fatal("valid signature rejected")
	}
	if VerifyWebhook("whsec_test-secret", append(body, ' '), "1700000000", sig, 0) {
		t.Fatal("changed body accepted")
	}
	if VerifyWebhook("whsec_other", body, "1700000000", sig, 0) {
		t.Fatal("wrong secret accepted")
	}
	if VerifyWebhook("whsec_test-secret", body, "1700000000", sig, 5*time.Minute) {
		t.Fatal("old request accepted")
	}
	if VerifyWebhook("whsec_test-secret", body, "", sig, 0) {
		t.Fatal("missing timestamp accepted")
	}
}

func TestWebhookPatchEncoding(t *testing.T) {
	b, _ := json.Marshal(WebhookPatch{AllTypes: true, Enabled: Bool(false)})
	if string(b) != `{"enabled":false,"types":null}` {
		t.Fatalf("got %s", b)
	}
}

func TestEndToEndDeliveryAndWebhooks(t *testing.T) {
	admin, reader := e2e(t)
	ctx := context.Background()
	ch := uniq()
	n, err := admin.Notify(ctx, NotifyInput{Channel: ch, Title: "Report", Body: "Body", Format: "text"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := reader.ReportOpened(ctx, ch, n.ID, ""); err != nil {
		t.Fatal(err)
	}
	if err := reader.ReportOpened(ctx, ch, n.ID, "fcm"); err != nil {
		t.Fatal(err)
	}
	report, err := admin.GetDelivery(ctx, ch, n.ID)
	if err != nil {
		t.Fatal(err)
	}
	if report.Totals.Opened != 2 || report.Transports.FCM.Opened != 1 || report.NotificationID != n.ID {
		t.Fatalf("report: %+v", report)
	}

	hook, err := admin.CreateWebhook(ctx, WebhookInput{Name: "go", Kind: "json", URL: "https://hooks.example.org/go", Channels: []string{ch}})
	if err != nil {
		t.Fatal(err)
	}
	if hook.Secret == nil || !strings.HasPrefix(*hook.Secret, "whsec_") || !hook.Enabled {
		t.Fatalf("webhook: %+v", hook)
	}
	updated, err := admin.UpdateWebhook(ctx, hook.ID, WebhookPatch{Types: []NotificationType{TypeError}, RotateSecret: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(updated.Types) != 1 || *updated.Secret == *hook.Secret {
		t.Fatalf("updated: %+v", updated)
	}
	list, err := admin.ListWebhooks(ctx)
	if err != nil || len(list) == 0 {
		t.Fatal("list", err)
	}
	if _, err := admin.TestWebhook(ctx, hook.ID); err != nil {
		t.Fatal(err)
	}
	if err := admin.DeleteWebhook(ctx, hook.ID); err != nil {
		t.Fatal(err)
	}
	_, err = admin.GetWebhook(ctx, hook.ID)
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.HTTPStatus != 404 {
		t.Fatalf("expected 404, got %v", err)
	}
}
