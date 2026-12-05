//! Client for the Notification Manager API (Cloudflare Workers).
//!
//! Public channels can be read without a key. Private channels need a key with the
//! `read` scope; writing needs `publish` or `manage` (or the master API key). Give
//! apps only read-only keys ([`NotificationClient::create_key`]).
//!
//! ```no_run
//! use cf_notifications::NotificationClient;
//!
//! # async fn run() -> Result<(), cf_notifications::Error> {
//! let client = NotificationClient::new("https://your-worker.workers.dev");
//! let mut sync = client.sync(&["my-shop", "server-alerts"]);
//! let result = sync.sync().await?;
//! for n in &result.added {
//!     println!("{}: {}", n.title, n.body_text);
//! }
//! // wait result.poll_after seconds, then call sync.sync() again — or use sync.watch(...)
//! # Ok(()) }
//! ```

mod sync;

pub use sync::{FeedSync, FeedSyncState, SyncResult};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::fmt;
use std::time::Duration;

/// Version of this crate.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

// ─── Models ───────────────────────────────────────────────────────────────────

/// Notification severity.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum NotificationType {
    #[default]
    Info,
    Success,
    Warning,
    Error,
}

/// A notification as returned by the API. Times are Unix milliseconds.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    pub id: String,
    pub channel: String,
    pub title: String,
    /// Sanitized HTML. Use `body_text` where HTML cannot be rendered.
    pub body: String,
    /// Plain-text version of `body`.
    #[serde(default)]
    pub body_text: String,
    #[serde(default, rename = "type")]
    pub kind: NotificationType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Map<String, Value>>,
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
    pub expires_at: i64,
}

impl Notification {
    /// Whether the notification has passed its expiry time.
    pub fn is_expired(&self) -> bool {
        self.expires_at <= now_millis()
    }
}

/// A removed notification reported by `/feed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Removal {
    pub channel: String,
    pub id: String,
    /// `deleted`, `expired` or `evicted`.
    pub reason: String,
}

/// A channel that was emptied or deleted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Clear {
    pub channel: String,
    /// `cleared`, `channel_deleted` or `access_revoked`.
    pub reason: String,
}

/// Response of `/feed`.
#[derive(Debug, Clone)]
pub struct FeedResult {
    pub items: Vec<Notification>,
    pub deleted: Vec<Removal>,
    pub cleared: Vec<Clear>,
    pub cursor: String,
    pub has_more: bool,
    pub reset: bool,
    pub missing: Vec<String>,
    /// Seconds to wait before the next call.
    pub poll_after: u64,
}

/// One page of `GET /notifications/:channel`.
#[derive(Debug, Clone)]
pub struct NotificationPage {
    pub notifications: Vec<Notification>,
    pub has_more: bool,
    pub cursor: Option<String>,
}

/// Active notification counts.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelStats {
    #[serde(default)]
    pub total: u64,
    #[serde(default)]
    pub by_type: std::collections::HashMap<NotificationType, u64>,
}

/// Who can read a channel: anyone who knows the name, or only keys with read access.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Visibility {
    #[default]
    Public,
    Private,
}

impl Visibility {
    fn as_str(self) -> &'static str {
        match self {
            Visibility::Public => "public",
            Visibility::Private => "private",
        }
    }
}

/// A permission of an API key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    /// Read private channels.
    Read,
    /// Send, edit and delete notifications.
    Publish,
    /// List, create, clear and delete channels; change visibility.
    Manage,
}

/// A scoped API key. The token itself is only returned by `create_key`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKey {
    pub id: String,
    pub name: String,
    /// Last 4 characters of the token.
    #[serde(default)]
    pub hint: String,
    #[serde(default)]
    pub scopes: Vec<Scope>,
    /// Channel names, prefixes ending in `*`, or `*`.
    #[serde(default)]
    pub channels: Vec<String>,
    pub created_at: i64,
    pub expires_at: Option<i64>,
    pub last_used_at: Option<i64>,
    pub revoked_at: Option<i64>,
}

/// Result of `create_key`: store `token` safely, it is not shown again.
#[derive(Debug, Clone, Deserialize)]
pub struct CreatedKey {
    pub key: ApiKey,
    pub token: String,
}

/// A new scoped key. `channels` holds exact names, prefixes ending in `*` (e.g.
/// `user-*`), or `*` for every channel.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewKey {
    pub name: String,
    pub scopes: Vec<Scope>,
    pub channels: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_in_days: Option<u32>,
}

/// The credentials in use, from `session`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    /// `api_key`, `session` or `key`.
    pub via: String,
    #[serde(default)]
    pub admin: bool,
    pub key_id: Option<String>,
    pub name: Option<String>,
    #[serde(default)]
    pub scopes: Vec<Scope>,
    #[serde(default)]
    pub channels: Vec<String>,
    pub expires_at: Option<i64>,
}

/// A channel with its counts.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Channel {
    pub name: String,
    #[serde(default)]
    pub visibility: Visibility,
    pub created_at: i64,
    #[serde(default)]
    pub total_sent: u64,
    pub last_activity_at: Option<i64>,
    #[serde(default)]
    pub stats: ChannelStats,
}

/// Content shared by `notify` and `broadcast`.
#[derive(Debug, Clone, Default, Serialize)]
pub struct Content {
    /// Empty when a template supplies it.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub title: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub body: String,
    /// Name of a stored template to fill in with `vars`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub template: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vars: Option<Map<String, Value>>,
    /// `"html"` (default) or `"text"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub kind: Option<NotificationType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Map<String, Value>>,
    /// Lifetime in seconds, at least 60.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ttl: Option<u64>,
}

impl Content {
    pub fn new(title: impl Into<String>, body: impl Into<String>) -> Self {
        Self { title: title.into(), body: body.into(), ..Default::default() }
    }
    /// Content from a stored template; add values with [`var`](Self::var).
    pub fn template(name: impl Into<String>) -> Self {
        Self { template: Some(name.into()), ..Default::default() }
    }
    /// A value for a `{{placeholder}}`.
    pub fn var(mut self, name: impl Into<String>, value: impl Into<Value>) -> Self {
        self.vars.get_or_insert_with(Map::new).insert(name.into(), value.into());
        self
    }
    /// Plain-text body (escaped, newlines kept).
    pub fn text(mut self) -> Self {
        self.format = Some("text".into());
        self
    }
    pub fn kind(mut self, kind: NotificationType) -> Self {
        self.kind = Some(kind);
        self
    }
    pub fn url(mut self, url: impl Into<String>) -> Self {
        self.url = Some(url.into());
        self
    }
    pub fn data(mut self, data: Map<String, Value>) -> Self {
        self.data = Some(data);
        self
    }
    pub fn ttl(mut self, seconds: u64) -> Self {
        self.ttl = Some(seconds);
        self
    }
}

/// When a scheduled notification repeats.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Repeat {
    /// `hour`, `day`, `week` or `month`.
    pub every: String,
    #[serde(default = "one")]
    pub interval: u32,
    /// IANA time zone, for example `Europe/Stockholm`.
    #[serde(default = "utc")]
    pub timezone: String,
    /// Total number of sends, the first one included.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub count: Option<u32>,
    /// Unix milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<i64>,
}

fn one() -> u32 {
    1
}

fn utc() -> String {
    "UTC".into()
}

impl Repeat {
    pub fn every(unit: impl Into<String>) -> Self {
        Self { every: unit.into(), interval: 1, timezone: utc(), count: None, until: None }
    }
    pub fn timezone(mut self, tz: impl Into<String>) -> Self {
        self.timezone = tz.into();
        self
    }
    pub fn count(mut self, n: u32) -> Self {
        self.count = Some(n);
        self
    }
}

/// Where a scheduled notification goes.
#[derive(Debug, Clone)]
pub enum ScheduleTarget {
    Channel(String),
    Channels(Vec<String>),
    /// Every channel the caller may publish to, resolved at each send.
    All,
}

/// A pending scheduled notification.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scheduled {
    pub id: String,
    /// `None` when it goes to every channel.
    pub channels: Option<Vec<String>>,
    pub title: String,
    #[serde(default)]
    pub body_text: String,
    #[serde(rename = "type", default)]
    pub kind: NotificationType,
    pub send_at: i64,
    pub repeat: Option<Repeat>,
    #[serde(default)]
    pub sent_count: u64,
    #[serde(default)]
    pub created_by: String,
}

/// A stored template.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Template {
    pub name: String,
    pub description: Option<String>,
    pub title: String,
    pub body: String,
    pub format: String,
    #[serde(rename = "type")]
    pub kind: NotificationType,
    pub url: Option<String>,
    pub variables: Vec<TemplateVariable>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct TemplateVariable {
    pub name: String,
    pub required: bool,
}

/// Counters of one transport in a [`DeliveryReport`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct DeliveryCounts {
    /// Accepted by the push service, Telegram or the webhook endpoint.
    pub sent: u64,
    /// Rejected, or still failing after the last retry.
    pub failed: u64,
    /// The device or subscription no longer existed and was removed.
    pub removed: u64,
    /// Waiting for another attempt.
    pub retrying: u64,
    /// Opens reported.
    pub opened: u64,
}

/// Counters per transport.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DeliveryTransports {
    pub web_push: DeliveryCounts,
    pub fcm: DeliveryCounts,
    pub telegram: DeliveryCounts,
    pub webhooks: DeliveryCounts,
    /// Opens reported from lists in your UI.
    pub inbox: DeliveryCounts,
}

/// How a notification was delivered.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryReport {
    pub notification_id: String,
    pub channel: String,
    /// `sending` while messages are queued or waiting for a retry, then `done`.
    pub status: String,
    pub totals: DeliveryCounts,
    pub transports: DeliveryTransports,
}

impl DeliveryReport {
    pub fn is_done(&self) -> bool {
        self.status == "done"
    }
}

/// Where an open happened, for [`NotificationClient::report_opened`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OpenSource {
    /// A list in your UI.
    Inbox,
    /// A tapped FCM notification in your app.
    Fcm,
    /// A clicked browser notification (the service worker reports these itself).
    Webpush,
}

/// The kind of a [`Webhook`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WebhookKind {
    Discord,
    Slack,
    /// Your own server; requests are signed with [`Webhook::secret`] (see [`verify_webhook`]).
    Json,
}

/// Posts new notifications to Discord, Slack or your own server.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Webhook {
    pub id: String,
    pub name: String,
    pub kind: WebhookKind,
    pub url: String,
    pub channels: Vec<String>,
    /// `None`: every type.
    pub types: Option<Vec<NotificationType>>,
    /// Signing secret (json webhooks only).
    pub secret: Option<String>,
    pub enabled: bool,
    #[serde(default)]
    pub failures: u32,
    pub last_success_at: Option<i64>,
    pub last_error: Option<String>,
    pub last_error_at: Option<i64>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

/// A webhook to create.
#[derive(Debug, Clone, Serialize)]
pub struct NewWebhook {
    pub name: String,
    pub kind: WebhookKind,
    pub url: String,
    /// Channel names, prefixes ending in `*`, or `*` (default every channel).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channels: Option<Vec<String>>,
    /// `None`: every type.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub types: Option<Vec<NotificationType>>,
    pub enabled: bool,
}

impl NewWebhook {
    pub fn new(name: impl Into<String>, kind: WebhookKind, url: impl Into<String>) -> Self {
        Self { name: name.into(), kind, url: url.into(), channels: None, types: None, enabled: true }
    }

    pub fn channels<S: Into<String>>(mut self, channels: impl IntoIterator<Item = S>) -> Self {
        self.channels = Some(channels.into_iter().map(Into::into).collect());
        self
    }

    pub fn types(mut self, types: impl IntoIterator<Item = NotificationType>) -> Self {
        self.types = Some(types.into_iter().collect());
        self
    }
}

/// Changes to a webhook; `None` fields stay as they are.
#[derive(Debug, Clone, Default)]
pub struct WebhookPatch {
    pub name: Option<String>,
    pub url: Option<String>,
    pub channels: Option<Vec<String>>,
    /// `Some(None)`: every type again.
    pub types: Option<Option<Vec<NotificationType>>>,
    pub enabled: Option<bool>,
    /// json webhooks: make a new signing secret.
    pub rotate_secret: bool,
}

impl WebhookPatch {
    fn to_json(&self) -> Value {
        let mut m = Map::new();
        if let Some(v) = &self.name {
            m.insert("name".into(), json!(v));
        }
        if let Some(v) = &self.url {
            m.insert("url".into(), json!(v));
        }
        if let Some(v) = &self.channels {
            m.insert("channels".into(), json!(v));
        }
        if let Some(v) = &self.types {
            m.insert("types".into(), json!(v));
        }
        if let Some(v) = self.enabled {
            m.insert("enabled".into(), json!(v));
        }
        if self.rotate_secret {
            m.insert("rotateSecret".into(), json!(true));
        }
        Value::Object(m)
    }
}

/// The answer of [`NotificationClient::test_webhook`].
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookTest {
    pub delivered: bool,
    /// 0 when no response arrived.
    pub http_status: u16,
    pub detail: Option<String>,
    pub webhook: Webhook,
}

/// Checks a request from a json webhook: the raw `body` and the `X-Webhook-Timestamp` and
/// `X-Webhook-Signature` headers. Requests older than `tolerance` are rejected
/// (`Duration::ZERO` turns the age check off; 5 minutes is a good value).
pub fn verify_webhook(secret: &str, body: &[u8], timestamp: &str, signature: &str, tolerance: Duration) -> bool {
    use hmac::Mac;
    let Ok(ts) = timestamp.trim().parse::<i64>() else { return false };
    if secret.is_empty() {
        return false;
    }
    if !tolerance.is_zero() {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64);
        match now {
            Ok(now) if (now - ts).unsigned_abs() <= tolerance.as_secs() => {}
            _ => return false,
        }
    }
    let Ok(mut mac) = hmac::Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()) else { return false };
    mac.update(format!("{ts}.").as_bytes());
    mac.update(body);
    let expected: String = "v1="
        .chars()
        .chain(mac.finalize().into_bytes().iter().flat_map(|b| format!("{b:02x}").chars().collect::<Vec<_>>()))
        .collect();
    let given = signature.trim().as_bytes();
    given.len() == expected.len() && given.iter().zip(expected.as_bytes()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

/// Where `broadcast` sends to.
#[derive(Debug, Clone)]
pub enum Target {
    Channels(Vec<String>),
    All,
}

/// Fields to change in `update_notification`. `None` leaves a field unchanged.
#[derive(Debug, Clone, Default)]
pub struct Patch {
    pub title: Option<String>,
    pub body: Option<String>,
    pub format: Option<String>,
    pub kind: Option<NotificationType>,
    pub url: Option<String>,
    pub data: Option<Map<String, Value>>,
    /// Sends `"url": null`.
    pub remove_url: bool,
    /// Sends `"data": null`.
    pub remove_data: bool,
}

/// Result of `broadcast`.
#[derive(Debug, Clone, Deserialize)]
pub struct BroadcastResult {
    pub sent: u64,
    pub channels: Vec<String>,
    #[serde(default)]
    pub notifications: Vec<SentNotification>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SentNotification {
    pub channel: String,
    pub id: String,
}

// ─── Errors ───────────────────────────────────────────────────────────────────

/// One validation problem.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ErrorDetail {
    pub path: String,
    pub message: String,
}

/// API error (code from the server) or `TIMEOUT` / `NETWORK_ERROR` / `PARSE_ERROR` / `UNAUTHORIZED`.
#[derive(Debug, Clone)]
pub struct Error {
    pub code: String,
    pub message: String,
    /// HTTP status; 0 when no response was received.
    pub status: u16,
    pub details: Vec<ErrorDetail>,
    /// Seconds to wait before retrying, when the server sent `Retry-After`.
    pub retry_after: Option<u64>,
}

impl Error {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.into(), message: message.into(), status: 0, details: vec![], retry_after: None }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {} (HTTP {})", self.code, self.message, self.status)
    }
}

impl std::error::Error for Error {}

// ─── Client ───────────────────────────────────────────────────────────────────

/// Client for one deployment. Cheap to clone; clones share the connection pool.
#[derive(Debug, Clone)]
pub struct NotificationClient {
    base: String,
    api_key: Option<String>,
    http: reqwest::Client,
}

impl NotificationClient {
    /// Client for public reads, with a 15-second timeout.
    pub fn new(base_url: impl Into<String>) -> Self {
        Self::builder(base_url).build()
    }

    pub fn builder(base_url: impl Into<String>) -> ClientBuilder {
        ClientBuilder { base: base_url.into(), api_key: None, timeout: Duration::from_secs(15), http: None }
    }

    /// A [`FeedSync`] that keeps a local copy of `channels` up to date.
    pub fn sync<S: AsRef<str>>(&self, channels: &[S]) -> FeedSync {
        FeedSync::new(self.clone(), channels, None, 50)
    }

    /// Like [`sync`](Self::sync) but resumes from saved state.
    pub fn sync_with_state<S: AsRef<str>>(&self, channels: &[S], state: FeedSyncState) -> FeedSync {
        FeedSync::new(self.clone(), channels, Some(state), 50)
    }

    // ─── Reading ──────────────────────────────────────────────────────────────

    /// Snapshot (no `since`) or the changes after `since`, for up to 50 channels.
    pub async fn feed<S: AsRef<str>>(
        &self,
        channels: &[S],
        since: Option<&str>,
        limit: Option<u32>,
    ) -> Result<FeedResult, Error> {
        if channels.is_empty() {
            return Err(Error::new("INVALID_QUERY", "channels must not be empty"));
        }
        let joined = channels.iter().map(|c| c.as_ref()).collect::<Vec<_>>().join(",");
        let mut query = vec![("channels", joined)];
        if let Some(s) = since.filter(|s| !s.is_empty()) {
            query.push(("since", s.to_string()));
        }
        if let Some(l) = limit {
            query.push(("limit", l.to_string()));
        }
        let res = self.request(reqwest::Method::GET, &["feed"], &query, None, false, None).await?;
        let data = &res["data"];
        let meta = &res["meta"];
        Ok(FeedResult {
            items: parse(&data["items"])?,
            deleted: parse(&data["deleted"])?,
            cleared: parse(&data["cleared"])?,
            cursor: meta["cursor"].as_str().unwrap_or_default().to_string(),
            has_more: meta["hasMore"].as_bool().unwrap_or(false),
            reset: meta["reset"].as_bool().unwrap_or(false),
            missing: parse(&meta["missing"])?,
            poll_after: meta["pollAfter"].as_u64().unwrap_or(60),
        })
    }

    /// One page of a channel. `order` is `"desc"` (newest first) or `"asc"`.
    pub async fn get_notifications(
        &self,
        channel: &str,
        kind: Option<NotificationType>,
        limit: u32,
        order: &str,
        cursor: Option<&str>,
    ) -> Result<NotificationPage, Error> {
        let mut query = vec![("limit", limit.to_string()), ("order", order.to_string())];
        if let Some(k) = kind {
            query.push(("type", type_name(k).to_string()));
        }
        if let Some(c) = cursor {
            query.push(("cursor", c.to_string()));
        }
        let res = self.request(reqwest::Method::GET, &["notifications", channel], &query, None, false, None).await?;
        Ok(NotificationPage {
            notifications: parse(&res["data"])?,
            has_more: res["meta"]["hasMore"].as_bool().unwrap_or(false),
            cursor: res["meta"]["cursor"].as_str().map(str::to_string),
        })
    }

    pub async fn get_notification(&self, channel: &str, id: &str) -> Result<Notification, Error> {
        let res = self.request(reqwest::Method::GET, &["notifications", channel, id], &[], None, false, None).await?;
        parse(&res["data"])
    }

    /// Every notification of a channel, newest first.
    pub async fn all_notifications(
        &self,
        channel: &str,
        kind: Option<NotificationType>,
    ) -> Result<Vec<Notification>, Error> {
        let mut out = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let page = self.get_notifications(channel, kind, 100, "desc", cursor.as_deref()).await?;
            out.extend(page.notifications);
            match (page.has_more, page.cursor) {
                (true, Some(c)) => cursor = Some(c),
                _ => return Ok(out),
            }
        }
    }

    /// `(status, version)` of the service.
    pub async fn health(&self) -> Result<(String, String), Error> {
        let res = self.request(reqwest::Method::GET, &["health"], &[], None, false, None).await?;
        Ok((
            res["data"]["status"].as_str().unwrap_or_default().into(),
            res["data"]["version"].as_str().unwrap_or_default().into(),
        ))
    }

    // ─── Writing (API key required) ───────────────────────────────────────────

    /// Sends a notification. With `idempotency_key`, retries within 24 h return the original.
    pub async fn notify(
        &self,
        channel: &str,
        content: Content,
        idempotency_key: Option<&str>,
    ) -> Result<Notification, Error> {
        let mut body = serde_json::to_value(&content).map_err(|e| Error::new("PARSE_ERROR", e.to_string()))?;
        body["channel"] = json!(channel);
        let res = self.request(reqwest::Method::POST, &["notify"], &[], Some(body), true, idempotency_key).await?;
        parse(&res["data"])
    }

    /// Sends the same notification to several channels or to all of them.
    pub async fn broadcast(
        &self,
        target: Target,
        content: Content,
        idempotency_key: Option<&str>,
    ) -> Result<BroadcastResult, Error> {
        let mut body = serde_json::to_value(&content).map_err(|e| Error::new("PARSE_ERROR", e.to_string()))?;
        match target {
            Target::All => body["all"] = json!(true),
            Target::Channels(list) => body["channels"] = json!(list),
        }
        let res = self.request(reqwest::Method::POST, &["broadcast"], &[], Some(body), true, idempotency_key).await?;
        parse(&res["data"])
    }

    /// Edits a notification. Its expiry does not change.
    pub async fn update_notification(&self, channel: &str, id: &str, patch: Patch) -> Result<Notification, Error> {
        let mut body = Map::new();
        if let Some(v) = patch.title {
            body.insert("title".into(), json!(v));
        }
        if let Some(v) = patch.body {
            body.insert("body".into(), json!(v));
        }
        if let Some(v) = patch.format {
            body.insert("format".into(), json!(v));
        }
        if let Some(v) = patch.kind {
            body.insert("type".into(), json!(type_name(v)));
        }
        if patch.remove_url {
            body.insert("url".into(), Value::Null);
        } else if let Some(v) = patch.url {
            body.insert("url".into(), json!(v));
        }
        if patch.remove_data {
            body.insert("data".into(), Value::Null);
        } else if let Some(v) = patch.data {
            body.insert("data".into(), Value::Object(v));
        }
        let res = self
            .request(
                reqwest::Method::PATCH,
                &["notifications", channel, id],
                &[],
                Some(Value::Object(body)),
                true,
                None,
            )
            .await?;
        parse(&res["data"])
    }

    pub async fn delete_notification(&self, channel: &str, id: &str) -> Result<(), Error> {
        self.request(reqwest::Method::DELETE, &["notifications", channel, id], &[], None, true, None).await?;
        Ok(())
    }

    /// Deletes every notification in a channel; returns how many.
    pub async fn clear_channel(&self, channel: &str) -> Result<u64, Error> {
        let res = self.request(reqwest::Method::DELETE, &["notifications", channel], &[], None, true, None).await?;
        Ok(res["data"]["deleted"].as_u64().unwrap_or(0))
    }

    pub async fn list_channels(&self) -> Result<Vec<Channel>, Error> {
        let res = self.request(reqwest::Method::GET, &["channels"], &[], None, true, None).await?;
        parse(&res["data"])
    }

    /// Idempotent: an existing channel is returned unchanged. The server default visibility is used.
    pub async fn create_channel(&self, name: &str) -> Result<Channel, Error> {
        let res =
            self.request(reqwest::Method::POST, &["channels"], &[], Some(json!({ "name": name })), true, None).await?;
        parse(&res["data"])
    }

    /// Like [`create_channel`](Self::create_channel) with an explicit visibility.
    pub async fn create_channel_with(&self, name: &str, visibility: Visibility) -> Result<Channel, Error> {
        let body = json!({ "name": name, "visibility": visibility.as_str() });
        let res = self.request(reqwest::Method::POST, &["channels"], &[], Some(body), true, None).await?;
        parse(&res["data"])
    }

    /// Makes a channel public or private. Readers that lose access drop its notifications.
    pub async fn set_channel_visibility(&self, name: &str, visibility: Visibility) -> Result<Channel, Error> {
        let body = json!({ "visibility": visibility.as_str() });
        let res = self.request(reqwest::Method::PATCH, &["channels", name], &[], Some(body), true, None).await?;
        parse(&res["data"])
    }

    /// Deletes a channel; returns how many notifications were removed.
    pub async fn delete_channel(&self, name: &str) -> Result<u64, Error> {
        let res = self.request(reqwest::Method::DELETE, &["channels", name], &[], None, true, None).await?;
        Ok(res["data"]["notificationsRemoved"].as_u64().unwrap_or(0))
    }

    pub async fn channel_stats(&self, name: &str) -> Result<ChannelStats, Error> {
        let res = self.request(reqwest::Method::GET, &["channels", name, "stats"], &[], None, true, None).await?;
        parse(&res["data"])
    }

    /// Sends `content` at `send_at` (Unix ms), once or with `repeat`.
    pub async fn schedule(
        &self,
        target: ScheduleTarget,
        content: Content,
        send_at: i64,
        repeat: Option<Repeat>,
        idempotency_key: Option<&str>,
    ) -> Result<Scheduled, Error> {
        let mut body = serde_json::to_value(&content).map_err(|e| Error::new("PARSE_ERROR", e.to_string()))?;
        match target {
            ScheduleTarget::Channel(c) => body["channel"] = json!(c),
            ScheduleTarget::Channels(list) => body["channels"] = json!(list),
            ScheduleTarget::All => body["all"] = json!(true),
        }
        body["sendAt"] = json!(send_at);
        if let Some(r) = repeat {
            body["repeat"] = serde_json::to_value(r).map_err(|e| Error::new("PARSE_ERROR", e.to_string()))?;
        }
        let res = self.request(reqwest::Method::POST, &["scheduled"], &[], Some(body), true, idempotency_key).await?;
        parse(&res["data"])
    }

    /// Pending scheduled notifications, next first.
    pub async fn list_scheduled(&self) -> Result<Vec<Scheduled>, Error> {
        let res = self.request(reqwest::Method::GET, &["scheduled"], &[], None, true, None).await?;
        parse(&res["data"])
    }

    pub async fn get_scheduled(&self, id: &str) -> Result<Scheduled, Error> {
        let res = self.request(reqwest::Method::GET, &["scheduled", id], &[], None, true, None).await?;
        parse(&res["data"])
    }

    /// Cancels a scheduled notification and its repeats.
    pub async fn cancel_scheduled(&self, id: &str) -> Result<(), Error> {
        self.request(reqwest::Method::DELETE, &["scheduled", id], &[], None, true, None).await?;
        Ok(())
    }

    /// Creates or replaces a template (`{{name}}` or `{{name|fallback}}` in title, body and url).
    /// `extra` may hold description, format, type, url, data and ttl.
    pub async fn put_template(
        &self,
        name: &str,
        title: &str,
        body: &str,
        extra: Option<Value>,
    ) -> Result<Template, Error> {
        let mut payload = json!({ "title": title, "body": body });
        if let Some(Value::Object(fields)) = extra {
            for (k, v) in fields {
                payload[k] = v;
            }
        }
        let res = self.request(reqwest::Method::PUT, &["templates", name], &[], Some(payload), true, None).await?;
        parse(&res["data"])
    }

    pub async fn list_templates(&self) -> Result<Vec<Template>, Error> {
        let res = self.request(reqwest::Method::GET, &["templates"], &[], None, true, None).await?;
        parse(&res["data"])
    }

    pub async fn delete_template(&self, name: &str) -> Result<(), Error> {
        self.request(reqwest::Method::DELETE, &["templates", name], &[], None, true, None).await?;
        Ok(())
    }

    // ─── Delivery reports ─────────────────────────────────────────────────────

    /// Messages sent, failed, removed and retrying per transport, and the opens reported
    /// (publish access to the channel).
    pub async fn get_delivery(&self, channel: &str, id: &str) -> Result<DeliveryReport, Error> {
        let res = self
            .request(reqwest::Method::GET, &["notifications", channel, id, "delivery"], &[], None, true, None)
            .await?;
        parse(&res["data"])
    }

    /// Counts an open in the delivery report.
    pub async fn report_opened(&self, channel: &str, id: &str, source: OpenSource) -> Result<(), Error> {
        let body = json!({ "source": source });
        self.request(reqwest::Method::POST, &["notifications", channel, id, "opened"], &[], Some(body), false, None)
            .await?;
        Ok(())
    }

    // ─── Webhooks (master API key) ────────────────────────────────────────────

    pub async fn list_webhooks(&self) -> Result<Vec<Webhook>, Error> {
        let res = self.request(reqwest::Method::GET, &["webhooks"], &[], None, true, None).await?;
        parse(&res["data"])
    }

    /// Posts new notifications to Discord, Slack or your server (json, signed with `secret`).
    pub async fn create_webhook(&self, webhook: &NewWebhook) -> Result<Webhook, Error> {
        let body = serde_json::to_value(webhook).map_err(|e| Error::new("INVALID_BODY", e.to_string()))?;
        let res = self.request(reqwest::Method::POST, &["webhooks"], &[], Some(body), true, None).await?;
        parse(&res["data"])
    }

    pub async fn get_webhook(&self, id: &str) -> Result<Webhook, Error> {
        let res = self.request(reqwest::Method::GET, &["webhooks", id], &[], None, true, None).await?;
        parse(&res["data"])
    }

    /// Changes a webhook; turning it back on resets its failure count.
    pub async fn update_webhook(&self, id: &str, patch: &WebhookPatch) -> Result<Webhook, Error> {
        let res =
            self.request(reqwest::Method::PATCH, &["webhooks", id], &[], Some(patch.to_json()), true, None).await?;
        parse(&res["data"])
    }

    pub async fn delete_webhook(&self, id: &str) -> Result<(), Error> {
        self.request(reqwest::Method::DELETE, &["webhooks", id], &[], None, true, None).await?;
        Ok(())
    }

    /// Sends a test message now.
    pub async fn test_webhook(&self, id: &str) -> Result<WebhookTest, Error> {
        let res = self.request(reqwest::Method::POST, &["webhooks", id, "test"], &[], None, true, None).await?;
        parse(&res["data"])
    }

    /// Describes the key in use: its scopes and channel patterns, or `admin`.
    pub async fn session(&self) -> Result<SessionInfo, Error> {
        let res = self.request(reqwest::Method::GET, &["auth", "session"], &[], None, true, None).await?;
        parse(&res["data"])
    }

    // ─── API keys (master API key only) ───────────────────────────────────────

    /// Creates a scoped key. The token is returned only here.
    pub async fn create_key(&self, key: &NewKey) -> Result<CreatedKey, Error> {
        let body = serde_json::to_value(key).map_err(|e| Error::new("INVALID_BODY", e.to_string()))?;
        let res = self.request(reqwest::Method::POST, &["keys"], &[], Some(body), true, None).await?;
        parse(&res["data"])
    }

    /// Every key, newest first, without tokens.
    pub async fn list_keys(&self) -> Result<Vec<ApiKey>, Error> {
        let res = self.request(reqwest::Method::GET, &["keys"], &[], None, true, None).await?;
        parse(&res["data"])
    }

    /// Revokes a key at once.
    pub async fn revoke_key(&self, id: &str) -> Result<ApiKey, Error> {
        let res = self.request(reqwest::Method::DELETE, &["keys", id], &[], None, true, None).await?;
        parse(&res["data"])
    }

    // ─── Transport ────────────────────────────────────────────────────────────

    async fn request(
        &self,
        method: reqwest::Method,
        segments: &[&str],
        query: &[(&str, String)],
        body: Option<Value>,
        auth: bool,
        idempotency_key: Option<&str>,
    ) -> Result<Value, Error> {
        let mut url = reqwest::Url::parse(&self.base).map_err(|e| Error::new("NETWORK_ERROR", e.to_string()))?;
        url.path_segments_mut()
            .map_err(|_| Error::new("NETWORK_ERROR", "base URL cannot have paths"))?
            .pop_if_empty()
            .extend(segments);
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query.iter().map(|(k, v)| (*k, v.as_str())));
        }

        let mut req = self
            .http
            .request(method, url)
            .header("Accept", "application/json")
            .header("User-Agent", format!("cf-notifications-rust/{VERSION}"));
        match self.api_key.as_deref().filter(|k| !k.is_empty()) {
            Some(key) => req = req.bearer_auth(key),
            None if auth => {
                return Err(Error::new("UNAUTHORIZED", "this method needs an API key (ClientBuilder::api_key)"))
            }
            None => {}
        }
        if let Some(key) = idempotency_key.filter(|k| !k.is_empty()) {
            req = req.header("Idempotency-Key", key);
        }
        if let Some(b) = body {
            req = req.json(&b);
        }

        let response = req.send().await.map_err(transport_error)?;
        let status = response.status().as_u16();
        let retry_after =
            response.headers().get("retry-after").and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok());
        let text = response.text().await.map_err(transport_error)?;
        let value: Value = serde_json::from_str(&text).map_err(|_| Error {
            status,
            retry_after,
            ..Error::new("PARSE_ERROR", format!("invalid JSON: {}", text.chars().take(200).collect::<String>()))
        })?;

        if value["success"].as_bool() != Some(true) {
            let err = &value["error"];
            return Err(Error {
                code: err["code"].as_str().unwrap_or("UNKNOWN").into(),
                message: err["message"].as_str().map(str::to_string).unwrap_or_else(|| format!("HTTP {status}")),
                status,
                details: serde_json::from_value(err["details"].clone()).unwrap_or_default(),
                retry_after,
            });
        }
        Ok(value)
    }
}

/// Builder for [`NotificationClient`].
#[derive(Debug)]
pub struct ClientBuilder {
    base: String,
    api_key: Option<String>,
    timeout: Duration,
    http: Option<reqwest::Client>,
}

impl ClientBuilder {
    /// The master API key or a scoped key (`nmk_…`). Sent with every request: reads
    /// need it only for private channels, writes always. Ship only read-only keys in apps.
    pub fn api_key(mut self, key: impl Into<String>) -> Self {
        self.api_key = Some(key.into());
        self
    }
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }
    /// Use your own `reqwest::Client` (its timeout setting is then used).
    pub fn http_client(mut self, client: reqwest::Client) -> Self {
        self.http = Some(client);
        self
    }
    pub fn build(self) -> NotificationClient {
        let http = self.http.unwrap_or_else(|| {
            reqwest::Client::builder().timeout(self.timeout).build().expect("failed to build HTTP client")
        });
        NotificationClient { base: self.base.trim_end_matches('/').to_string(), api_key: self.api_key, http }
    }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

fn parse<T: serde::de::DeserializeOwned>(value: &Value) -> Result<T, Error> {
    let v = if value.is_null() { json!([]) } else { value.clone() };
    serde_json::from_value(v).map_err(|e| Error::new("PARSE_ERROR", e.to_string()))
}

fn transport_error(e: reqwest::Error) -> Error {
    if e.is_timeout() {
        Error::new("TIMEOUT", e.to_string())
    } else {
        Error::new("NETWORK_ERROR", e.to_string())
    }
}

fn type_name(kind: NotificationType) -> &'static str {
    match kind {
        NotificationType::Info => "info",
        NotificationType::Success => "success",
        NotificationType::Warning => "warning",
        NotificationType::Error => "error",
    }
}

pub(crate) fn now_millis() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}
