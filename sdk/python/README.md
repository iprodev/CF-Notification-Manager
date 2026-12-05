# Python SDK

One module that uses only the standard library. Python 3.9+.

```bash
pip install "git+https://github.com/iprodev/CF-Notification-Manager#subdirectory=sdk/python"
```

Or copy `notification_client.py` into your project.

## Keep in sync

```python
import json, pathlib
from notification_client import NotificationClient

state_file = pathlib.Path("nm-state.json")
client = NotificationClient("https://your-worker.workers.dev")
sync = client.sync(["my-shop", "server-alerts"], state=json.loads(state_file.read_text()) if state_file.exists() else None)

def on_change(result):
    state_file.write_text(json.dumps(sync.export_state()))
    for n in result.added:
        print(n.type, n.title, n.body_text)

sync.run_forever(on_change, on_error=print)   # blocking; pass stop=threading.Event() to end it
```

For a single sync, call `result = sync.sync()` and wait `result.poll_after` seconds before calling it again.

## Publish

```python
admin = NotificationClient(url, api_key=os.environ["API_KEY"])
admin.notify("my-shop", "New order", "Order #1042", format="text", type="success",
             data={"orderId": 1042}, idempotency_key="order-1042")
admin.broadcast("Maintenance", "Tonight 02:00 UTC", channels=["shop-a", "shop-b"])
admin.update_notification("my-shop", nid, title="Order shipped", url=None)   # None removes url/data
```

Errors raise `NotificationAPIError`, which has `code`, `status`, `details` and `retry_after`. A command-line client is included: `python notification_client.py --url … --channel my-shop --watch`.

## Private channels and keys

Public channels need no key. For private channels pass a key with only the `read` scope; it is sent with every request:

```python
reader = NotificationClient(url, api_key="nmk_…")  # read-only key
sync = reader.sync(["team-alerts"])

# With the master key (server side):
created = admin.create_key("Billing bot", ["publish"], ["billing-*"], expires_in_days=365)
token = created["token"]  # shown only once
admin.create_channel("team-alerts", visibility="private")
admin.set_channel_visibility("team-alerts", "public")
admin.list_keys()
admin.revoke_key(created["key"]["id"])
reader.session()  # {"via": "key", "scopes": ["read"], ...}
```

Outside the key's scopes or channels you get `NotificationAPIError` with code `FORBIDDEN` (403); a revoked key gets `UNAUTHORIZED` (401).

## Templates and scheduling

```python
admin.put_template("order-shipped", "Order {{orderId}} shipped", "Hi {{name|there}}", format="text")
admin.notify("my-shop", template="order-shipped", vars={"orderId": 1042})

import datetime, zoneinfo
first = datetime.datetime(2026, 12, 7, 9, 20, tzinfo=zoneinfo.ZoneInfo("Europe/Stockholm"))
s = admin.schedule(first, channel="team", title="Stand-up", body="In 10 minutes",
                   repeat={"every": "day", "timezone": "Europe/Stockholm", "count": 30})
admin.list_scheduled()
admin.cancel_scheduled(s["id"])
```

## Delivery reports and webhooks

```python
report = admin.get_delivery("my-shop", notification_id)
print(report["totals"])          # sent, failed, removed, retrying, opened
client.report_opened("my-shop", notification_id)          # an open in your own UI

admin.create_webhook("Alerts", "discord", discord_url, channels=["shop-*"], types=["error"])
hook = admin.create_webhook("Backend", "json", "https://api.example.com/hooks/notifications")
# keep hook["secret"] on your server
```

Check json webhook requests with the raw body (Flask):

```python
from notification_client import verify_webhook

@app.post("/hooks/notifications")
def hook():
    if not verify_webhook(SECRET, request.get_data(), request.headers.get("X-Webhook-Timestamp"),
                          request.headers.get("X-Webhook-Signature")):
        abort(401)
    event = request.get_json()
    return "", 204
```
