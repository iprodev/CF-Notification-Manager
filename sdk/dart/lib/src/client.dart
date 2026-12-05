import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import 'errors.dart';
import 'feed_sync.dart';
import 'models.dart';

const String sdkVersion = '2.1.0';

/// Client for one deployment of the Notification Manager API.
///
/// Public channels can be read without a key. Private channels need an [apiKey]
/// with the `read` scope; writing needs `publish` or `manage` (or the master key).
/// Ship only read-only keys inside apps and publish from your server.
class NotificationClient {
  NotificationClient(
    String baseUrl, {
    this.apiKey,
    this.timeout = const Duration(seconds: 15),
    http.Client? httpClient,
  })  : baseUrl = baseUrl.replaceAll(RegExp(r'/+$'), ''),
        _http = httpClient ?? http.Client(),
        _ownsClient = httpClient == null;

  final String baseUrl;

  /// The master API key or a scoped key (`nmk_…`). Sent with every request:
  /// reads need it only for private channels, writes always.
  final String? apiKey;
  final Duration timeout;
  final http.Client _http;
  final bool _ownsClient;

  /// Releases the HTTP client (only if it was created by this object).
  void close() {
    if (_ownsClient) _http.close();
  }

  // ─── Reading (public channels need no key) ─────────────────────────────────

  /// Snapshot (no [since]) or the changes after [since], for up to 50 channels.
  Future<FeedResult> feed(List<String> channels, {String? since, int? limit}) async {
    if (channels.isEmpty) throw ArgumentError.value(channels, 'channels', 'must not be empty');
    final query = <String, String>{
      'channels': channels.join(','),
      if (since != null && since.isNotEmpty) 'since': since,
      if (limit != null) 'limit': '$limit',
    };
    final res = await _request('GET', '/feed', query: query);
    final data = (res['data'] as Map).cast<String, dynamic>();
    final meta = (res['meta'] as Map).cast<String, dynamic>();
    return FeedResult(
      items: _notifications(data['items']),
      deleted: _stringMaps(data['deleted']),
      cleared: _stringMaps(data['cleared']),
      cursor: '${meta['cursor'] ?? ''}',
      hasMore: meta['hasMore'] == true,
      reset: meta['reset'] == true,
      missing: ((meta['missing'] as List?) ?? const []).cast<String>(),
      pollAfter: (meta['pollAfter'] as num?)?.toInt() ?? 60,
    );
  }

  /// A [FeedSync] that keeps a local copy of [channels] up to date.
  FeedSync sync(List<String> channels, {Map<String, dynamic>? state, int limit = 50}) =>
      FeedSync(this, channels, state: state, limit: limit);

  /// One page of a channel.
  Future<NotificationPage> getNotifications(
    String channel, {
    NotificationType? type,
    int limit = 20,
    String order = 'desc',
    String? cursor,
  }) async {
    final res = await _request('GET', '/notifications/${Uri.encodeComponent(channel)}', query: {
      'limit': '$limit',
      'order': order,
      if (type != null) 'type': type.name,
      if (cursor != null) 'cursor': cursor,
    });
    final meta = (res['meta'] as Map?)?.cast<String, dynamic>() ?? const {};
    return NotificationPage(
      _notifications(res['data']),
      hasMore: meta['hasMore'] == true,
      cursor: meta['cursor'] as String?,
    );
  }

  Future<CfNotification> getNotification(String channel, String id) async {
    final res = await _request('GET', '/notifications/${Uri.encodeComponent(channel)}/${Uri.encodeComponent(id)}');
    return CfNotification.fromJson((res['data'] as Map).cast<String, dynamic>());
  }

  /// Every notification of a channel, page by page.
  Stream<CfNotification> iterateNotifications(String channel, {NotificationType? type, String order = 'desc'}) async* {
    String? cursor;
    do {
      final page = await getNotifications(channel, type: type, limit: 100, order: order, cursor: cursor);
      yield* Stream.fromIterable(page.notifications);
      cursor = page.hasMore ? page.cursor : null;
    } while (cursor != null);
  }

  /// `{status, version}` of the service.
  Future<Map<String, dynamic>> health() async =>
      ((await _request('GET', '/health'))['data'] as Map).cast<String, dynamic>();

  // ─── Writing (API key required) ────────────────────────────────────────────

  /// Sends a notification to one channel. With [idempotencyKey], retries within
  /// 24 hours return the original notification instead of sending again.
  Future<CfNotification> notify({
    required String channel,
    required String title,
    required String body,
    String? format,
    NotificationType? type,
    String? url,
    Map<String, dynamic>? data,
    int? ttl,
    String? idempotencyKey,
  }) async {
    final res = await _request(
      'POST',
      '/notify',
      body: {'channel': channel, ..._content(title, body, format, type, url, data, ttl)},
      auth: true,
      idempotencyKey: idempotencyKey,
    );
    return CfNotification.fromJson((res['data'] as Map).cast<String, dynamic>());
  }

  /// Sends the same notification to [channels], or to every channel with [all].
  Future<BroadcastResult> broadcast({
    List<String>? channels,
    bool all = false,
    required String title,
    required String body,
    String? format,
    NotificationType? type,
    String? url,
    Map<String, dynamic>? data,
    int? ttl,
    String? idempotencyKey,
  }) async {
    if ((channels != null && channels.isNotEmpty) == all) {
      throw ArgumentError('Pass either channels or all: true');
    }
    final res = await _request(
      'POST',
      '/broadcast',
      body: {
        if (all) 'all': true else 'channels': channels,
        ..._content(title, body, format, type, url, data, ttl),
      },
      auth: true,
      idempotencyKey: idempotencyKey,
    );
    final d = (res['data'] as Map).cast<String, dynamic>();
    return BroadcastResult(
      (d['sent'] as num).toInt(),
      ((d['channels'] as List?) ?? const []).cast<String>(),
      {
        for (final n in (d['notifications'] as List? ?? const []).cast<Map>())
          n['channel'] as String: n['id'] as String,
      },
    );
  }

  /// Edits a notification. [removeUrl] / [removeData] clear those fields.
  Future<CfNotification> updateNotification(
    String channel,
    String id, {
    String? title,
    String? body,
    String? format,
    NotificationType? type,
    String? url,
    Map<String, dynamic>? data,
    bool removeUrl = false,
    bool removeData = false,
  }) async {
    final patch = <String, dynamic>{
      if (title != null) 'title': title,
      if (body != null) 'body': body,
      if (format != null) 'format': format,
      if (type != null) 'type': type.name,
      if (removeUrl) 'url': null else if (url != null) 'url': url,
      if (removeData) 'data': null else if (data != null) 'data': data,
    };
    final res = await _request(
      'PATCH',
      '/notifications/${Uri.encodeComponent(channel)}/${Uri.encodeComponent(id)}',
      body: patch,
      auth: true,
    );
    return CfNotification.fromJson((res['data'] as Map).cast<String, dynamic>());
  }

  Future<void> deleteNotification(String channel, String id) async {
    await _request('DELETE', '/notifications/${Uri.encodeComponent(channel)}/${Uri.encodeComponent(id)}', auth: true);
  }

  /// Deletes every notification in a channel; returns how many.
  Future<int> clearChannel(String channel) async {
    final res = await _request('DELETE', '/notifications/${Uri.encodeComponent(channel)}', auth: true);
    return ((res['data'] as Map)['deleted'] as num).toInt();
  }

  Future<List<ChannelInfo>> listChannels() async {
    final res = await _request('GET', '/channels', auth: true);
    return (res['data'] as List).map((c) => ChannelInfo.fromJson((c as Map).cast<String, dynamic>())).toList();
  }

  /// Idempotent: an existing channel is returned unchanged. Without [visibility]
  /// the server default is used.
  Future<ChannelInfo> createChannel(String name, {ChannelVisibility? visibility}) async {
    final res = await _request('POST', '/channels',
        body: {'name': name, if (visibility != null) 'visibility': visibility.name}, auth: true);
    return ChannelInfo.fromJson((res['data'] as Map).cast<String, dynamic>());
  }

  /// Makes a channel public or private. Readers that lose access drop its notifications.
  Future<ChannelInfo> setChannelVisibility(String name, ChannelVisibility visibility) async {
    final res = await _request('PATCH', '/channels/${Uri.encodeComponent(name)}',
        body: {'visibility': visibility.name}, auth: true);
    return ChannelInfo.fromJson((res['data'] as Map).cast<String, dynamic>());
  }

  /// Deletes a channel; returns how many notifications were removed.
  Future<int> deleteChannel(String name) async {
    final res = await _request('DELETE', '/channels/${Uri.encodeComponent(name)}', auth: true);
    return ((res['data'] as Map)['notificationsRemoved'] as num).toInt();
  }

  /// `{channel, total, byType}`.
  Future<Map<String, dynamic>> channelStats(String name) async =>
      ((await _request('GET', '/channels/${Uri.encodeComponent(name)}/stats', auth: true))['data'] as Map)
          .cast<String, dynamic>();

  /// Describes the key in use: `{via, admin, scopes?, channels?, expiresAt}`.
  Future<Map<String, dynamic>> session() async =>
      ((await _request('GET', '/auth/session', auth: true))['data'] as Map).cast<String, dynamic>();

  // ─── API keys (master API key only) ────────────────────────────────────────

  /// Creates a scoped key. [channels] holds exact names, prefixes ending in `*`
  /// (e.g. `user-*`), or `*` for every channel.
  Future<CreatedKey> createKey({
    required String name,
    required List<KeyScope> scopes,
    required List<String> channels,
    int? expiresInDays,
  }) async {
    final res = await _request('POST', '/keys',
        body: {
          'name': name,
          'scopes': scopes.map((s) => s.name).toList(),
          'channels': channels,
          if (expiresInDays != null) 'expiresInDays': expiresInDays,
        },
        auth: true);
    final data = (res['data'] as Map).cast<String, dynamic>();
    return CreatedKey(ApiKeyInfo.fromJson((data['key'] as Map).cast<String, dynamic>()), data['token'] as String);
  }

  Future<List<ApiKeyInfo>> listKeys() async {
    final res = await _request('GET', '/keys', auth: true);
    return (res['data'] as List).map((k) => ApiKeyInfo.fromJson((k as Map).cast<String, dynamic>())).toList();
  }

  /// Revokes a key at once.
  Future<ApiKeyInfo> revokeKey(String id) async {
    final res = await _request('DELETE', '/keys/${Uri.encodeComponent(id)}', auth: true);
    return ApiKeyInfo.fromJson((res['data'] as Map).cast<String, dynamic>());
  }

  // ─── Transport ─────────────────────────────────────────────────────────────

  Future<Map<String, dynamic>> _request(
    String method,
    String path, {
    Map<String, String>? query,
    Map<String, dynamic>? body,
    bool auth = false,
    String? idempotencyKey,
  }) async {
    final uri = Uri.parse('$baseUrl$path').replace(queryParameters: (query == null || query.isEmpty) ? null : query);
    final request = http.Request(method, uri)..headers['Accept'] = 'application/json';
    final key = apiKey;
    if (auth && (key == null || key.isEmpty)) {
      throw NotificationApiException('UNAUTHORIZED', 'This method needs apiKey');
    }
    if (key != null && key.isNotEmpty) request.headers['Authorization'] = 'Bearer $key';
    if (body != null) {
      request.headers['Content-Type'] = 'application/json';
      request.body = jsonEncode(body);
    }
    if (idempotencyKey != null && idempotencyKey.isNotEmpty) {
      request.headers['Idempotency-Key'] = idempotencyKey;
    }

    final http.Response response;
    try {
      response = await http.Response.fromStream(await _http.send(request).timeout(timeout)).timeout(timeout);
    } on TimeoutException {
      throw NotificationApiException('TIMEOUT', 'Request timed out after ${timeout.inMilliseconds} ms');
    } on http.ClientException catch (e) {
      throw NotificationApiException('NETWORK_ERROR', e.message);
    } catch (e) {
      if (e is NotificationApiException) rethrow;
      throw NotificationApiException('NETWORK_ERROR', '$e');
    }

    final retryAfter = int.tryParse(response.headers['retry-after'] ?? '');
    Object? json;
    try {
      json = jsonDecode(utf8.decode(response.bodyBytes));
    } on FormatException {
      throw NotificationApiException('PARSE_ERROR', 'Invalid JSON (HTTP ${response.statusCode})',
          status: response.statusCode, retryAfter: retryAfter);
    }
    if (json is! Map || json['success'] != true) {
      final err = json is Map && json['error'] is Map ? (json['error'] as Map).cast<String, dynamic>() : const {};
      throw NotificationApiException(
        (err['code'] as String?) ?? 'UNKNOWN',
        (err['message'] as String?) ?? 'HTTP ${response.statusCode}',
        status: response.statusCode,
        details: _stringMaps(err['details']),
        retryAfter: retryAfter,
      );
    }
    return json.cast<String, dynamic>();
  }

  static Map<String, dynamic> _content(
    String title,
    String body,
    String? format,
    NotificationType? type,
    String? url,
    Map<String, dynamic>? data,
    int? ttl,
  ) =>
      {
        'title': title,
        'body': body,
        if (format != null) 'format': format,
        if (type != null) 'type': type.name,
        if (url != null) 'url': url,
        if (data != null) 'data': data,
        if (ttl != null) 'ttl': ttl,
      };

  static List<CfNotification> _notifications(Object? list) =>
      ((list as List?) ?? const []).map((n) => CfNotification.fromJson((n as Map).cast<String, dynamic>())).toList();

  static List<Map<String, String>> _stringMaps(Object? list) =>
      ((list as List?) ?? const []).map((m) => (m as Map).map((k, v) => MapEntry('$k', '$v'))).toList();
}
