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
