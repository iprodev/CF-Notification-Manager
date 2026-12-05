use crate::{now_millis, Error, FeedResult, Notification, NotificationClient};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;

/// Serializable state of a [`FeedSync`], for persistence (e.g. with `serde_json`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FeedSyncState {
    #[serde(default = "one")]
    pub version: u32,
    pub channels: Vec<String>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub items: Vec<Notification>,
}

fn one() -> u32 {
    1
}

/// What changed in one [`FeedSync::sync`].
#[derive(Debug, Clone)]
pub struct SyncResult {
    /// Active notifications, newest first.
    pub notifications: Vec<Notification>,
    pub added: Vec<Notification>,
    pub updated: Vec<Notification>,
    /// Removed notification IDs.
    pub removed: Vec<String>,
    /// Seconds to wait before the next sync.
    pub poll_after: u64,
    pub missing: Vec<String>,
}

impl SyncResult {
    pub fn changed(&self) -> bool {
        !self.added.is_empty() || !self.updated.is_empty() || !self.removed.is_empty()
    }
}

/// Keeps a local, consistent copy of channels using `/feed`.
#[derive(Debug, Clone)]
pub struct FeedSync {
    client: NotificationClient,
    channels: Vec<String>,
    limit: u32,
    items: HashMap<String, Notification>,
    cursor: Option<String>,
    poll_after: u64,
    missing: Vec<String>,
}

impl FeedSync {
    pub(crate) fn new<S: AsRef<str>>(
        client: NotificationClient,
        channels: &[S],
        state: Option<FeedSyncState>,
        limit: u32,
    ) -> Self {
        let mut list: Vec<String> = channels.iter().map(|c| c.as_ref().to_string()).collect();
        list.sort();
        list.dedup();
        let mut sync = Self {
            client,
            channels: list,
            limit,
            items: HashMap::new(),
            cursor: None,
            poll_after: 60,
            missing: vec![],
        };
        if let Some(st) = state {
            let mut saved = st.channels.clone();
            saved.sort();
            saved.dedup();
            if saved == sync.channels {
                sync.cursor = st.cursor;
                sync.items = st.items.into_iter().map(|n| (n.id.clone(), n)).collect();
            }
        }
        sync
    }

    pub fn channels(&self) -> &[String] {
        &self.channels
    }

    pub fn cursor(&self) -> Option<&str> {
        self.cursor.as_deref()
    }

    pub fn poll_after(&self) -> u64 {
        self.poll_after
    }

    /// Active notifications, newest first.
    pub fn notifications(&self) -> Vec<Notification> {
        let now = now_millis();
        let mut list: Vec<Notification> = self.items.values().filter(|n| n.expires_at > now).cloned().collect();
        list.sort_by_key(|n| std::cmp::Reverse(n.created_at));
        list
    }

    /// Snapshot for persistence.
    pub fn state(&self) -> FeedSyncState {
        FeedSyncState {
            version: 1,
            channels: self.channels.clone(),
            cursor: self.cursor.clone(),
            items: self.items.values().cloned().collect(),
        }
    }

    /// Fetches all pending changes (following `has_more`) and applies them.
    pub async fn sync(&mut self) -> Result<SyncResult, Error> {
        if self.channels.is_empty() {
            return Err(Error {
                code: "INVALID_QUERY".into(),
                message: "channels must not be empty".into(),
                status: 0,
                details: vec![],
                retry_after: None,
            });
        }
        let before = self.items.clone();
        let mut rounds = 0;
        let mut page;
        loop {
            page = self.client.feed(&self.channels, self.cursor.as_deref(), Some(self.limit)).await?;
            self.apply(&page);
            rounds += 1;
            if !page.has_more || rounds >= 50 {
                break;
            }
        }

        let now = now_millis();
        self.items.retain(|_, n| n.expires_at > now);
        self.poll_after = page.poll_after;
        self.missing = page.missing.clone();

        let mut added = vec![];
        let mut updated = vec![];
        for (id, n) in &self.items {
            match before.get(id) {
                None => added.push(n.clone()),
                Some(old) if old.updated_at != n.updated_at => updated.push(n.clone()),
                _ => {}
            }
        }
        let mut removed: Vec<String> = before.keys().filter(|id| !self.items.contains_key(*id)).cloned().collect();
        removed.sort();
        Ok(SyncResult {
            notifications: self.notifications(),
            added,
            updated,
            removed,
            poll_after: self.poll_after,
            missing: self.missing.clone(),
        })
    }

    fn apply(&mut self, page: &FeedResult) {
        if page.reset || self.cursor.is_none() {
            self.items.clear();
        }
        // Cleared channels (any reason, including access_revoked) and channels the key can
        // no longer read (listed in missing) lose their local notifications.
        let gone: std::collections::HashSet<&str> =
            page.cleared.iter().map(|c| c.channel.as_str()).chain(page.missing.iter().map(String::as_str)).collect();
        if !gone.is_empty() {
            self.items.retain(|_, n| !gone.contains(n.channel.as_str()));
        }
        for d in &page.deleted {
            self.items.remove(&d.id);
        }
        for n in &page.items {
            self.items.insert(n.id.clone(), n.clone());
        }
        self.cursor = Some(page.cursor.clone());
    }

    /// Syncs forever: calls `on_change` after the first sync and whenever something
    /// changed, waits `poll_after` seconds between syncs, honours `Retry-After` and
    /// backs off on errors (1, 2, 4 … 15 minutes). Stop it by dropping the future,
    /// e.g. with `tokio::select!` or by aborting the task.
    pub async fn watch<F, E>(&mut self, mut on_change: F, mut on_error: E)
    where
        F: FnMut(&SyncResult),
        E: FnMut(&Error),
    {
        let mut first = true;
        let mut failures: u32 = 0;
        loop {
            let wait = match self.sync().await {
                Ok(result) => {
                    failures = 0;
                    if first || result.changed() {
                        on_change(&result);
                    }
                    first = false;
                    result.poll_after
                }
                Err(e) => {
                    failures += 1;
                    on_error(&e);
                    e.retry_after.unwrap_or_else(|| (60u64 << (failures - 1).min(4)).min(900))
                }
            };
            tokio::time::sleep(Duration::from_secs(wait.max(1))).await;
        }
    }
}
