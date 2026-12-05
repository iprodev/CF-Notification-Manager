/// Notification severity.
enum NotificationType {
  info,
  success,
  warning,
  error;

  static NotificationType parse(String? value) =>
      NotificationType.values.firstWhere((t) => t.name == value, orElse: () => NotificationType.info);
}

/// A notification as returned by the API.
///
/// Named `CfNotification` to avoid clashing with Flutter's `Notification` class.
class CfNotification {
  const CfNotification({
    required this.id,
    required this.channel,
    required this.title,
    required this.body,
    required this.bodyText,
    required this.type,
    required this.createdAt,
    required this.updatedAt,
    required this.expiresAt,
    this.url,
    this.data = const {},
  });

  final String id;
  final String channel;
  final String title;

  /// Sanitized HTML. Use [bodyText] where HTML cannot be rendered.
  final String body;

  /// Plain-text version of [body].
  final String bodyText;
  final NotificationType type;
  final String? url;
  final Map<String, dynamic> data;

  /// Unix milliseconds.
  final int createdAt;
  final int updatedAt;
  final int expiresAt;

  DateTime get createdAtTime => DateTime.fromMillisecondsSinceEpoch(createdAt);
  DateTime get expiresAtTime => DateTime.fromMillisecondsSinceEpoch(expiresAt);
  bool get isExpired => expiresAt <= DateTime.now().millisecondsSinceEpoch;

  factory CfNotification.fromJson(Map<String, dynamic> json) => CfNotification(
        id: json['id'] as String,
        channel: json['channel'] as String,
        title: json['title'] as String,
        body: json['body'] as String,
        bodyText: (json['bodyText'] as String?) ?? '',
        type: NotificationType.parse(json['type'] as String?),
        url: json['url'] as String?,
        data: (json['data'] as Map?)?.cast<String, dynamic>() ?? const {},
        createdAt: (json['createdAt'] as num).toInt(),
        updatedAt: ((json['updatedAt'] ?? json['createdAt']) as num).toInt(),
        expiresAt: (json['expiresAt'] as num).toInt(),
      );

  Map<String, dynamic> toJson() => {
        'id': id,
        'channel': channel,
        'title': title,
        'body': body,
        'bodyText': bodyText,
        'type': type.name,
        if (url != null) 'url': url,
        if (data.isNotEmpty) 'data': data,
        'createdAt': createdAt,
        'updatedAt': updatedAt,
        'expiresAt': expiresAt,
      };

  @override
  String toString() => 'CfNotification($channel/$id: $title)';
}

/// Response of `/feed`.
class FeedResult {
  const FeedResult({
    required this.items,
    required this.deleted,
    required this.cleared,
    required this.cursor,
    required this.hasMore,
    required this.reset,
    required this.missing,
    required this.pollAfter,
  });

  final List<CfNotification> items;

  /// `{channel, id, reason}` — reason is `deleted`, `expired` or `evicted`.
  final List<Map<String, String>> deleted;

  /// `{channel, reason}` — reason is `cleared` or `channel_deleted`.
  final List<Map<String, String>> cleared;
  final String cursor;
  final bool hasMore;
  final bool reset;
  final List<String> missing;

  /// Seconds to wait before the next call.
  final int pollAfter;
}

/// One page of `GET /notifications/:channel`.
class NotificationPage {
  const NotificationPage(this.notifications, {required this.hasMore, this.cursor});
  final List<CfNotification> notifications;
  final bool hasMore;
  final String? cursor;
}

/// A channel with its counts.
/// Who can read a channel: anyone who knows the name, or only keys with read access.
enum ChannelVisibility { public, private }

/// A permission of an API key.
enum KeyScope {
  /// Read private channels.
  read,

  /// Send, edit and delete notifications.
  publish,

  /// List, create, clear and delete channels; change visibility.
  manage,
}

class ChannelInfo {
  const ChannelInfo({
    required this.name,
    this.visibility = ChannelVisibility.public,
    required this.createdAt,
    required this.totalSent,
    required this.total,
    required this.byType,
    this.lastActivityAt,
  });

  final String name;
  final ChannelVisibility visibility;
  final int createdAt;
  final int totalSent;
  final int? lastActivityAt;

  /// Active notifications.
  final int total;
  final Map<NotificationType, int> byType;

  factory ChannelInfo.fromJson(Map<String, dynamic> json) {
    final stats = (json['stats'] as Map?)?.cast<String, dynamic>() ?? const {};
    final byType = (stats['byType'] as Map?)?.cast<String, dynamic>() ?? const {};
    return ChannelInfo(
      name: json['name'] as String,
      visibility: json['visibility'] == 'private' ? ChannelVisibility.private : ChannelVisibility.public,
      createdAt: (json['createdAt'] as num).toInt(),
      totalSent: (json['totalSent'] as num?)?.toInt() ?? 0,
      lastActivityAt: (json['lastActivityAt'] as num?)?.toInt(),
      total: (stats['total'] as num?)?.toInt() ?? 0,
      byType: {for (final t in NotificationType.values) t: (byType[t.name] as num?)?.toInt() ?? 0},
    );
  }
}

/// Result of `broadcast`.
class BroadcastResult {
  const BroadcastResult(this.sent, this.channels, this.ids);
  final int sent;
  final List<String> channels;

  /// Notification id per channel.
  final Map<String, String> ids;
}

/// What changed in one [FeedSync.sync].
class SyncResult {
  const SyncResult({
    required this.notifications,
    required this.added,
    required this.updated,
    required this.removed,
    required this.pollAfter,
    required this.missing,
  });

  /// Active notifications, newest first.
  final List<CfNotification> notifications;
  final List<CfNotification> added;
  final List<CfNotification> updated;

  /// Removed notification ids.
  final List<String> removed;
  final int pollAfter;
  final List<String> missing;

  bool get changed => added.isNotEmpty || updated.isNotEmpty || removed.isNotEmpty;
}

/// A scoped API key. The token itself is only returned by `createKey`.
class ApiKeyInfo {
  const ApiKeyInfo({
    required this.id,
    required this.name,
    required this.hint,
    required this.scopes,
    required this.channels,
    required this.createdAt,
    this.expiresAt,
    this.lastUsedAt,
    this.revokedAt,
  });

  final String id;
  final String name;

  /// Last 4 characters of the token.
  final String hint;
  final List<KeyScope> scopes;

  /// Channel names, prefixes ending in `*`, or `*`.
  final List<String> channels;
  final int createdAt;
  final int? expiresAt;
  final int? lastUsedAt;
  final int? revokedAt;

  bool get isRevoked => revokedAt != null;

  factory ApiKeyInfo.fromJson(Map<String, dynamic> json) => ApiKeyInfo(
        id: json['id'] as String,
        name: json['name'] as String,
        hint: json['hint'] as String? ?? '',
        scopes: ((json['scopes'] as List?) ?? const [])
            .map((s) => KeyScope.values.firstWhere((v) => v.name == s, orElse: () => KeyScope.read))
            .toList(),
        channels: ((json['channels'] as List?) ?? const []).cast<String>(),
        createdAt: (json['createdAt'] as num).toInt(),
        expiresAt: (json['expiresAt'] as num?)?.toInt(),
        lastUsedAt: (json['lastUsedAt'] as num?)?.toInt(),
        revokedAt: (json['revokedAt'] as num?)?.toInt(),
      );
}

/// Result of `createKey`: store [token] safely, it is not shown again.
class CreatedKey {
  const CreatedKey(this.key, this.token);
  final ApiKeyInfo key;
  final String token;
}

/// Platform of a native app registered for FCM.
enum DevicePlatform { android, ios, web }

/// When a scheduled notification repeats.
class Repeat {
  const Repeat({required this.every, this.interval = 1, this.timezone = 'UTC', this.count, this.until});

  /// `hour`, `day`, `week` or `month`.
  final String every;
  final int interval;

  /// IANA time zone, for example `Europe/Stockholm`.
  final String timezone;

  /// Total number of sends, the first one included.
  final int? count;
  final DateTime? until;

  Map<String, dynamic> toJson() => {
        'every': every,
        'interval': interval,
        'timezone': timezone,
        if (count != null) 'count': count,
        if (until != null) 'until': until!.millisecondsSinceEpoch,
      };

  factory Repeat.fromJson(Map<String, dynamic> json) => Repeat(
        every: json['every'] as String,
        interval: (json['interval'] as num?)?.toInt() ?? 1,
        timezone: json['timezone'] as String? ?? 'UTC',
        count: (json['count'] as num?)?.toInt(),
        until: json['until'] == null ? null : DateTime.fromMillisecondsSinceEpoch((json['until'] as num).toInt()),
      );
}

/// A pending scheduled notification.
class ScheduledNotification {
  const ScheduledNotification({
    required this.id,
    required this.channels,
    required this.title,
    required this.bodyText,
    required this.type,
    required this.sendAt,
    required this.repeat,
    required this.sentCount,
    required this.createdBy,
  });

  final String id;

  /// Null when it goes to every channel.
  final List<String>? channels;
  final String title;
  final String bodyText;
  final NotificationType type;
  final DateTime sendAt;
  final Repeat? repeat;
  final int sentCount;
  final String createdBy;

  factory ScheduledNotification.fromJson(Map<String, dynamic> json) => ScheduledNotification(
        id: json['id'] as String,
        channels: (json['channels'] as List?)?.cast<String>(),
        title: json['title'] as String,
        bodyText: json['bodyText'] as String? ?? '',
        type: NotificationType.values.firstWhere((t) => t.name == json['type'], orElse: () => NotificationType.info),
        sendAt: DateTime.fromMillisecondsSinceEpoch((json['sendAt'] as num).toInt()),
        repeat: json['repeat'] == null ? null : Repeat.fromJson((json['repeat'] as Map).cast<String, dynamic>()),
        sentCount: (json['sentCount'] as num?)?.toInt() ?? 0,
        createdBy: json['createdBy'] as String? ?? '',
      );
}
