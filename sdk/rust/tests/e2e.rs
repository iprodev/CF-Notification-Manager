//! End-to-end tests need NM_BASE_URL and NM_API_KEY (see sdk/e2e/run.sh); the others always run.

use cf_notifications::{
    verify_webhook, Content, FeedSyncState, NewKey, NewWebhook, NotificationClient, NotificationType, OpenSource,
    Patch, Repeat, ScheduleTarget, Scope, Target, Visibility, WebhookKind, WebhookPatch,
};
use serde_json::{json, Map, Value};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn uniq() -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    format!("rs-{nanos:x}")
}

/// Serves one request and returns its raw text.
async fn one_shot(response_body: &'static str, delay: Duration) -> (String, tokio::task::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let handle = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 8192];
        let mut raw = String::new();
        loop {
            let n = socket.read(&mut buf).await.unwrap();
            raw.push_str(&String::from_utf8_lossy(&buf[..n]));
            if let Some(idx) = raw.find("\r\n\r\n") {
                let len = raw[..idx]
                    .lines()
                    .find_map(|l| {
                        l.to_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap())
                    })
                    .unwrap_or(0);
                if raw.len() >= idx + 4 + len {
                    break;
                }
            }
            if n == 0 {
                break;
            }
        }
        tokio::time::sleep(delay).await;
        let resp = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
            response_body.len(),
            response_body
        );
        let _ = socket.write_all(resp.as_bytes()).await;
        raw
    });
    (url, handle)
}

#[tokio::test]
async fn timeout_is_reported() {
    let (url, _h) = one_shot("{}", Duration::from_secs(3)).await;
    let client = NotificationClient::builder(url).timeout(Duration::from_millis(200)).build();
    let err = client.health().await.unwrap_err();
    assert_eq!(err.code, "TIMEOUT");
}

#[tokio::test]
async fn patch_sends_nulls() {
    let body = r#"{"success":true,"data":{"id":"1","channel":"c","title":"T","body":"b","createdAt":1,"expiresAt":2}}"#;
    let (url, handle) = one_shot(body, Duration::ZERO).await;
    let client = NotificationClient::builder(url).api_key("k").build();
    client
        .update_notification(
            "c",
            "1",
            Patch { title: Some("T".into()), remove_url: true, remove_data: true, ..Default::default() },
        )
        .await
        .unwrap();
    let raw = handle.await.unwrap();
    assert!(raw.starts_with("PATCH /notifications/c/1 "));
    let sent: Value = serde_json::from_str(raw.split("\r\n\r\n").nth(1).unwrap()).unwrap();
    assert_eq!(sent, json!({"title": "T", "url": null, "data": null}));
}

#[tokio::test]
async fn writes_need_api_key() {
    let err =
        NotificationClient::new("http://127.0.0.1:9").notify("a", Content::new("t", "b"), None).await.unwrap_err();
    assert_eq!(err.code, "UNAUTHORIZED");
}

#[tokio::test]
async fn end_to_end() {
    let Ok(base) = std::env::var("NM_BASE_URL") else { return };
    if base.is_empty() {
        return;
    }
    let admin = NotificationClient::builder(&base).api_key(std::env::var("NM_API_KEY").unwrap()).build();
    let reader = NotificationClient::new(&base);
    let (a, b) = (uniq(), format!("{}b", uniq()));

    let mut sync = reader.sync(&[&a, &b]);
    let r = sync.sync().await.unwrap();
    assert!(r.notifications.is_empty());
    assert_eq!(r.missing.len(), 2);

    let mut data = Map::new();
    data.insert("n".into(), json!(1));
    let content = Content::new("One", "first\nsecond").text().data(data);
    let n1 = admin.notify(&a, content.clone(), Some(&format!("k-{a}"))).await.unwrap();
    let again = admin.notify(&a, content, Some(&format!("k-{a}"))).await.unwrap();
    assert_eq!(again.id, n1.id);
    assert_eq!(n1.body_text, "first\nsecond");

    let sent = admin
        .broadcast(
            Target::Channels(vec![a.clone(), b.clone()]),
            Content::new("Two", "<b>bold</b><script>x()</script>").kind(NotificationType::Warning),
            None,
        )
        .await
        .unwrap();
    assert_eq!(sent.sent, 2);

    let r = sync.sync().await.unwrap();
    assert_eq!(r.added.len(), 3);
    assert_eq!(r.poll_after, 5);
    assert!(r.notifications.iter().all(|n| !n.body.contains("script")));

    admin
        .update_notification(&a, &n1.id, Patch { title: Some("One!".into()), remove_data: true, ..Default::default() })
        .await
        .unwrap();
    let r = sync.sync().await.unwrap();
    assert_eq!(r.updated.len(), 1);
    assert_eq!(r.updated[0].title, "One!");
    assert!(r.updated[0].data.is_none());

    admin.delete_notification(&a, &n1.id).await.unwrap();
    assert_eq!(sync.sync().await.unwrap().removed, vec![n1.id.clone()]);

    assert_eq!(admin.clear_channel(&b).await.unwrap(), 1);
    let r = sync.sync().await.unwrap();
    assert_eq!(r.removed.len(), 1);
    assert_eq!(r.notifications.len(), 1);

    let saved: FeedSyncState = serde_json::from_str(&serde_json::to_string(&sync.state()).unwrap()).unwrap();
    let mut resumed = reader.sync_with_state(&[&b, &a], saved);
    assert_eq!(resumed.notifications().len(), 1);
    assert!(!resumed.sync().await.unwrap().changed());

    let page = reader.get_notifications(&a, None, 10, "desc", None).await.unwrap();
    assert_eq!(page.notifications.len(), 1);
    assert_eq!(reader.all_notifications(&a, None).await.unwrap().len(), 1);
    assert_eq!(reader.get_notification(&a, &page.notifications[0].id).await.unwrap().id, page.notifications[0].id);

    assert_eq!(admin.channel_stats(&a).await.unwrap().total, 1);
    assert!(admin.list_channels().await.unwrap().iter().any(|c| c.name == a));
    assert_eq!(admin.delete_channel(&a).await.unwrap(), 1);
    assert!(sync.sync().await.unwrap().notifications.is_empty());

    let err = admin.notify("BAD NAME", Content::new("t", "b"), None).await.unwrap_err();
    assert_eq!((err.code.as_str(), err.status), ("INVALID_CHANNEL", 400));
    let err = admin.notify("ok", Content::new("", "b"), None).await.unwrap_err();
    assert_eq!(err.details[0].path, "title");
    let err =
        NotificationClient::builder(&base).api_key("wrong-wrong-wrong").build().list_channels().await.unwrap_err();
    assert_eq!(err.status, 401);

    // watch(): stop after the first callback.
    let ch = uniq();
    admin.notify(&ch, Content::new("Watched", "x").text(), None).await.unwrap();
    let mut watcher = reader.sync(&[&ch]);
    let mut seen = None;
    tokio::select! {
        _ = watcher.watch(|r| seen = Some(r.notifications[0].title.clone()), |e| panic!("{e}")) => {}
        _ = tokio::time::sleep(Duration::from_secs(2)) => {}
    }
    assert_eq!(seen.as_deref(), Some("Watched"));
}

#[tokio::test]
async fn private_channels_and_scoped_keys() {
    let Ok(base) = std::env::var("NM_BASE_URL") else { return };
    if base.is_empty() {
        return;
    }
    let admin = NotificationClient::builder(&base).api_key(std::env::var("NM_API_KEY").unwrap()).build();
    let prefix = uniq();
    let ch = format!("{prefix}-a");
    assert_eq!(admin.create_channel_with(&ch, Visibility::Private).await.unwrap().visibility, Visibility::Private);
    admin.notify(&ch, Content::new("Secret", "x").text(), None).await.unwrap();

    let mut anon = NotificationClient::new(&base).sync(&[&ch]);
    let r = anon.sync().await.unwrap();
    assert!(r.notifications.is_empty());
    assert_eq!(r.missing, vec![ch.clone()]);

    let created = admin
        .create_key(&NewKey {
            name: "rust e2e".into(),
            scopes: vec![Scope::Read],
            channels: vec![format!("{prefix}-*")],
            expires_in_days: Some(1),
        })
        .await
        .unwrap();
    assert!(created.token.starts_with("nmk_"));
    let keyed = NotificationClient::builder(&base).api_key(&created.token).build();
    assert_eq!(keyed.session().await.unwrap().scopes, vec![Scope::Read]);
    let mut sync = keyed.sync(&[&ch]);
    let titles: Vec<String> = sync.sync().await.unwrap().notifications.into_iter().map(|n| n.title).collect();
    assert_eq!(titles, vec!["Secret".to_string()]);
    let err = keyed.notify(&ch, Content::new("t", "b"), None).await.unwrap_err();
    assert_eq!((err.code.as_str(), err.status), ("FORBIDDEN", 403));

    admin.set_channel_visibility(&ch, Visibility::Public).await.unwrap();
    assert_eq!(anon.sync().await.unwrap().notifications.len(), 1);
    admin.set_channel_visibility(&ch, Visibility::Private).await.unwrap();
    let r = anon.sync().await.unwrap();
    assert!(r.notifications.is_empty());
    assert_eq!(r.removed.len(), 1);

    assert!(admin.list_keys().await.unwrap().iter().any(|k| k.id == created.key.id));
    assert!(admin.revoke_key(&created.key.id).await.unwrap().revoked_at.is_some());
    assert_eq!(sync.sync().await.unwrap_err().status, 401);
}

#[tokio::test]
async fn templates_and_scheduling() {
    let Ok(base) = std::env::var("NM_BASE_URL") else { return };
    if base.is_empty() {
        return;
    }
    let admin = NotificationClient::builder(&base).api_key(std::env::var("NM_API_KEY").unwrap()).build();
    let (tpl, ch) = (format!("{}t", uniq()), format!("{}s", uniq()));

    let t = admin
        .put_template(&tpl, "Order {{orderId}} shipped", "Hi {{name|there}}", Some(json!({ "format": "text" })))
        .await
        .unwrap();
    assert_eq!(t.variables.iter().map(|v| v.name.as_str()).collect::<Vec<_>>(), ["name", "orderId"]);
    let n = admin.notify(&ch, Content::template(&tpl).var("orderId", 42), None).await.unwrap();
    assert_eq!((n.title.as_str(), n.body_text.as_str()), ("Order 42 shipped", "Hi there"));
    let err = admin.notify(&ch, Content::template(&tpl), None).await.unwrap_err();
    assert_eq!(err.details[0].path, "vars.orderId");

    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
    let once = admin
        .schedule(ScheduleTarget::Channel(ch.clone()), Content::new("Later", "x").text(), now + 2000, None, None)
        .await
        .unwrap();
    assert!(once.repeat.is_none());
    let weekly = admin
        .schedule(
            ScheduleTarget::Channel(ch.clone()),
            Content::template(&tpl).var("orderId", 7),
            now + 86_400_000,
            Some(Repeat::every("week").timezone("Europe/Stockholm").count(3)),
            None,
        )
        .await
        .unwrap();
    assert_eq!(weekly.title, "Order 7 shipped");
    assert!(admin.list_scheduled().await.unwrap().iter().any(|s| s.id == weekly.id));
    admin.cancel_scheduled(&weekly.id).await.unwrap();
    assert_eq!(admin.get_scheduled(&weekly.id).await.unwrap_err().status, 404);

    let mut sync = NotificationClient::new(&base).sync(&[&ch]);
    let mut found = false;
    for _ in 0..20 {
        found = sync.sync().await.unwrap().notifications.iter().any(|n| n.title == "Later");
        if found {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    assert!(found, "the scheduled notification was published");
    admin.delete_template(&tpl).await.unwrap();
}

#[test]
fn verify_webhook_checks_signature_and_age() {
    let body = br#"{"event":"webhook.test","webhookId":"wh_1"}"#;
    let sig = "v1=1cd7bd9cb356ca83c08e98a2ff35196fc27ee87515a54432941cf5c4f20e461f";
    assert!(verify_webhook("whsec_test-secret", body, "1700000000", sig, Duration::ZERO));
    assert!(!verify_webhook("whsec_test-secret", b"{}", "1700000000", sig, Duration::ZERO));
    assert!(!verify_webhook("whsec_other", body, "1700000000", sig, Duration::ZERO));
    assert!(!verify_webhook("whsec_test-secret", body, "1700000000", sig, Duration::from_secs(300)));
    assert!(!verify_webhook("whsec_test-secret", body, "", sig, Duration::ZERO));
}

#[tokio::test]
async fn delivery_and_webhooks() {
    let Ok(base) = std::env::var("NM_BASE_URL") else { return };
    let admin = NotificationClient::builder(&base).api_key(std::env::var("NM_API_KEY").unwrap()).build();
    let reader = NotificationClient::new(&base);
    let ch = uniq();
    let n = admin.notify(&ch, Content::new("Report", "Body").text(), None).await.unwrap();
    reader.report_opened(&ch, &n.id, OpenSource::Inbox).await.unwrap();
    reader.report_opened(&ch, &n.id, OpenSource::Fcm).await.unwrap();
    let report = admin.get_delivery(&ch, &n.id).await.unwrap();
    assert_eq!(report.totals.opened, 2);
    assert_eq!(report.transports.fcm.opened, 1);

    let hook = admin
        .create_webhook(
            &NewWebhook::new("rs", WebhookKind::Json, "https://hooks.example.org/rs").channels([ch.as_str()]),
        )
        .await
        .unwrap();
    assert!(hook.secret.as_deref().unwrap().starts_with("whsec_"));
    let patch =
        WebhookPatch { types: Some(Some(vec![NotificationType::Error])), rotate_secret: true, ..Default::default() };
    let updated = admin.update_webhook(&hook.id, &patch).await.unwrap();
    assert_eq!(updated.types, Some(vec![NotificationType::Error]));
    assert_ne!(updated.secret, hook.secret);
    let all = admin.update_webhook(&hook.id, &WebhookPatch { types: Some(None), ..Default::default() }).await.unwrap();
    assert_eq!(all.types, None);
    assert!(admin.list_webhooks().await.unwrap().iter().any(|w| w.id == hook.id));
    admin.test_webhook(&hook.id).await.unwrap();
    admin.delete_webhook(&hook.id).await.unwrap();
    assert_eq!(admin.get_webhook(&hook.id).await.unwrap_err().status, 404);
}
