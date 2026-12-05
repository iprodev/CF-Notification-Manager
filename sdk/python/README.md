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
