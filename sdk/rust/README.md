# Rust SDK

An async crate built on `reqwest` (rustls, no OpenSSL), `serde` and `tokio`.

```toml
[dependencies]
cf-notifications = { git = "https://github.com/iprodev/CF-Notification-Manager" }
tokio = { version = "1", features = ["macros", "rt-multi-thread"] }
```

## Keep in sync

```rust
use cf_notifications::NotificationClient;

#[tokio::main]
async fn main() {
    let client = NotificationClient::new("https://your-worker.workers.dev");
    let mut sync = client.sync(&["my-shop", "server-alerts"]);
    sync.watch(
        |r| for n in &r.added { println!("{:?} {}: {}", n.kind, n.title, n.body_text) },
        |e| eprintln!("{e}"),
    )
    .await; // runs until the future is dropped (tokio::select!, task abort, …)
}
```

For a single sync, use `sync.sync().await?`. `sync.state()` is `Serialize`; save it and resume with `client.sync_with_state(&channels, state)`.

## Publish

```rust
use cf_notifications::{Content, NotificationClient, NotificationType, Patch, Target};

let admin = NotificationClient::builder(url).api_key(std::env::var("API_KEY").expect("API_KEY")).build();
let n = admin
    .notify("my-shop", Content::new("New order", "Order #1042").text().kind(NotificationType::Success), Some("order-1042"))
    .await?;
admin.broadcast(Target::Channels(vec!["shop-a".into(), "shop-b".into()]), Content::new("Maintenance", "Tonight"), None).await?;
admin.update_notification("my-shop", &n.id, Patch { title: Some("Order shipped".into()), remove_url: true, ..Default::default() }).await?;
```

Errors are `cf_notifications::Error`, which has `code`, `status`, `details` and `retry_after`.

## Private channels and keys

Public channels need no key. For private channels pass a key with only the `read` scope; it is sent with every request:

```rust
use cf_notifications::{NewKey, NotificationClient, Scope, Visibility};

let reader = NotificationClient::builder(url).api_key("nmk_…").build(); // read-only key

// With the master key (server side):
let created = admin
    .create_key(&NewKey { name: "Billing bot".into(), scopes: vec![Scope::Publish], channels: vec!["billing-*".into()], expires_in_days: Some(365) })
    .await?;
// created.token is shown only once
admin.create_channel_with("team-alerts", Visibility::Private).await?;
admin.set_channel_visibility("team-alerts", Visibility::Public).await?;
admin.revoke_key(&created.key.id).await?;
```

Outside the key's scopes or channels you get an `Error` with code `FORBIDDEN` (status 403).

## Templates and scheduling

```rust
use cf_notifications::{Content, Repeat, ScheduleTarget};

admin.put_template("order-shipped", "Order {{orderId}} shipped", "Hi {{name|there}}", Some(serde_json::json!({ "format": "text" }))).await?;
admin.notify("my-shop", Content::template("order-shipped").var("orderId", 1042), None).await?;

let s = admin
    .schedule(ScheduleTarget::Channel("team".into()), Content::new("Stand-up", "In 10 minutes"), first_ms,
              Some(Repeat::every("day").timezone("Europe/Stockholm").count(30)), None)
    .await?;
admin.cancel_scheduled(&s.id).await?;
```

## Delivery reports and webhooks

```rust
use cf_notifications::{verify_webhook, NewWebhook, OpenSource, WebhookKind};

let report = admin.get_delivery("my-shop", &id).await?;      // report.totals.sent, .opened …
client.report_opened("my-shop", &id, OpenSource::Inbox).await?;

let hook = admin
    .create_webhook(&NewWebhook::new("Backend", WebhookKind::Json, "https://api.example.com/hooks/notifications"))
    .await?;
// keep hook.secret on your server; check each request with the raw body:
let ok = verify_webhook(&secret, &body, timestamp_header, signature_header, Duration::from_secs(300));
```
