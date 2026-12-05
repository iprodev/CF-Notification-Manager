import 'dart:async';
import 'dart:math' as math;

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

    final now = DateTime.now().millisecondsSinceEpoch;
    _items.removeWhere((_, n) => n.expiresAt <= now);
    _pollAfter = page.pollAfter;
    _missing = page.missing;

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

  static bool _sameChannels(List<String> a, List<String> b) {
    if (a.length != b.length) return false;
    final sorted = [...a]..sort();
    for (var i = 0; i < sorted.length; i++) {
      if (sorted[i] != b[i]) return false;
    }
    return true;
  }
}
