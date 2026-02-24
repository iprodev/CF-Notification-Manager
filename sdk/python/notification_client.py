"""
Cloudflare Worker Notification API — Python Client SDK

Read-only client for polling notifications from a channel.
No API key required — GET /notifications/:channel is public.

Requirements: Python 3.9+ (stdlib only, no third-party deps)

Usage:
    from notification_client import NotificationClient

    client = NotificationClient("https://your-worker.workers.dev")
    page   = client.get_notifications("my-app", limit=10)
    for n in page.notifications:
        print(n.title, n.body)
"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Generator, Literal, Optional


NotificationType = Literal["info", "success", "warning", "error"]


# ─── Data classes ──────────────────────────────────────────────────────────────

@dataclass(frozen=True)
class Notification:
    id: str
    channel: str
    title: str
    body: str
    type: NotificationType
    created_at: int              # Unix ms
    expires_at: int              # Unix ms
    data: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "Notification":
        return cls(
            id         = d["id"],
            channel    = d["channel"],
            title      = d["title"],
            body       = d["body"],
            type       = d["type"],
            created_at = d["createdAt"],
            expires_at = d["expiresAt"],
            data       = d.get("data") or {},
        )


@dataclass(frozen=True)
class PageMeta:
    count: int
    cursor: Optional[str]
    has_more: bool

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "PageMeta":
        return cls(
            count    = d.get("count", 0),
            cursor   = d.get("cursor"),
            has_more = d.get("hasMore", False),
        )


@dataclass(frozen=True)
class NotificationPage:
    notifications: list[Notification]
    meta: PageMeta


# ─── Exception ─────────────────────────────────────────────────────────────────

class NotificationAPIError(Exception):
    def __init__(self, code: str, message: str, http_status: int = 0) -> None:
        super().__init__(f"[{code}] {message}")
        self.code        = code
        self.message     = message
        self.http_status = http_status


# ─── Client ────────────────────────────────────────────────────────────────────

class NotificationClient:
    """
    Read-only client for the Cloudflare Worker Notification API.
    No credentials needed — notification reads are public.
    """

    def __init__(self, base_url: str, timeout: float = 10.0) -> None:
        self._base_url = base_url.rstrip("/")
        self._timeout  = timeout

    # ─── Read operations ─────────────────────────────────────────────────────

    def get_notifications(
        self,
        channel: str,
        type: NotificationType | None = None,
        limit: int = 20,
        order: Literal["asc", "desc"] = "desc",
        cursor: str | None = None,
    ) -> NotificationPage:
        """List notifications for a channel (paginated)."""
        params: dict[str, Any] = {"limit": limit, "order": order}
        if type:
            params["type"] = type
        if cursor:
            params["cursor"] = cursor

        qs   = urllib.parse.urlencode(params)
        path = f"/notifications/{channel}?{qs}"

        result = self._request(path)
        return NotificationPage(
            notifications=[Notification.from_dict(n) for n in result.get("data", [])],
            meta=PageMeta.from_dict(result.get("meta", {})),
        )

    def get_notification(self, channel: str, notification_id: str) -> Notification:
        """Fetch a single notification by ID."""
        result = self._request(f"/notifications/{channel}/{notification_id}")
        return Notification.from_dict(result["data"])

    # ─── Multi-channel ────────────────────────────────────────────────────────

    def get_notifications_from_channels(
        self,
        channels: list[str],
        type: NotificationType | None = None,
        limit: int = 20,
        order: Literal["asc", "desc"] = "desc",
        max_workers: int = 8,
    ) -> list[Notification]:
        """
        Fetch notifications from multiple channels in parallel using threads,
        then merge and sort by createdAt descending.

        :param channels:    List of channel names to fetch from.
        :param type:        Optional type filter applied to every channel.
        :param limit:       Per-channel limit (1-100).
        :param max_workers: Max parallel threads (default 8).
        :returns:           Flat list of Notification objects, newest first.
        :raises NotificationAPIError: if every channel request fails.
        """
        from concurrent.futures import ThreadPoolExecutor, as_completed

        if not channels:
            return []

        def fetch_one(channel: str) -> list[Notification]:
            page = self.get_notifications(channel, type=type, limit=limit, order=order)
            return page.notifications

        results: list[Notification] = []
        errors:  list[str]          = []

        with ThreadPoolExecutor(max_workers=min(max_workers, len(channels))) as pool:
            future_to_channel = {pool.submit(fetch_one, ch): ch for ch in channels}

            for future in as_completed(future_to_channel):
                channel = future_to_channel[future]
                try:
                    results.extend(future.result())
                except NotificationAPIError as exc:
                    errors.append(f"[{channel}] {exc}")

        if not results and errors:
            raise NotificationAPIError("MULTI_CHANNEL_ERROR", "; ".join(errors))

        results.sort(key=lambda n: n.created_at, reverse=True)
        return results

    # ─── Pagination helper ────────────────────────────────────────────────────

    def iterate_notifications(
        self,
        channel: str,
        type: NotificationType | None = None,
        order: Literal["asc", "desc"] = "desc",
    ) -> Generator[Notification, None, None]:
        """Yield all notifications for a channel, fetching pages automatically."""
        cursor: str | None = None

        while True:
            page = self.get_notifications(channel, type=type, limit=100, order=order, cursor=cursor)
            yield from page.notifications

            if not page.meta.has_more or not page.meta.cursor:
                break
            cursor = page.meta.cursor

    # ─── HTTP transport ───────────────────────────────────────────────────────

    def _request(self, path: str) -> dict[str, Any]:
        url = self._base_url + path
        req = urllib.request.Request(
            url,
            headers={"Accept": "application/json", "User-Agent": "cf-notifications-python-sdk/1.0"},
        )

        try:
            with urllib.request.urlopen(req, timeout=self._timeout) as resp:
                raw = resp.read().decode()
        except urllib.error.HTTPError as exc:
            raw    = exc.read().decode()
            status = exc.code
            try:
                payload = json.loads(raw)
                err     = payload.get("error", {})
                raise NotificationAPIError(
                    err.get("code", "UNKNOWN"),
                    err.get("message", f"HTTP {status}"),
                    http_status=status,
                ) from exc
            except (json.JSONDecodeError, KeyError):
                raise NotificationAPIError("HTTP_ERROR", raw or f"HTTP {status}", status) from exc
        except urllib.error.URLError as exc:
            raise NotificationAPIError("NETWORK_ERROR", str(exc.reason)) from exc

        try:
            payload = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise NotificationAPIError("PARSE_ERROR", f"Invalid JSON: {raw[:200]}") from exc

        if not payload.get("success"):
            err = payload.get("error", {})
            raise NotificationAPIError(err.get("code", "UNKNOWN"), err.get("message", "Unknown error"))

        return payload


# ─── CLI ─────────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="CF Notifications CLI")
    parser.add_argument("--url",     required=True, help="API base URL")
    parser.add_argument("--channel", required=True)
    parser.add_argument("--limit",   type=int, default=20)
    parser.add_argument("--type",    choices=["info", "success", "warning", "error"])

    args   = parser.parse_args()
    client = NotificationClient(args.url)
    page   = client.get_notifications(args.channel, type=args.type, limit=args.limit)

    for n in page.notifications:
        print(f"[{n.type.upper()}] {n.title}: {n.body}")
    print(f"\n{page.meta.count} notifications, hasMore={page.meta.has_more}")
