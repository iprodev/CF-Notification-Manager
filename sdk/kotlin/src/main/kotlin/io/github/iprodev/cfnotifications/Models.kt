package io.github.iprodev.cfnotifications

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

/** Notification severity. */
@Serializable
public enum class NotificationType {
    @SerialName("info") INFO,
    @SerialName("success") SUCCESS,
    @SerialName("warning") WARNING,
    @SerialName("error") ERROR;

    /** Value used by the API. */
    public val apiName: String get() = name.lowercase()
}

/** Who can read a channel: anyone who knows the name, or only keys with read access. */
@Serializable
public enum class Visibility {
    @SerialName("public") PUBLIC,
    @SerialName("private") PRIVATE;

    /** Value used by the API. */
    public val apiName: String get() = name.lowercase()
}

/** A permission of an API key. */
@Serializable
public enum class Scope {
    /** Read private channels. */
    @SerialName("read") READ,

    /** Send, edit and delete notifications. */
    @SerialName("publish") PUBLISH,

    /** List, create, clear and delete channels; change visibility. */
    @SerialName("manage") MANAGE;

    /** Value used by the API. */
    public val apiName: String get() = name.lowercase()
}

/** A scoped API key. The token itself is only returned by `createKey`. */
@Serializable
public data class ApiKey(
    val id: String,
    val name: String,
    /** Last 4 characters of the token. */
    val hint: String = "",
    val scopes: List<Scope> = emptyList(),
    /** Channel names, prefixes ending in `*`, or `*`. */
    val channels: List<String> = emptyList(),
    val createdAt: Long,
    val expiresAt: Long? = null,
    val lastUsedAt: Long? = null,
    val revokedAt: Long? = null,
)

/** Result of `createKey`: store [token] safely, it is not shown again. */
@Serializable
public data class CreatedKey(val key: ApiKey, val token: String)

/** The credentials in use, from `session()`. */
@Serializable
public data class SessionInfo(
    /** `api_key`, `session` or `key`. */
    val via: String,
    val admin: Boolean = false,
    val keyId: String? = null,
    val name: String? = null,
    val scopes: List<Scope> = emptyList(),
    val channels: List<String> = emptyList(),
    val expiresAt: Long? = null,
)

/** A notification as returned by the API. Times are Unix milliseconds. */
@Serializable
public data class Notification(
    val id: String,
    val channel: String,
    val title: String,
    /** Sanitized HTML. Use [bodyText] where HTML cannot be rendered. */
    val body: String,
    /** Plain-text version of [body]. */
    val bodyText: String = "",
    val type: NotificationType = NotificationType.INFO,
    val url: String? = null,
    val data: JsonObject? = null,
    val createdAt: Long,
    val updatedAt: Long = createdAt,
    val expiresAt: Long,
) {
    public val isExpired: Boolean get() = expiresAt <= System.currentTimeMillis()
}

/** Input for [NotificationClient.notify]. */
@Serializable
public data class NotifyInput(
    val channel: String,
    /** Required unless [template] is set. */
    val title: String? = null,
    /** Required unless [template] is set. */
    val body: String? = null,
    /** "html" (default) or "text". */
    val format: String? = null,
    val type: NotificationType? = null,
    val url: String? = null,
    val data: JsonObject? = null,
    /** Lifetime in seconds, at least 60. */
    val ttl: Int? = null,
    /** Name of a stored template to fill in with [vars]. */
    val template: String? = null,
    val vars: Map<String, String>? = null,
)

/** Input for [NotificationClient.broadcast]: set [channels] or [all]. */
@Serializable
public data class BroadcastInput(
    val title: String? = null,
    val body: String? = null,
    val channels: List<String>? = null,
    val all: Boolean? = null,
    val format: String? = null,
    val type: NotificationType? = null,
    val url: String? = null,
    val data: JsonObject? = null,
    val ttl: Int? = null,
    val template: String? = null,
    val vars: Map<String, String>? = null,
)

/** When a scheduled notification repeats. */
@Serializable
public data class Repeat(
    /** "hour", "day", "week" or "month". */
    val every: String,
    val interval: Int = 1,
    /** IANA time zone, for example "Europe/Stockholm". */
    val timezone: String = "UTC",
    /** Total number of sends, the first one included. */
    val count: Int? = null,
    /** Unix milliseconds. */
    val until: Long? = null,
)

/** Input for [NotificationClient.schedule]: set exactly one of [channel], [channels] or [all]. */
@Serializable
public data class ScheduleInput(
    /** Unix milliseconds. */
    val sendAt: Long,
    val channel: String? = null,
    val channels: List<String>? = null,
    val all: Boolean? = null,
    val title: String? = null,
    val body: String? = null,
    val format: String? = null,
    val type: NotificationType? = null,
    val url: String? = null,
    val data: JsonObject? = null,
    val ttl: Int? = null,
    val template: String? = null,
    val vars: Map<String, String>? = null,
    val repeat: Repeat? = null,
)

/** A pending scheduled notification. */
@Serializable
public data class Scheduled(
    val id: String,
    /** Null when it goes to every channel. */
    val channels: List<String>? = null,
    val title: String,
    val body: String = "",
    val bodyText: String = "",
    val type: NotificationType = NotificationType.INFO,
    val url: String? = null,
    val ttl: Int = 0,
    val sendAt: Long,
    val repeat: Repeat? = null,
    val sentCount: Int = 0,
    val lastSentAt: Long? = null,
    val createdAt: Long = 0,
    val createdBy: String = "",
)

/** A template variable and whether every use of it has a fallback. */
@Serializable
public data class TemplateVariable(val name: String, val required: Boolean)

/** A stored template. */
@Serializable
public data class Template(
    val name: String,
    val description: String? = null,
    val title: String,
    val body: String,
    val format: String = "html",
    val type: NotificationType = NotificationType.INFO,
    val url: String? = null,
    val data: JsonObject? = null,
    val ttl: Int? = null,
    val variables: List<TemplateVariable> = emptyList(),
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
)

/** Input for [NotificationClient.putTemplate]. Use {{name}} or {{name|fallback}} in title, body and url. */
@Serializable
public data class TemplateInput(
    val title: String,
    val body: String,
    val description: String? = null,
    val format: String? = null,
    val type: NotificationType? = null,
    val url: String? = null,
    val data: JsonObject? = null,
    val ttl: Int? = null,
)

/** Platform of a native app registered for FCM. */
@Serializable
public enum class DevicePlatform {
    @SerialName("android") ANDROID,
    @SerialName("ios") IOS,
    @SerialName("web") WEB,
}

/** Result of [NotificationClient.registerDevice]. */
public data class DeviceRegistration(val id: String, val channels: List<String>, val missing: List<String>)

/** Fields to change in [NotificationClient.updateNotification]; null means unchanged. */
public data class NotificationPatch(
    val title: String? = null,
    val body: String? = null,
    val format: String? = null,
    val type: NotificationType? = null,
    val url: String? = null,
    val data: JsonObject? = null,
    /** Sends `"url": null`. */
    val removeUrl: Boolean = false,
    /** Sends `"data": null`. */
    val removeData: Boolean = false,
)

@Serializable
public data class Removal(val channel: String, val id: String, val reason: String)

@Serializable
public data class Clear(val channel: String, val reason: String)

/** Response of `/feed`. */
public data class FeedResult(
    val items: List<Notification>,
    val deleted: List<Removal>,
    val cleared: List<Clear>,
    val cursor: String,
    val hasMore: Boolean,
    val reset: Boolean,
    val missing: List<String>,
    /** Seconds to wait before the next call. */
    val pollAfter: Int,
)

/** One page of `GET /notifications/:channel`. */
public data class NotificationPage(
    val notifications: List<Notification>,
    val hasMore: Boolean,
    val cursor: String?,
)

@Serializable
public data class ChannelStats(val total: Int = 0, val byType: Map<NotificationType, Int> = emptyMap())

@Serializable
public data class Channel(
    val name: String,
    val visibility: Visibility = Visibility.PUBLIC,
    val createdAt: Long,
    val totalSent: Int = 0,
    val lastActivityAt: Long? = null,
    val stats: ChannelStats = ChannelStats(),
)

@Serializable
public data class BroadcastResult(
    val sent: Int,
    val channels: List<String>,
    val notifications: List<SentNotification> = emptyList(),
) {
    @Serializable
    public data class SentNotification(val channel: String, val id: String)
}

/** JSON-serializable state of a [FeedSync], for persistence. */
@Serializable
public data class FeedSyncState(
    val version: Int = 1,
    val channels: List<String>,
    val cursor: String? = null,
    val items: List<Notification> = emptyList(),
)

/** What changed in one [FeedSync.sync]. */
public data class SyncResult(
    /** Active notifications, newest first. */
    val notifications: List<Notification>,
    val added: List<Notification>,
    val updated: List<Notification>,
    /** Removed notification ids. */
    val removed: List<String>,
    val pollAfter: Int,
    val missing: List<String>,
) {
    public val changed: Boolean get() = added.isNotEmpty() || updated.isNotEmpty() || removed.isNotEmpty()
}

/** Thrown for API errors and for `TIMEOUT`, `NETWORK_ERROR` and `PARSE_ERROR`. */
public class NotificationApiException(
    public val code: String,
    message: String,
    public val status: Int = 0,
    public val details: List<Pair<String, String>> = emptyList(),
    /** Seconds to wait before retrying, when the server sent `Retry-After`. */
    public val retryAfter: Int? = null,
    cause: Throwable? = null,
) : Exception("[$code] $message", cause)

/** Counters of one transport in a [DeliveryReport]. */
@Serializable
public data class DeliveryCounts(
    /** Accepted by the push service, Telegram or the webhook endpoint. */
    val sent: Int = 0,
    /** Rejected, or still failing after the last retry. */
    val failed: Int = 0,
    /** The device or subscription no longer existed and was removed. */
    val removed: Int = 0,
    /** Waiting for another attempt. */
    val retrying: Int = 0,
    /** Opens reported. */
    val opened: Int = 0,
)

/** How a notification was delivered, per transport. */
@Serializable
public data class DeliveryReport(
    val notificationId: String,
    val channel: String,
    /** "sending" while messages are queued or waiting for a retry, then "done". */
    val status: String,
    val totals: DeliveryCounts = DeliveryCounts(),
    val transports: Transports = Transports(),
) {
    @Serializable
    public data class Transports(
        val webPush: DeliveryCounts = DeliveryCounts(),
        val fcm: DeliveryCounts = DeliveryCounts(),
        val telegram: DeliveryCounts = DeliveryCounts(),
        val webhooks: DeliveryCounts = DeliveryCounts(),
        /** Opens reported from lists in your UI. */
        val inbox: DeliveryCounts = DeliveryCounts(),
    )

    public val done: Boolean get() = status == "done"
}

/** Where an open happened, for [NotificationClient.reportOpened]. */
@Serializable
public enum class OpenSource {
    @SerialName("inbox") INBOX,
    @SerialName("fcm") FCM,
    @SerialName("webpush") WEBPUSH,
}

@Serializable
public enum class WebhookKind {
    @SerialName("discord") DISCORD,
    @SerialName("slack") SLACK,
    /** Your own server; requests are signed with [Webhook.secret] (see [verifyWebhook]). */
    @SerialName("json") JSON,
}

/** Posts new notifications to Discord, Slack or your own server. */
@Serializable
public data class Webhook(
    val id: String,
    val name: String,
    val kind: WebhookKind,
    val url: String,
    val channels: List<String>,
    /** Null: every type. */
    val types: List<NotificationType>? = null,
    /** Signing secret (json webhooks only). */
    val secret: String? = null,
    val enabled: Boolean,
    val failures: Int = 0,
    val lastSuccessAt: Long? = null,
    val lastError: String? = null,
    val lastErrorAt: Long? = null,
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
)

/** Input for [NotificationClient.createWebhook]. */
@Serializable
public data class WebhookInput(
    val name: String,
    val kind: WebhookKind,
    val url: String,
    /** Channel names, prefixes ending in "*", or "*" (default every channel). */
    val channels: List<String>? = null,
    /** Null: every type. */
    val types: List<NotificationType>? = null,
    val enabled: Boolean? = null,
)

@Serializable
public data class WebhookTestResult(
    val delivered: Boolean,
    val httpStatus: Int = 0,
    val detail: String? = null,
    val webhook: Webhook,
)
