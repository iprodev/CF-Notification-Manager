import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:web_socket_channel/web_socket_channel.dart';

import 'client.dart';
import 'errors.dart';
import 'models.dart';

/// Keeps a local, consistent copy of channels using `/feed`.
///
/// Save [toJson] (for example with shared_preferences) and pass it back as
/// `state` to resume without downloading everything again.
///
/// In Flutter, listen to [watch] and pause the subscription while the app is
/// in the background:
///
/// ```dart
/// final sub = sync.watch().listen((r) => setState(() => items = r.notifications));
/// // didChangeAppLifecycleState: paused → sub.pause(); resumed → sub.resume();
/// ```
class FeedSync {
  FeedSync(this.client, List<String> channels, {Map<String, dynamic>? state, this.limit = 50})
      : channels = (channels.toSet().toList()..sort()) {
    if (this.channels.isEmpty) throw ArgumentError.value(channels, 'channels', 'must not be empty');
    final saved = state?['channels'];
    if (saved is List && _sameChannels(saved.cast<String>(), this.channels)) {
      _cursor = state!['cursor'] as String?;
      for (final n in (state['items'] as List? ?? const [])) {
        final item = CfNotification.fromJson((n as Map).cast<String, dynamic>());
        _items[item.id] = item;
      }
    }
  }

  final NotificationClient client;
  final List<String> channels;
  final int limit;

  final Map<String, CfNotification> _items = {};
  String? _cursor;
  int _pollAfter = 60;
  List<String> _missing = const [];

  String? get cursor => _cursor;
  int get pollAfter => _pollAfter;
  List<String> get missing => _missing;

  /// Active notifications, newest first.
  List<CfNotification> get notifications {
    final now = DateTime.now().millisecondsSinceEpoch;
    return _items.values.where((n) => n.expiresAt > now).toList()..sort((a, b) => b.createdAt.compareTo(a.createdAt));
  }

  /// JSON-serializable state.
  Map<String, dynamic> toJson() => {
        'version': 1,
        'channels': channels,
        'cursor': _cursor,
        'items': _items.values.map((n) => n.toJson()).toList(),
      };

  /// Fetches all pending changes (following `hasMore`) and applies them.
  Future<SyncResult> sync() async {
    final before = Map<String, CfNotification>.of(_items);
    FeedResult page;
    var rounds = 0;
    do {
      page = await client.feed(channels, since: _cursor, limit: limit);
      _apply(page);
      rounds++;
    } while (page.hasMore && rounds < 50);

    _pollAfter = page.pollAfter;
    _missing = page.missing;
    return _diff(before);
  }

  /// Drops expired items and describes what changed since [before].
  SyncResult _diff(Map<String, CfNotification> before) {
    final now = DateTime.now().millisecondsSinceEpoch;
    _items.removeWhere((_, n) => n.expiresAt <= now);
    final added = <CfNotification>[];
    final updated = <CfNotification>[];
    _items.forEach((id, n) {
      final old = before[id];
      if (old == null) {
        added.add(n);
      } else if (old.updatedAt != n.updatedAt) {
        updated.add(n);
      }
    });
    final removed = before.keys.where((id) => !_items.containsKey(id)).toList();
    return SyncResult(
      notifications: notifications,
      added: added,
      updated: updated,
      removed: removed,
      pollAfter: _pollAfter,
      missing: _missing,
    );
  }

  void _apply(FeedResult page) {
    if (page.reset || _cursor == null) _items.clear();
    for (final c in page.cleared) {
      _items.removeWhere((_, n) => n.channel == c['channel']);
    }
    for (final d in page.deleted) {
      _items.remove(d['id']);
    }
    for (final n in page.items) {
      _items[n.id] = n;
    }
    _cursor = page.cursor;
  }

  /// Syncs now and then every `pollAfter` seconds, emitting a [SyncResult] after
  /// the first sync and whenever something changed. Errors are emitted as stream
  /// errors and followed by a backoff (honouring `Retry-After`). Pausing the
  /// subscription stops polling; cancelling it ends the loop.
  Stream<SyncResult> watch({Duration? minInterval}) {
    late StreamController<SyncResult> controller;
    Timer? timer;
    var running = false;
    var cancelled = false;
    var first = true;
    var failures = 0;
    late final Future<void> Function() tick;

    void schedule(Duration wait) {
      timer?.cancel();
      if (cancelled || controller.isPaused) return;
      if (minInterval != null && wait < minInterval) wait = minInterval;
      timer = Timer(wait, tick);
    }

    tick = () async {
      if (running || cancelled || controller.isPaused) return;
      running = true;
      Duration wait;
      try {
        final result = await sync();
        failures = 0;
        if (!cancelled && (first || result.changed)) controller.add(result);
        first = false;
        wait = Duration(seconds: result.pollAfter);
      } catch (e, st) {
        failures++;
        if (!cancelled) controller.addError(e, st);
        final retry = e is NotificationApiException ? e.retryAfter : null;
        wait = Duration(seconds: retry ?? math.min(60 * math.pow(2, failures - 1).toInt(), 900));
      } finally {
        running = false;
      }
      schedule(wait);
    };

    controller = StreamController<SyncResult>(
      onListen: tick,
      onPause: () => timer?.cancel(),
      onResume: tick,
      onCancel: () {
        cancelled = true;
        timer?.cancel();
      },
    );
    return controller.stream;
  }

  /// Real-time version of [watch]: one WebSocket to `/ws` receives every change as
  /// it happens (one request per connection instead of one per poll).
  ///
  /// Emits after the first sync and whenever something changed. Reconnects with
  /// exponential backoff and resumes from the last cursor; sends a `ping`
  /// heartbeat. Pausing the subscription closes the socket, resuming reconnects
  /// and catches up. Connection problems are emitted as stream errors.
  Stream<SyncResult> live({Duration heartbeat = const Duration(minutes: 4)}) {
    late StreamController<SyncResult> controller;
    WebSocketChannel? channel;
    StreamSubscription<dynamic>? socketSub;
    Timer? reconnectTimer;
    Timer? heartbeatTimer;
    Timer? pongTimer;
    var cancelled = false;
    var retry = 0;
    var first = true;
    var before = Map<String, CfNotification>.of(_items);

    void closeSocket() {
      heartbeatTimer?.cancel();
      pongTimer?.cancel();
      socketSub?.cancel();
      channel?.sink.close();
      heartbeatTimer = pongTimer = null;
      socketSub = null;
      channel = null;
    }

    late void Function() connect;

    void scheduleReconnect() {
      if (cancelled || controller.isPaused) return;
      final delay =
          Duration(milliseconds: math.min(1000 * math.pow(2, retry).toInt(), 60000) + math.Random().nextInt(1000));
      retry++;
      reconnectTimer?.cancel();
      reconnectTimer = Timer(delay, connect);
    }

    void onMessage(dynamic raw) {
      final text = raw is String ? raw : utf8.decode(raw as List<int>);
      if (text == 'pong') {
        pongTimer?.cancel();
        return;
      }
      final Object? msg;
      try {
        msg = jsonDecode(text);
      } on FormatException {
        return;
      }
      if (msg is! Map || (msg['type'] != 'sync' && msg['type'] != 'changes')) return;
      retry = 0;
      final data = (msg['data'] as Map?)?.cast<String, dynamic>() ?? const {};
      final meta = (msg['meta'] as Map?)?.cast<String, dynamic>() ?? const {};
      _apply(FeedResult(
        items: ((data['items'] as List?) ?? const [])
            .map((n) => CfNotification.fromJson((n as Map).cast<String, dynamic>()))
            .toList(),
        deleted: _maps(data['deleted']),
        cleared: _maps(data['cleared']),
        cursor: '${meta['cursor'] ?? _cursor ?? ''}',
        hasMore: meta['hasMore'] == true,
        reset: meta['reset'] == true,
        missing: ((meta['missing'] as List?) ?? const []).cast<String>(),
        pollAfter: _pollAfter,
      ));
      if (msg['type'] == 'sync') {
        _missing = ((meta['missing'] as List?) ?? const []).cast<String>();
        if (meta['hasMore'] == true) return; // more catch-up pages follow
      }
      final result = _diff(before);
      before = Map.of(_items);
      if (!cancelled && (first || result.changed)) controller.add(result);
      first = false;
    }

    connect = () {
      reconnectTimer = null;
      if (cancelled || controller.isPaused || channel != null) return;
      final base = Uri.parse(client.baseUrl);
      final uri = base.replace(
        scheme: base.scheme == 'https' ? 'wss' : 'ws',
        path: '${base.path}/ws',
        queryParameters: {
          'channels': channels.join(','),
          if (_cursor != null && _cursor!.isNotEmpty) 'since': _cursor!
        },
      );
      final ch = WebSocketChannel.connect(uri);
      channel = ch;
      ch.ready.then((_) {
        if (channel != ch) return;
        heartbeatTimer = Timer.periodic(heartbeat, (_) {
          ch.sink.add('ping');
          pongTimer = Timer(const Duration(seconds: 15), () => ch.sink.close());
        });
      }, onError: (Object e) {});
      socketSub = ch.stream.listen(
        onMessage,
        onError: (Object e, StackTrace st) {
          if (!cancelled) controller.addError(NotificationApiException('NETWORK_ERROR', '$e'), st);
        },
        onDone: () {
          if (channel != ch) return;
          closeSocket();
          scheduleReconnect();
        },
        cancelOnError: false,
      );
    };

    controller = StreamController<SyncResult>(
      onListen: () => connect(),
      onPause: () {
        reconnectTimer?.cancel();
        closeSocket();
      },
      onResume: () => connect(),
      onCancel: () {
        cancelled = true;
        reconnectTimer?.cancel();
        closeSocket();
      },
    );
    return controller.stream;
  }

  static List<Map<String, String>> _maps(Object? list) =>
      ((list as List?) ?? const []).map((m) => (m as Map).map((k, v) => MapEntry('$k', '$v'))).toList();

  static bool _sameChannels(List<String> a, List<String> b) {
    if (a.length != b.length) return false;
    final sorted = [...a]..sort();
    for (var i = 0; i < sorted.length; i++) {
      if (sorted[i] != b[i]) return false;
    }
    return true;
  }
}
