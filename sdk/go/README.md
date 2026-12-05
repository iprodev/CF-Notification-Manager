# Go SDK

Standard library only.

```bash
go get github.com/iprodev/cf-notification-manager/sdk/go@main
```

```go
import cfn "github.com/iprodev/cf-notification-manager/sdk/go"
```

## Keep in sync

```go
client := cfn.New("https://your-worker.workers.dev")
sync := client.NewFeedSync([]string{"my-shop", "server-alerts"}, &cfn.FeedSyncOptions{State: saved})

err := sync.Watch(ctx, func(r *cfn.SyncResult) {
	save(sync.State()) // JSON-serializable
	for _, n := range r.Added {
		fmt.Println(n.Type, n.Title, n.BodyText)
	}
}, func(err error) { log.Println(err) })
```

`Watch` blocks until `ctx` is cancelled. For a single sync, use `sync.Sync(ctx)`.

## Publish

```go
admin := cfn.New(url, cfn.WithAPIKey(os.Getenv("API_KEY")))
n, err := admin.Notify(ctx, cfn.NotifyInput{
	Channel: "my-shop", Title: "New order", Body: "Order #1042", Format: "text", Type: cfn.TypeSuccess,
}, &cfn.WriteOptions{IdempotencyKey: "order-1042"})

_, err = admin.Broadcast(ctx, cfn.BroadcastInput{Channels: []string{"shop-a", "shop-b"}, Title: "Maintenance", Body: "Tonight"}, nil)
_, err = admin.UpdateNotification(ctx, "my-shop", n.ID, cfn.Patch{Title: cfn.String("Order shipped"), RemoveURL: true})
```

Errors are `*cfn.APIError`, which has `Code`, `HTTPStatus`, `Details` and `RetryAfter`. Use `errors.As` to inspect them.

## Private channels and keys

Public channels need no key. For private channels pass a key with only the `read` scope; it is sent with every request:

```go
reader := cfnotifications.New(url, cfnotifications.WithAPIKey("nmk_…")) // read-only key

// With the master key (server side):
created, err := admin.CreateKey(ctx, cfnotifications.CreateKeyInput{
	Name: "Billing bot", Scopes: []cfnotifications.Scope{cfnotifications.ScopePublish}, Channels: []string{"billing-*"},
})
// created.Token is shown only once
admin.CreateChannel(ctx, "team-alerts", cfnotifications.Private)
admin.SetChannelVisibility(ctx, "team-alerts", cfnotifications.Public)
admin.RevokeKey(ctx, created.Key.ID)
info, err := reader.Session(ctx) // info.Scopes, info.Channels
```

Outside the key's scopes or channels you get an `*APIError` with code `FORBIDDEN` (403).

## Templates and scheduling

```go
admin.PutTemplate(ctx, "order-shipped", cfnotifications.TemplateInput{Title: "Order {{orderId}} shipped", Body: "Hi {{name|there}}", Format: "text"})
admin.Notify(ctx, cfnotifications.NotifyInput{Channel: "my-shop", Template: "order-shipped",
	Vars: map[string]interface{}{"orderId": 1042}}, nil)

s, err := admin.Schedule(ctx, cfnotifications.ScheduleInput{
	Channel: "team", Title: "Stand-up", Body: "In 10 minutes", SendAt: first,
	Repeat: &cfnotifications.Repeat{Every: "day", Timezone: "Europe/Stockholm", Count: 30},
}, nil)
admin.CancelScheduled(ctx, s.ID)
```

## Delivery reports and webhooks

```go
report, err := admin.GetDelivery(ctx, "my-shop", id)  // report.Totals.Sent, .Failed, .Opened …
err = client.ReportOpened(ctx, "my-shop", id, "inbox") // an open in your own UI

hook, err := admin.CreateWebhook(ctx, cfnotifications.WebhookInput{
	Name: "Backend", Kind: "json", URL: "https://api.example.com/hooks/notifications"})
// keep *hook.Secret on your server
```

Check json webhook requests with the raw body:

```go
http.HandleFunc("/hooks/notifications", func(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if !cfnotifications.VerifyWebhook(secret, body, r.Header.Get("X-Webhook-Timestamp"),
		r.Header.Get("X-Webhook-Signature"), 5*time.Minute) {
		http.Error(w, "bad signature", http.StatusUnauthorized)
		return
	}
	w.WriteHeader(http.StatusNoContent)
})
```
