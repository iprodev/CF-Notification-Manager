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
class ChannelInfo {
  const ChannelInfo({
    required this.name,
    required this.createdAt,
    required this.totalSent,
    required this.total,
    required this.byType,
    this.lastActivityAt,
  });

  final String name;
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
