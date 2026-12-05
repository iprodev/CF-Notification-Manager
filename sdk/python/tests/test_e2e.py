"""End-to-end tests against a running Worker (NM_BASE_URL, NM_API_KEY); see sdk/e2e/run.sh."""

import http.server
import json
import os
import sys
import threading
import time
import unittest
import uuid

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from notification_client import FeedSync, NotificationAPIError, NotificationClient, verify_webhook  # noqa: E402

BASE = os.environ.get("NM_BASE_URL")
KEY = os.environ.get("NM_API_KEY")


def uniq(prefix: str = "py") -> str:
    return f"{prefix}-{uuid.uuid4().hex[:10]}"


class _Slow(http.server.BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        time.sleep(1.5)
        self.send_response(200)
        self.end_headers()

    def log_message(self, *args):
        pass


class OfflineTests(unittest.TestCase):
    def test_verify_webhook(self):
        body = '{"event":"webhook.test","webhookId":"wh_1"}'
        sig = "v1=1cd7bd9cb356ca83c08e98a2ff35196fc27ee87515a54432941cf5c4f20e461f"
        self.assertTrue(verify_webhook("whsec_test-secret", body, "1700000000", sig, tolerance_seconds=0))
        self.assertTrue(verify_webhook("whsec_test-secret", body.encode(), 1700000000, sig, tolerance_seconds=0))
        self.assertFalse(verify_webhook("whsec_test-secret", body + " ", "1700000000", sig, tolerance_seconds=0))
        self.assertFalse(verify_webhook("whsec_other", body, "1700000000", sig, tolerance_seconds=0))
        self.assertFalse(verify_webhook("whsec_test-secret", body, "1700000000", sig))
        self.assertFalse(verify_webhook("whsec_test-secret", body, None, sig, tolerance_seconds=0))

    def test_timeout_is_wrapped(self):
        server = http.server.HTTPServer(("127.0.0.1", 0), _Slow)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            client = NotificationClient(f"http://127.0.0.1:{server.server_port}", timeout=0.3)
            with self.assertRaises(NotificationAPIError) as ctx:
                client.health()
            self.assertEqual(ctx.exception.code, "TIMEOUT")
        finally:
            server.shutdown()

    def test_network_error_is_wrapped(self):
        with self.assertRaises(NotificationAPIError) as ctx:
            NotificationClient("http://127.0.0.1:9", timeout=2).health()
        self.assertEqual(ctx.exception.code, "NETWORK_ERROR")

    def test_writes_need_api_key(self):
        with self.assertRaises(NotificationAPIError) as ctx:
            NotificationClient("http://127.0.0.1:9").notify("x", "t", "b")
        self.assertEqual(ctx.exception.code, "UNAUTHORIZED")

    def test_broadcast_needs_target(self):
        with self.assertRaises(ValueError):
            NotificationClient("http://x", api_key="k").broadcast("t", "b")


@unittest.skipUnless(BASE, "NM_BASE_URL not set")
class EndToEndTests(unittest.TestCase):
    def setUp(self):
        self.admin = NotificationClient(BASE, api_key=KEY)
        self.reader = NotificationClient(BASE)

    def test_publish_sync_edit_delete_resume(self):
        a, b = uniq(), uniq()
        sync = self.reader.sync([a, b])
        r = sync.sync()
        self.assertEqual(r.notifications, [])
        self.assertEqual(sorted(r.missing), sorted([a, b]))

        n1 = self.admin.notify(a, "One", "first\nsecond", format="text", data={"n": 1}, idempotency_key=f"k-{a}")
        again = self.admin.notify(a, "One", "first\nsecond", format="text", data={"n": 1}, idempotency_key=f"k-{a}")
        self.assertEqual(again.id, n1.id)
        self.assertEqual(n1.body_text, "first\nsecond")

        sent = self.admin.broadcast("Two", "<b>bold</b><script>x()</script>", channels=[a, b], type="warning")
        self.assertEqual(sent["sent"], 2)

        r = sync.sync()
        self.assertEqual(len(r.added), 3)
        self.assertTrue(all("script" not in n.body for n in r.notifications))
        self.assertEqual(r.poll_after, 5)

        self.admin.update_notification(a, n1.id, title="One!", data=None)
        r = sync.sync()
        self.assertEqual([n.title for n in r.updated], ["One!"])
        self.assertEqual(r.updated[0].data, {})

        self.admin.delete_notification(a, n1.id)
        r = sync.sync()
        self.assertEqual(r.removed, [n1.id])

        self.assertEqual(self.admin.clear_channel(b), 1)
        r = sync.sync()
        self.assertEqual(len(r.removed), 1)
        self.assertEqual(len(r.notifications), 1)

        state = json.loads(json.dumps(sync.export_state()))
        resumed = FeedSync(self.reader, [b, a], state=state)
        self.assertEqual(len(resumed.notifications), 1)
        r = resumed.sync()
        self.assertFalse(r.changed)

        page = self.reader.get_notifications(a, limit=10)
        self.assertEqual(len(page.notifications), 1)
        self.assertEqual(len(list(self.reader.iterate_notifications(a))), 1)
        self.assertEqual(len(self.reader.get_notifications_from_channels([a, b])), 1)
        self.assertEqual(self.reader.get_notification(a, page.notifications[0].id).id, page.notifications[0].id)

        self.assertEqual(self.admin.channel_stats(a)["total"], 1)
        self.assertTrue(any(c["name"] == a for c in self.admin.list_channels()))
        self.assertEqual(self.admin.delete_channel(a), 1)
        self.assertEqual(sync.sync().notifications, [])

    def test_errors(self):
        with self.assertRaises(NotificationAPIError) as ctx:
            self.admin.notify("BAD NAME", "t", "b")
        self.assertEqual(ctx.exception.code, "INVALID_CHANNEL")
        self.assertEqual(ctx.exception.status, 400)
        with self.assertRaises(NotificationAPIError) as ctx:
            self.admin.notify("ok", "", "b")
        self.assertEqual(ctx.exception.details[0]["path"], "title")
        with self.assertRaises(NotificationAPIError) as ctx:
            NotificationClient(BASE, api_key="wrong-wrong-wrong").list_channels()
        self.assertEqual(ctx.exception.status, 401)

    def test_run_forever_stops(self):
        ch = uniq()
        self.admin.notify(ch, "Watched", "x", format="text")
        stop = threading.Event()
        seen = []

        def on_change(result):
            seen.append(result)
            stop.set()

        self.reader.sync([ch]).run_forever(on_change, stop=stop)
        self.assertEqual(seen[0].notifications[0].title, "Watched")

    def test_private_channels_and_scoped_keys(self):
        prefix = uniq("pyp")
        ch = f"{prefix}-a"
        self.assertEqual(self.admin.create_channel(ch, visibility="private")["visibility"], "private")
        self.admin.notify(ch, "Secret", "x", format="text")

        anon = self.reader.sync([ch])
        r = anon.sync()
        self.assertEqual(r.notifications, [])
        self.assertEqual(r.missing, [ch])

        created = self.admin.create_key("py e2e", ["read"], [f"{prefix}-*"], expires_in_days=1)
        token = created["token"]
        self.assertTrue(token.startswith("nmk_"))
        reader = NotificationClient(BASE, api_key=token)
        self.assertEqual(reader.session()["scopes"], ["read"])
        sync = reader.sync([ch])
        self.assertEqual([n.title for n in sync.sync().notifications], ["Secret"])
        self.assertEqual(len(reader.get_notifications(ch).notifications), 1)
        with self.assertRaises(NotificationAPIError) as ctx:
            reader.notify(ch, "t", "b")
        self.assertEqual((ctx.exception.code, ctx.exception.status), ("FORBIDDEN", 403))

        self.admin.set_channel_visibility(ch, "public")
        self.assertEqual(len(anon.sync().notifications), 1)
        self.admin.set_channel_visibility(ch, "private")
        r = anon.sync()
        self.assertEqual(r.notifications, [])
        self.assertEqual(len(r.removed), 1)

        key_id = created["key"]["id"]
        self.assertTrue(any(k["id"] == key_id for k in self.admin.list_keys()))
        self.assertIsNotNone(self.admin.revoke_key(key_id)["revokedAt"])
        with self.assertRaises(NotificationAPIError) as ctx:
            sync.sync()
        self.assertEqual(ctx.exception.status, 401)

    def test_templates_and_scheduling(self):
        tpl, ch = uniq("pytpl"), uniq("pysch")
        t = self.admin.put_template(tpl, "Order {{orderId}} shipped", "Hi {{name|there}}", format="text", type="success")
        self.assertEqual([v["name"] for v in t["variables"]], ["name", "orderId"])
        n = self.admin.notify(ch, template=tpl, vars={"orderId": 42})
        self.assertEqual((n.title, n.body_text), ("Order 42 shipped", "Hi there"))
        with self.assertRaises(NotificationAPIError) as ctx:
            self.admin.notify(ch, template=tpl)
        self.assertEqual(ctx.exception.details[0]["path"], "vars.orderId")
        self.assertTrue(any(x["name"] == tpl for x in self.admin.list_templates()))

        import datetime

        soon = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=2)
        once = self.admin.schedule(soon, channel=ch, title="Later", body="x", format="text")
        self.assertIsNone(once["repeat"])
        weekly = self.admin.schedule(
            int(time.time() * 1000) + 86_400_000,
            channel=ch,
            template=tpl,
            vars={"orderId": 7},
            repeat={"every": "week", "timezone": "Europe/Stockholm", "count": 3},
        )
        self.assertEqual(weekly["title"], "Order 7 shipped")
        self.assertTrue(any(s["id"] == weekly["id"] for s in self.admin.list_scheduled()))
        self.admin.cancel_scheduled(weekly["id"])
        with self.assertRaises(NotificationAPIError) as ctx:
            self.admin.get_scheduled(weekly["id"])
        self.assertEqual(ctx.exception.status, 404)

        sync = self.reader.sync([ch])
        titles: list = []
        for _ in range(20):
            titles = [x.title for x in sync.sync().notifications]
            if "Later" in titles:
                break
            time.sleep(0.5)
        self.assertIn("Later", titles)
        self.admin.delete_template(tpl)

    def test_delivery_and_webhooks(self):
        ch = uniq("pydlv")
        n = self.admin.notify(ch, "Report", "Body", format="text")
        self.reader.report_opened(ch, n.id)
        self.reader.report_opened(ch, n.id, source="fcm")
        report = self.admin.get_delivery(ch, n.id)
        self.assertEqual(report["totals"]["opened"], 2)
        self.assertEqual(report["transports"]["fcm"]["opened"], 1)

        hook = self.admin.create_webhook("py", "json", "https://hooks.example.org/py", channels=[ch])
        self.assertTrue(hook["secret"].startswith("whsec_"))
        self.assertTrue(any(w["id"] == hook["id"] for w in self.admin.list_webhooks()))
        updated = self.admin.update_webhook(hook["id"], types=["error"], rotate_secret=True)
        self.assertEqual(updated["types"], ["error"])
        self.assertNotEqual(updated["secret"], hook["secret"])
        self.assertEqual(self.admin.get_webhook(hook["id"])["name"], "py")
        self.assertIn("delivered", self.admin.test_webhook(hook["id"]))
        self.admin.delete_webhook(hook["id"])
        with self.assertRaises(NotificationAPIError) as ctx:
            self.admin.get_webhook(hook["id"])
        self.assertEqual(ctx.exception.status, 404)


if __name__ == "__main__":
    unittest.main()
