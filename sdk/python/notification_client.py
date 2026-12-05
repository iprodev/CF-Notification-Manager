"""
Notification Manager API — Python SDK (v2)

Standard library only. Python 3.9+.

Public channels can be read without a key. Private channels need a key with the
"read" scope; writing needs "publish" or "manage" (or the master API key).
Apps that only show notifications should get a read-only key.

Keep a local copy of several channels in sync (one request per poll):

    from notification_client import NotificationClient

    client = NotificationClient("https://your-worker.workers.dev")
    sync = client.sync(["my-shop", "server-alerts"])
    result = sync.sync()
    for n in result.notifications:
        print(n.title, n.body_text)
    # later: wait result.poll_after seconds, then call sync.sync() again

Publish (server side):

    admin = NotificationClient(url, api_key=os.environ["API_KEY"])
    admin.notify("my-shop", "New order", "Order #1042", format="text", idempotency_key="order-1042")
"""

from __future__ import annotations

import hashlib
import hmac
import json
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, Generator, Iterable, List, Literal, Optional

__all__ = [
    "NotificationClient",
    "FeedSync",
    "Notification",
    "FeedResult",
    "SyncResult",
    "NotificationPage",
    "PageMeta",
    "NotificationAPIError",
]

SDK_VERSION = "2.4.0"
NotificationType = Literal["info", "success", "warning", "error"]
Visibility = Literal["public", "private"]
Scope = Literal["read", "publish", "manage"]

_UNSET: Any = object()


# ─── Data classes ──────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Notification:
    id: str
    channel: str
    title: str
    body: str  # sanitized HTML
    body_text: str  # plain-text version of body
    type: str
    created_at: int  # Unix ms
    updated_at: int  # Unix ms
    expires_at: int  # Unix ms
    url: Optional[str] = None
    data: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "Notification":
        return cls(
            id=d["id"],
            channel=d["channel"],
            title=d["title"],
            body=d["body"],
            body_text=d.get("bodyText", ""),
            type=d["type"],
            created_at=d["createdAt"],
            updated_at=d.get("updatedAt", d["createdAt"]),
            expires_at=d["expiresAt"],
            url=d.get("url"),
            data=d.get("data") or {},
        )

    def to_dict(self) -> Dict[str, Any]:
        """API-shaped dict (camelCase), handy for JSON persistence."""
        d: Dict[str, Any] = {
            "id": self.id,
            "channel": self.channel,
            "title": self.title,
            "body": self.body,
            "bodyText": self.body_text,
            "type": self.type,
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
            "expiresAt": self.expires_at,
        }
        if self.url is not None:
            d["url"] = self.url
        if self.data:
            d["data"] = self.data
        return d

    @property
    def is_expired(self) -> bool:
        return self.expires_at <= int(time.time() * 1000)


@dataclass(frozen=True)
class PageMeta:
    count: int
    cursor: Optional[str]
    has_more: bool

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "PageMeta":
        return cls(count=d.get("count", 0), cursor=d.get("cursor"), has_more=d.get("hasMore", False))


@dataclass(frozen=True)
class NotificationPage:
    notifications: List[Notification]
    meta: PageMeta


@dataclass(frozen=True)
class FeedResult:
    items: List[Notification]
    deleted: List[Dict[str, str]]  # {"channel", "id", "reason"}
    cleared: List[Dict[str, str]]  # {"channel", "reason"}
    cursor: str
    has_more: bool
    reset: bool
    missing: List[str]
    poll_after: int


@dataclass(frozen=True)
class SyncResult:
    notifications: List[Notification]  # active, newest first
    added: List[Notification]
    updated: List[Notification]
    removed: List[str]  # ids
    changed: bool
    poll_after: int
    missing: List[str]


# ─── Exception ─────────────────────────────────────────────────────────────────


class NotificationAPIError(Exception):
    """Raised for API errors (code from the server) and for TIMEOUT / NETWORK_ERROR / PARSE_ERROR."""

    def __init__(
        self,
        code: str,
        message: str,
        http_status: int = 0,
        details: Optional[List[Dict[str, str]]] = None,
        retry_after: Optional[int] = None,
    ) -> None:
        super().__init__(f"[{code}] {message}")
        self.code = code
        self.message = message
        self.http_status = http_status
        self.status = http_status
        self.details = details or []
        self.retry_after = retry_after


# ─── Client ────────────────────────────────────────────────────────────────────


class NotificationClient:
    def __init__(
        self,
        base_url: str,
        api_key: Optional[str] = None,
        timeout: float = 15.0,
        user_agent: str = f"cf-notifications-python/{SDK_VERSION}",
    ) -> None:
        """`api_key` is the master API key or a scoped key (nmk_…). It is sent with every
        request: reads need it only for private channels, writes always."""
        if not base_url:
            raise ValueError("base_url is required")
        self._base_url = base_url.rstrip("/")
        self._api_key = api_key
        self._timeout = timeout
        self._user_agent = user_agent

    # ─── Reading (public channels need no key) ────────────────────────────────

    def feed(self, channels: Iterable[str], since: Optional[str] = None, limit: Optional[int] = None) -> FeedResult:
        """Incremental sync for up to 50 channels: a snapshot without `since`, only changes with it."""
        chans = list(channels)
        if not chans:
            raise ValueError("channels must not be empty")
        params: Dict[str, Any] = {"channels": ",".join(chans)}
        if since:
            params["since"] = since
        if limit:
            params["limit"] = limit
        res = self._request("GET", "/feed?" + urllib.parse.urlencode(params))
        data, meta = res.get("data", {}), res.get("meta", {})
        return FeedResult(
            items=[Notification.from_dict(n) for n in data.get("items", [])],
            deleted=list(data.get("deleted", [])),
            cleared=list(data.get("cleared", [])),
            cursor=str(meta.get("cursor", "")),
            has_more=bool(meta.get("hasMore", False)),
            reset=bool(meta.get("reset", False)),
            missing=list(meta.get("missing", [])),
            poll_after=int(meta.get("pollAfter", 60)),
        )

    def sync(self, channels: Iterable[str], state: Optional[Dict[str, Any]] = None, limit: int = 50) -> "FeedSync":
        return FeedSync(self, channels, state=state, limit=limit)

    def get_notifications(
        self,
        channel: str,
        type: Optional[str] = None,
        limit: int = 20,
        order: str = "desc",
        cursor: Optional[str] = None,
    ) -> NotificationPage:
        """One page of a channel."""
        params: Dict[str, Any] = {"limit": limit, "order": order}
        if type:
            params["type"] = type
        if cursor:
            params["cursor"] = cursor
        res = self._request("GET", f"/notifications/{_q(channel)}?" + urllib.parse.urlencode(params))
        return NotificationPage(
            notifications=[Notification.from_dict(n) for n in res.get("data", [])],
            meta=PageMeta.from_dict(res.get("meta", {})),
        )

    def get_notification(self, channel: str, notification_id: str) -> Notification:
        res = self._request("GET", f"/notifications/{_q(channel)}/{_q(notification_id)}")
        return Notification.from_dict(res["data"])

    def iterate_notifications(
        self, channel: str, type: Optional[str] = None, order: str = "desc"
    ) -> Generator[Notification, None, None]:
        """Every notification of a channel, page by page."""
        cursor: Optional[str] = None
        while True:
            page = self.get_notifications(channel, type=type, limit=100, order=order, cursor=cursor)
            yield from page.notifications
            if not page.meta.has_more or not page.meta.cursor:
                break
            cursor = page.meta.cursor

    def get_notifications_from_channels(
        self, channels: List[str], type: Optional[str] = None, limit: int = 50, **_ignored: Any
    ) -> List[Notification]:
        """Newest notifications of several channels in one /feed request, newest first."""
        if not channels:
            return []
        result = self.feed(channels, limit=min(limit, 100))
        items = [n for n in result.items if not type or n.type == type]
        return sorted(items, key=lambda n: n.created_at, reverse=True)

    def health(self) -> Dict[str, Any]:
        return self._request("GET", "/health")["data"]

    # ─── Writing (API key required) ───────────────────────────────────────────

    def notify(
        self,
        channel: str,
        title: Optional[str] = None,
        body: Optional[str] = None,
        *,
        format: Optional[str] = None,
        type: Optional[str] = None,
        url: Optional[str] = None,
        data: Optional[Dict[str, Any]] = None,
        ttl: Optional[int] = None,
        template: Optional[str] = None,
        vars: Optional[Dict[str, Any]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Notification:
        """Sends to one channel. Give title and body, or template="name" with vars={...}."""
        payload = _content(title, body, format, type, url, data, ttl, template, vars)
        payload["channel"] = channel
        res = self._request("POST", "/notify", payload, auth=True, idempotency_key=idempotency_key)
        return Notification.from_dict(res["data"])

    def broadcast(
        self,
        title: Optional[str] = None,
        body: Optional[str] = None,
        *,
        channels: Optional[List[str]] = None,
        all: bool = False,
        format: Optional[str] = None,
        type: Optional[str] = None,
        url: Optional[str] = None,
        data: Optional[Dict[str, Any]] = None,
        ttl: Optional[int] = None,
        template: Optional[str] = None,
        vars: Optional[Dict[str, Any]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Sends to `channels` or, with all=True, to every channel. Returns {sent, channels, notifications}."""
        if bool(channels) == bool(all):
            raise ValueError("pass either channels=[...] or all=True")
        payload = _content(title, body, format, type, url, data, ttl, template, vars)
        if all:
            payload["all"] = True
        else:
            payload["channels"] = list(channels or [])
        return self._request("POST", "/broadcast", payload, auth=True, idempotency_key=idempotency_key)["data"]

    def update_notification(
        self,
        channel: str,
        notification_id: str,
        *,
        title: Any = _UNSET,
        body: Any = _UNSET,
        format: Any = _UNSET,
        type: Any = _UNSET,
        url: Any = _UNSET,
        data: Any = _UNSET,
    ) -> Notification:
        """Pass only what changes. url=None or data=None removes them."""
        patch = {
            k: v
            for k, v in {"title": title, "body": body, "format": format, "type": type, "url": url, "data": data}.items()
            if v is not _UNSET
        }
        res = self._request(
            "PATCH", f"/notifications/{_q(channel)}/{_q(notification_id)}", patch, auth=True
        )
        return Notification.from_dict(res["data"])

    def delete_notification(self, channel: str, notification_id: str) -> None:
        self._request("DELETE", f"/notifications/{_q(channel)}/{_q(notification_id)}", auth=True)

    def clear_channel(self, channel: str) -> int:
        return self._request("DELETE", f"/notifications/{_q(channel)}", auth=True)["data"]["deleted"]

    def list_channels(self) -> List[Dict[str, Any]]:
        return self._request("GET", "/channels", auth=True)["data"]

    def create_channel(self, name: str, visibility: Optional[Visibility] = None) -> Dict[str, Any]:
        """Idempotent: an existing channel is returned unchanged. `visibility` defaults to the server setting."""
        body: Dict[str, Any] = {"name": name}
        if visibility is not None:
            body["visibility"] = visibility
        return self._request("POST", "/channels", body, auth=True)["data"]

    def set_channel_visibility(self, name: str, visibility: Visibility) -> Dict[str, Any]:
        """Makes a channel public or private. Readers that lose access drop its notifications."""
        return self._request("PATCH", f"/channels/{_q(name)}", {"visibility": visibility}, auth=True)["data"]

    def delete_channel(self, name: str) -> int:
        return self._request("DELETE", f"/channels/{_q(name)}", auth=True)["data"]["notificationsRemoved"]

    def channel_stats(self, name: str) -> Dict[str, Any]:
        return self._request("GET", f"/channels/{_q(name)}/stats", auth=True)["data"]

    # ─── Scheduled notifications ──────────────────────────────────────────────

    def schedule(
        self,
        send_at: Any,
        *,
        channel: Optional[str] = None,
        channels: Optional[List[str]] = None,
        all: bool = False,
        title: Optional[str] = None,
        body: Optional[str] = None,
        format: Optional[str] = None,
        type: Optional[str] = None,
        url: Optional[str] = None,
        data: Optional[Dict[str, Any]] = None,
        ttl: Optional[int] = None,
        template: Optional[str] = None,
        vars: Optional[Dict[str, Any]] = None,
        repeat: Optional[Dict[str, Any]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Sends later, once or repeatedly.

        `send_at` is a datetime (timezone-aware), Unix milliseconds or an ISO 8601 string.
        `repeat` is {"every": "hour"|"day"|"week"|"month", "interval"?, "timezone"?, "count"?, "until"?}.
        Give exactly one of channel, channels or all=True.
        """
        payload = _content(title, body, format, type, url, data, ttl, template, vars)
        if channel is not None:
            payload["channel"] = channel
        if channels is not None:
            payload["channels"] = list(channels)
        if all:
            payload["all"] = True
        payload["sendAt"] = _time(send_at)
        if repeat is not None:
            payload["repeat"] = dict(repeat)
            if "until" in payload["repeat"]:
                payload["repeat"]["until"] = _time(payload["repeat"]["until"])
        return self._request("POST", "/scheduled", payload, auth=True, idempotency_key=idempotency_key)["data"]

    def list_scheduled(self) -> List[Dict[str, Any]]:
        return self._request("GET", "/scheduled", auth=True)["data"]

    def get_scheduled(self, scheduled_id: str) -> Dict[str, Any]:
        return self._request("GET", f"/scheduled/{_q(scheduled_id)}", auth=True)["data"]

    def cancel_scheduled(self, scheduled_id: str) -> None:
        self._request("DELETE", f"/scheduled/{_q(scheduled_id)}", auth=True)

    # ─── Templates ────────────────────────────────────────────────────────────

    def put_template(self, name: str, title: str, body: str, **fields: Any) -> Dict[str, Any]:
        """Creates or replaces a template. Use {{name}} or {{name|fallback}} in title, body and url.

        Optional fields: description, format, type, url, data, ttl.
        """
        payload = {"title": title, "body": body, **{k: v for k, v in fields.items() if v is not None}}
        return self._request("PUT", f"/templates/{_q(name)}", payload, auth=True)["data"]

    def list_templates(self) -> List[Dict[str, Any]]:
        return self._request("GET", "/templates", auth=True)["data"]

    def get_template(self, name: str) -> Dict[str, Any]:
        return self._request("GET", f"/templates/{_q(name)}", auth=True)["data"]

    def delete_template(self, name: str) -> None:
        self._request("DELETE", f"/templates/{_q(name)}", auth=True)

    # ─── Delivery reports ─────────────────────────────────────────────────────

    def get_delivery(self, channel: str, notification_id: str) -> Dict[str, Any]:
        """Messages sent, failed, removed and retrying per transport, and the opens reported.

        Needs a key with publish access to the channel.
        """
        return self._request("GET", f"/notifications/{_q(channel)}/{_q(notification_id)}/delivery", auth=True)["data"]

    def report_opened(
        self, channel: str, notification_id: str, source: Literal["inbox", "fcm", "webpush"] = "inbox"
    ) -> None:
        """Counts an open in the delivery report (e.g. when a user opens the notification in your app)."""
        self._request("POST", f"/notifications/{_q(channel)}/{_q(notification_id)}/opened", {"source": source})

    # ─── Webhooks (master API key) ────────────────────────────────────────────

    def list_webhooks(self) -> List[Dict[str, Any]]:
        return self._request("GET", "/webhooks", auth=True)["data"]

    def create_webhook(
        self,
        name: str,
        kind: Literal["discord", "slack", "json"],
        url: str,
        channels: Optional[Iterable[str]] = None,
        types: Optional[Iterable[str]] = None,
        enabled: bool = True,
    ) -> Dict[str, Any]:
        """Posts new notifications to Discord, Slack or your own server ("json", signed: keep `secret`).

        `channels` holds names, prefixes ending in "*" or "*" (default every channel); `types` limits the types.
        """
        body: Dict[str, Any] = {"name": name, "kind": kind, "url": url, "enabled": enabled}
        if channels is not None:
            body["channels"] = list(channels)
        if types is not None:
            body["types"] = list(types)
        return self._request("POST", "/webhooks", body, auth=True)["data"]

    def get_webhook(self, webhook_id: str) -> Dict[str, Any]:
        return self._request("GET", f"/webhooks/{_q(webhook_id)}", auth=True)["data"]

    def update_webhook(self, webhook_id: str, **changes: Any) -> Dict[str, Any]:
        """Changes name, url, channels, types (None: every type), enabled or rotateSecret=True."""
        mapping = {"rotate_secret": "rotateSecret"}
        body = {mapping.get(k, k): (list(v) if isinstance(v, (tuple, set)) else v) for k, v in changes.items()}
        return self._request("PATCH", f"/webhooks/{_q(webhook_id)}", body, auth=True)["data"]

    def delete_webhook(self, webhook_id: str) -> None:
        self._request("DELETE", f"/webhooks/{_q(webhook_id)}", auth=True)

    def test_webhook(self, webhook_id: str) -> Dict[str, Any]:
        """Sends a test message now: {"delivered", "httpStatus", "detail", "webhook"}."""
        return self._request("POST", f"/webhooks/{_q(webhook_id)}/test", auth=True)["data"]

    def session(self) -> Dict[str, Any]:
        """Describes the key in use: its scopes and channel patterns, or admin=True."""
        return self._request("GET", "/auth/session", auth=True)["data"]

    # ─── API keys (master API key only) ───────────────────────────────────────

    def create_key(
        self,
        name: str,
        scopes: Iterable[Scope],
        channels: Iterable[str],
        expires_in_days: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Creates a scoped key and returns {"key": {...}, "token": "nmk_…"}. The token is shown only once.

        `channels` holds exact names, prefixes ending in "*" (e.g. "user-*"), or "*" for every channel.
        """
        body: Dict[str, Any] = {"name": name, "scopes": list(scopes), "channels": list(channels)}
        if expires_in_days is not None:
            body["expiresInDays"] = expires_in_days
        return self._request("POST", "/keys", body, auth=True)["data"]

    def list_keys(self) -> List[Dict[str, Any]]:
        return self._request("GET", "/keys", auth=True)["data"]

    def revoke_key(self, key_id: str) -> Dict[str, Any]:
        """Revokes a key at once."""
        return self._request("DELETE", f"/keys/{_q(key_id)}", auth=True)["data"]

    # ─── Transport ────────────────────────────────────────────────────────────

    def _request(
        self,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]] = None,
        auth: bool = False,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        headers = {"Accept": "application/json", "User-Agent": self._user_agent}
        if auth and not self._api_key:
            raise NotificationAPIError("UNAUTHORIZED", "This method needs api_key in the client")
        if self._api_key:
            headers["Authorization"] = f"Bearer {self._api_key}"
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode("utf-8")
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key

        req = urllib.request.Request(self._base_url + path, data=data, method=method, headers=headers)
        status = 0
        retry_after: Optional[int] = None
        try:
            with urllib.request.urlopen(req, timeout=self._timeout) as resp:
                status = resp.status
                raw = resp.read().decode("utf-8")
        except urllib.error.HTTPError as exc:
            status = exc.code
            retry_after = _retry_after(exc.headers.get("Retry-After") if exc.headers else None)
            try:
                raw = exc.read().decode("utf-8")
            except (socket.timeout, TimeoutError) as err:
                raise NotificationAPIError("TIMEOUT", f"Timed out after {self._timeout}s", status) from err
        except urllib.error.URLError as exc:
            if isinstance(exc.reason, (socket.timeout, TimeoutError)):
                raise NotificationAPIError("TIMEOUT", f"Timed out after {self._timeout}s") from exc
            raise NotificationAPIError("NETWORK_ERROR", str(exc.reason)) from exc
        except (socket.timeout, TimeoutError) as exc:
            raise NotificationAPIError("TIMEOUT", f"Timed out after {self._timeout}s") from exc
        except OSError as exc:
            raise NotificationAPIError("NETWORK_ERROR", str(exc)) from exc

        try:
            payload = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise NotificationAPIError(
                "PARSE_ERROR", f"Invalid JSON (HTTP {status}): {raw[:200]}", status, retry_after=retry_after
            ) from exc
        if not isinstance(payload, dict) or not payload.get("success"):
            err = payload.get("error") if isinstance(payload, dict) else None
            err = err if isinstance(err, dict) else {}
            raise NotificationAPIError(
                err.get("code", "UNKNOWN"),
                err.get("message", f"HTTP {status}"),
                status,
                details=err.get("details"),
                retry_after=retry_after,
            )
        return payload


# ─── Webhook signatures ────────────────────────────────────────────────────────


def verify_webhook(
    secret: str,
    body: Any,
    timestamp: Any,
    signature: Optional[str],
    tolerance_seconds: int = 300,
) -> bool:
    """Checks a request from a "json" webhook.

    Pass the raw body (bytes or str, as received) and the X-Webhook-Timestamp and
    X-Webhook-Signature headers. Requests older than `tolerance_seconds` are rejected
    (0 turns the age check off).
    """
    try:
        ts = int(str(timestamp))
    except (TypeError, ValueError):
        return False
    if not secret or not signature:
        return False
    if tolerance_seconds > 0 and abs(time.time() - ts) > tolerance_seconds:
        return False
    raw = body if isinstance(body, (bytes, bytearray)) else str(body).encode("utf-8")
    mac = hmac.new(secret.encode("utf-8"), str(ts).encode("ascii") + b"." + bytes(raw), hashlib.sha256)
    return hmac.compare_digest("v1=" + mac.hexdigest(), signature.strip())


# ─── FeedSync ──────────────────────────────────────────────────────────────────


class FeedSync:
    """
    Keeps a local, consistent copy of channels using /feed.

    Save `export_state()` (it is JSON-serializable) and pass it back as `state`
    to resume after a restart without downloading everything again.
    """

    def __init__(
        self,
        client: NotificationClient,
        channels: Iterable[str],
        state: Optional[Dict[str, Any]] = None,
        limit: int = 50,
    ) -> None:
        self.client = client
        self.channels = sorted(set(channels))
        if not self.channels:
            raise ValueError("channels must not be empty")
        self.limit = limit
        self._items: Dict[str, Notification] = {}
        self._cursor: Optional[str] = None
        self.poll_after = 60
        self.missing: List[str] = []
        if state and sorted(state.get("channels", [])) == self.channels:
            self._cursor = state.get("cursor")
            for d in state.get("items", []):
                n = Notification.from_dict(d)
                self._items[n.id] = n

    @property
    def cursor(self) -> Optional[str]:
        return self._cursor

    @property
    def notifications(self) -> List[Notification]:
        """Active notifications, newest first."""
        now = int(time.time() * 1000)
        return sorted((n for n in self._items.values() if n.expires_at > now), key=lambda n: n.created_at, reverse=True)

    def export_state(self) -> Dict[str, Any]:
        return {
            "version": 1,
            "channels": self.channels,
            "cursor": self._cursor,
            "items": [n.to_dict() for n in self._items.values()],
        }

    def sync(self) -> SyncResult:
        """Fetches all pending changes (following has_more) and applies them."""
        before = dict(self._items)
        rounds = 0
        while True:
            page = self.client.feed(self.channels, since=self._cursor, limit=self.limit)
            self._apply(page)
            rounds += 1
            if not page.has_more or rounds >= 50:
                break

        now = int(time.time() * 1000)
        for nid in [nid for nid, n in self._items.items() if n.expires_at <= now]:
            del self._items[nid]
        self.poll_after = page.poll_after
        self.missing = page.missing

        added = [n for nid, n in self._items.items() if nid not in before]
        updated = [n for nid, n in self._items.items() if nid in before and before[nid].updated_at != n.updated_at]
        removed = [nid for nid in before if nid not in self._items]
        return SyncResult(
            notifications=self.notifications,
            added=added,
            updated=updated,
            removed=removed,
            changed=bool(added or updated or removed),
            poll_after=self.poll_after,
            missing=self.missing,
        )

    def _apply(self, page: FeedResult) -> None:
        if page.reset or self._cursor is None:
            self._items.clear()
        # Cleared channels (any reason, including access_revoked) and channels the key can no
        # longer read (listed in missing) lose their local notifications.
        gone = {c["channel"] for c in page.cleared} | set(page.missing)
        if gone:
            for nid in [nid for nid, n in self._items.items() if n.channel in gone]:
                del self._items[nid]
        for d in page.deleted:
            self._items.pop(d["id"], None)
        for n in page.items:
            self._items[n.id] = n
        self._cursor = page.cursor

    def run_forever(
        self,
        on_change: Callable[[SyncResult], None],
        on_error: Optional[Callable[[Exception], None]] = None,
        stop: Optional[threading.Event] = None,
    ) -> None:
        """
        Blocking loop: syncs, calls `on_change` on the first sync and whenever something
        changed, waits `poll_after` seconds, honours Retry-After and backs off on errors
        (1, 2, 4 … 15 minutes). Set the `stop` event to end it.
        """
        stop = stop or threading.Event()
        first = True
        failures = 0
        while not stop.is_set():
            try:
                result = self.sync()
                failures = 0
                if first or result.changed:
                    on_change(result)
                first = False
                wait = result.poll_after
            except NotificationAPIError as exc:
                failures += 1
                if on_error:
                    on_error(exc)
                wait = exc.retry_after if exc.retry_after else min(60 * 2 ** (failures - 1), 900)
            stop.wait(wait)


# ─── Helpers ───────────────────────────────────────────────────────────────────


def _q(segment: str) -> str:
    return urllib.parse.quote(str(segment), safe="")


def _retry_after(value: Optional[str]) -> Optional[int]:
    try:
        return int(value) if value else None
    except ValueError:
        return None


def _content(
    title: Optional[str],
    body: Optional[str],
    format: Optional[str],
    type: Optional[str],
    url: Optional[str],
    data: Optional[Dict[str, Any]],
    ttl: Optional[int],
    template: Optional[str] = None,
    vars: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    if template is None and (title is None or body is None):
        raise ValueError("give title and body, or a template")
    payload: Dict[str, Any] = {}
    for key, value in (
        ("title", title),
        ("body", body),
        ("format", format),
        ("type", type),
        ("url", url),
        ("data", data),
        ("ttl", ttl),
        ("template", template),
        ("vars", vars),
    ):
        if value is not None:
            payload[key] = value
    return payload


def _time(value: Any) -> Any:
    """datetime → Unix ms; numbers and ISO strings pass through."""
    if hasattr(value, "timestamp"):
        if getattr(value, "tzinfo", None) is None:
            raise ValueError("use a timezone-aware datetime")
        return int(value.timestamp() * 1000)
    return value


# ─── CLI ───────────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Notification Manager CLI")
    parser.add_argument("--url", required=True, help="API base URL")
    parser.add_argument("--channel", required=True, action="append", help="repeat for several channels")
    parser.add_argument("--watch", action="store_true", help="keep syncing and print changes")
    args = parser.parse_args()

    feed_sync = NotificationClient(args.url).sync(args.channel)

    def show(result: SyncResult) -> None:
        for n in result.added + result.updated:
            print(f"[{n.type.upper()}] {n.channel}: {n.title} — {n.body_text}")
        for nid in result.removed:
            print(f"(removed {nid})")

    if args.watch:
        try:
            feed_sync.run_forever(show, on_error=lambda e: print(f"error: {e}"))
        except KeyboardInterrupt:
            pass
    else:
        show(feed_sync.sync())
