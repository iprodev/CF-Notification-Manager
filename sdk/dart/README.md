# Dart / Flutter SDK

Works in Flutter (Android, iOS, web, desktop) and plain Dart. It depends only on `package:http` and `package:web_socket_channel`.

```yaml
dependencies:
  cf_notifications:
    git:
      url: https://github.com/iprodev/CF-Notification-Manager.git
      path: sdk/dart
```

The model class is `CfNotification`, so it does not clash with Flutter's own `Notification`.

## Flutter: live list that pauses in the background

```dart
class _InboxState extends State<Inbox> with WidgetsBindingObserver {
  final client = NotificationClient('https://your-worker.workers.dev');
  late final FeedSync sync;
  StreamSubscription<SyncResult>? sub;
  List<CfNotification> items = [];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    final saved = prefs.getString('nm');                  // shared_preferences
    sync = client.sync(['my-shop'], state: saved == null ? null : jsonDecode(saved));
    sub = sync.live().listen((r) {                       // WebSocket; use watch() to poll instead
      prefs.setString('nm', jsonEncode(sync.toJson()));
      setState(() => items = r.notifications);
    }, onError: (e) => debugPrint('$e'));
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) sub?.resume(); else sub?.pause();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    sub?.cancel();
    client.close();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ListView(
        children: [for (final n in items) ListTile(title: Text(n.title), subtitle: Text(n.bodyText))],
      );
}
```

A paused subscription closes the socket and makes no requests. Resuming reconnects and catches up from the cursor. `live()` emits as soon as something changes; `watch()` polls `/feed` every `pollAfter` seconds instead. Use `bodyText` for plain text; for rich text, render `body` with an HTML widget that sanitizes its input.

## Publish (from a server or a Dart CLI)

```dart
final admin = NotificationClient(url, apiKey: Platform.environment['API_KEY']);
await admin.notify(channel: 'my-shop', title: 'New order', body: 'Order #1042', format: 'text',
    type: NotificationType.success, idempotencyKey: 'order-1042');
await admin.broadcast(channels: ['shop-a', 'shop-b'], title: 'Maintenance', body: 'Tonight');
await admin.updateNotification('my-shop', id, title: 'Order shipped', removeUrl: true);
```

Errors throw `NotificationApiException`, which has `code`, `status`, `details` and `retryAfter`. Run `dart run example/main.dart <url> <channel>` to see live output in a terminal.

## Private channels and keys

Public channels need no key. For private channels pass a key with only the `read` scope; it is sent with every request and, for `live()`, as `?token=` (Flutter web cannot set WebSocket headers):

```dart
final reader = NotificationClient(url, apiKey: 'nmk_…'); // read-only key
reader.sync(['team-alerts']).live().listen(show, onError: (Object e) {
  if (e is NotificationApiException && e.code == 'UNAUTHORIZED') askForNewKey(); // the stream closes
});

// With the master key (server side):
final created = await admin.createKey(name: 'Billing bot', scopes: [KeyScope.publish], channels: ['billing-*']);
// created.token is shown only once
await admin.createChannel('team-alerts', visibility: ChannelVisibility.private);
await admin.setChannelVisibility('team-alerts', ChannelVisibility.public);
await admin.revokeKey(created.key.id);
```

Outside the key's scopes or channels you get `NotificationApiException` with code `FORBIDDEN` (403).
