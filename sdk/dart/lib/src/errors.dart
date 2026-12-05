/// Thrown for API errors and for `TIMEOUT`, `NETWORK_ERROR` and `PARSE_ERROR`.
class NotificationApiException implements Exception {
  NotificationApiException(this.code, this.message, {this.status = 0, this.details = const [], this.retryAfter});

  /// API error code such as `INVALID_BODY`, or `TIMEOUT` / `NETWORK_ERROR` / `PARSE_ERROR`.
  final String code;
  final String message;

  /// HTTP status, 0 when no response was received.
  final int status;

  /// Validation problems: `{path, message}`.
  final List<Map<String, String>> details;

  /// Seconds to wait before retrying, when the server sent `Retry-After`.
  final int? retryAfter;

  @override
  String toString() => 'NotificationApiException[$code]: $message';
}
