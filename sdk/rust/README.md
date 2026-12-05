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
