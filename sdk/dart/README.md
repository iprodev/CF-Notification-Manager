# Dart / Flutter SDK

Works in Flutter (Android, iOS, web, desktop) and plain Dart. Its only dependency is `package:http`.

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
    sub = sync.watch().listen((r) {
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

A paused subscription makes no requests. While the app is open, the stream syncs every `pollAfter` seconds and emits only when something changed. Use `bodyText` for plain text; for rich text, render `body` with an HTML widget that sanitizes its input.

## Publish (from a server or a Dart CLI)

```dart
final admin = NotificationClient(url, apiKey: Platform.environment['API_KEY']);
await admin.notify(channel: 'my-shop', title: 'New order', body: 'Order #1042', format: 'text',
    type: NotificationType.success, idempotencyKey: 'order-1042');
await admin.broadcast(channels: ['shop-a', 'shop-b'], title: 'Maintenance', body: 'Tonight');
await admin.updateNotification('my-shop', id, title: 'Order shipped', removeUrl: true);
```

Errors throw `NotificationApiException`, which has `code`, `status`, `details` and `retryAfter`. Run `dart run example/main.dart <url> <channel>` to see live output in a terminal.
