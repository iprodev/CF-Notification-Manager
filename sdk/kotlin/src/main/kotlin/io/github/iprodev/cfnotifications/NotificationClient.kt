package io.github.iprodev.cfnotifications

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.io.IOException
import java.io.InterruptedIOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * Client for one deployment of the Notification Manager API.
 *
 * Public channels can be read without a key. Private channels need an [apiKey]
 * with the `read` scope; writing needs `publish` or `manage` (or the master key).
 * Put only read-only keys in apps and publish from your server. The key is sent
 * with every request.
 *
 * ```kotlin
 * val client = NotificationClient("https://your-worker.workers.dev")
 * val sync = client.sync(listOf("my-shop", "server-alerts"))
 * lifecycleScope.launch {
 *     repeatOnLifecycle(Lifecycle.State.STARTED) {   // stops while in the background
 *         sync.watch().collect { result -> adapter.submitList(result.notifications) }
 *     }
 * }
 * ```
 */
public class NotificationClient(
    baseUrl: String,
    private val apiKey: String? = null,
    timeoutMillis: Long = 15_000,
    httpClient: OkHttpClient? = null,
) {
    private val base: HttpUrl = baseUrl.trimEnd('/').toHttpUrl()
    private val http: OkHttpClient = (httpClient ?: sharedClient).newBuilder()
        .callTimeout(timeoutMillis, TimeUnit.MILLISECONDS)
        .build()

    // Protocol-level pings keep the socket alive and are not billed.
    private val wsHttp: OkHttpClient by lazy {
        http.newBuilder().callTimeout(0, TimeUnit.MILLISECONDS).pingInterval(60, TimeUnit.SECONDS).build()
    }

    internal fun openWebSocket(channels: List<String>, since: String?, listener: WebSocketListener): WebSocket {
        val url = url("ws") {
            addQueryParameter("channels", channels.joinToString(","))
            if (!since.isNullOrEmpty()) addQueryParameter("since", since)
        }
        val request = Request.Builder().url(url).header("User-Agent", "cf-notifications-kotlin/$VERSION")
        if (!apiKey.isNullOrEmpty()) request.header("Authorization", "Bearer $apiKey")
        return wsHttp.newWebSocket(request.build(), listener)
    }

    internal fun parseFeedMessage(text: String): Pair<String, FeedResult>? {
        val msg = runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return null
        val type = msg["type"]?.jsonPrimitive?.contentOrNull ?: return null
        if (type != "sync" && type != "changes") return null
        val data = msg["data"]?.jsonObject ?: return null
        val meta = msg["meta"]?.jsonObject
        return type to FeedResult(
            items = decodeList(data["items"]),
            deleted = data["deleted"]?.let { json.decodeFromJsonElement(ListSerializer(Removal.serializer()), it) } ?: emptyList(),
            cleared = data["cleared"]?.let { json.decodeFromJsonElement(ListSerializer(Clear.serializer()), it) } ?: emptyList(),
            cursor = meta?.get("cursor")?.jsonPrimitive?.contentOrNull ?: "",
            hasMore = meta?.get("hasMore")?.jsonPrimitive?.contentOrNull == "true",
            reset = meta?.get("reset")?.jsonPrimitive?.contentOrNull == "true",
            missing = meta?.get("missing")?.jsonArray?.map { it.jsonPrimitive.content } ?: emptyList(),
            pollAfter = 0,
        )
    }

    // ─── Reading (public) ──────────────────────────────────────────────────────

    /** Snapshot (no [since]) or the changes after [since], for up to 50 channels. */
    public suspend fun feed(channels: List<String>, since: String? = null, limit: Int? = null): FeedResult {
        require(channels.isNotEmpty()) { "channels must not be empty" }
        val url = url("feed") {
            addQueryParameter("channels", channels.joinToString(","))
            if (!since.isNullOrEmpty()) addQueryParameter("since", since)
            if (limit != null) addQueryParameter("limit", limit.toString())
        }
        val res = request("GET", url)
        val data = res.getValue("data").jsonObject
        val meta = res.getValue("meta").jsonObject
        return FeedResult(
            items = decodeList(data["items"]),
            deleted = data["deleted"]?.let { json.decodeFromJsonElement(ListSerializer(Removal.serializer()), it) } ?: emptyList(),
            cleared = data["cleared"]?.let { json.decodeFromJsonElement(ListSerializer(Clear.serializer()), it) } ?: emptyList(),
            cursor = meta["cursor"]?.jsonPrimitive?.contentOrNull ?: "",
            hasMore = meta["hasMore"]?.jsonPrimitive?.contentOrNull == "true",
            reset = meta["reset"]?.jsonPrimitive?.contentOrNull == "true",
            missing = meta["missing"]?.jsonArray?.map { it.jsonPrimitive.content } ?: emptyList(),
            pollAfter = meta["pollAfter"]?.jsonPrimitive?.int ?: 60,
        )
    }

    /** A [FeedSync] that keeps a local copy of [channels] up to date. */
    public fun sync(channels: List<String>, state: FeedSyncState? = null, limit: Int = 50): FeedSync =
        FeedSync(this, channels, state, limit)

    /** One page of a channel. */
    public suspend fun getNotifications(
        channel: String,
        type: NotificationType? = null,
        limit: Int = 20,
        order: String = "desc",
        cursor: String? = null,
    ): NotificationPage {
        val url = url("notifications", channel) {
            addQueryParameter("limit", limit.toString())
            addQueryParameter("order", order)
            if (type != null) addQueryParameter("type", type.apiName)
            if (cursor != null) addQueryParameter("cursor", cursor)
        }
        val res = request("GET", url)
        val meta = res["meta"]?.jsonObject
        return NotificationPage(
            notifications = decodeList(res["data"]),
            hasMore = meta?.get("hasMore")?.jsonPrimitive?.contentOrNull == "true",
            cursor = meta?.get("cursor")?.jsonPrimitive?.contentOrNull,
        )
    }

    public suspend fun getNotification(channel: String, id: String): Notification =
        json.decodeFromJsonElement(request("GET", url("notifications", channel, id)).getValue("data"))

    /** Every notification of a channel, page by page. */
    public fun iterateNotifications(channel: String, type: NotificationType? = null, order: String = "desc"): Flow<Notification> =
        flow {
            var cursor: String? = null
            do {
                val page = getNotifications(channel, type, 100, order, cursor)
                page.notifications.forEach { emit(it) }
                cursor = if (page.hasMore) page.cursor else null
            } while (cursor != null)
        }

    /** `status` and `version` of the service. */
    public suspend fun health(): Map<String, String> =
        request("GET", url("health")).getValue("data").jsonObject.mapValues { it.value.jsonPrimitive.content }

    // ─── Writing (API key required) ────────────────────────────────────────────

    /** Sends a notification. With [idempotencyKey], retries within 24 h return the original. */
    public suspend fun notify(input: NotifyInput, idempotencyKey: String? = null): Notification =
        json.decodeFromJsonElement(
            request("POST", url("notify"), json.encodeToJsonElement(input), auth = true, idempotencyKey = idempotencyKey)
                .getValue("data"),
        )

    /** Sends to [BroadcastInput.channels], or to every channel with `all = true`. */
    public suspend fun broadcast(input: BroadcastInput, idempotencyKey: String? = null): BroadcastResult {
        require(!input.channels.isNullOrEmpty() != (input.all == true)) { "set either channels or all = true" }
        return json.decodeFromJsonElement(
            request("POST", url("broadcast"), json.encodeToJsonElement(input), auth = true, idempotencyKey = idempotencyKey)
                .getValue("data"),
        )
    }

    public suspend fun updateNotification(channel: String, id: String, patch: NotificationPatch): Notification {
        val body = buildJsonObject {
            patch.title?.let { put("title", JsonPrimitive(it)) }
            patch.body?.let { put("body", JsonPrimitive(it)) }
            patch.format?.let { put("format", JsonPrimitive(it)) }
            patch.type?.let { put("type", JsonPrimitive(it.apiName)) }
            if (patch.removeUrl) put("url", JsonNull) else patch.url?.let { put("url", JsonPrimitive(it)) }
            if (patch.removeData) put("data", JsonNull) else patch.data?.let { put("data", it) }
        }
        return json.decodeFromJsonElement(request("PATCH", url("notifications", channel, id), body, auth = true).getValue("data"))
    }

    public suspend fun deleteNotification(channel: String, id: String) {
        request("DELETE", url("notifications", channel, id), auth = true)
    }

    /** Deletes every notification in a channel; returns how many. */
    public suspend fun clearChannel(channel: String): Int =
        request("DELETE", url("notifications", channel), auth = true).getValue("data").jsonObject.getValue("deleted").jsonPrimitive.int

    public suspend fun listChannels(): List<Channel> =
        json.decodeFromJsonElement(ListSerializer(Channel.serializer()), request("GET", url("channels"), auth = true).getValue("data"))

    /** Idempotent: an existing channel is returned unchanged. Without [visibility] the server default is used. */
    public suspend fun createChannel(name: String, visibility: Visibility? = null): Channel {
        val body = buildJsonObject {
            put("name", JsonPrimitive(name))
            if (visibility != null) put("visibility", JsonPrimitive(visibility.apiName))
        }
        return json.decodeFromJsonElement(request("POST", url("channels"), body, auth = true).getValue("data"))
    }

    /** Makes a channel public or private. Readers that lose access drop its notifications. */
    public suspend fun setChannelVisibility(name: String, visibility: Visibility): Channel =
        json.decodeFromJsonElement(
            request(
                "PATCH",
                url("channels", name),
                buildJsonObject { put("visibility", JsonPrimitive(visibility.apiName)) },
                auth = true,
            ).getValue("data"),
        )

    /** Deletes a channel; returns how many notifications were removed. */
    public suspend fun deleteChannel(name: String): Int =
        request("DELETE", url("channels", name), auth = true)
            .getValue("data").jsonObject.getValue("notificationsRemoved").jsonPrimitive.int

    public suspend fun channelStats(name: String): ChannelStats =
        json.decodeFromJsonElement(request("GET", url("channels", name, "stats"), auth = true).getValue("data"))

    /** Describes the key in use: its scopes and channel patterns, or `admin = true`. */
    public suspend fun session(): SessionInfo =
        json.decodeFromJsonElement(request("GET", url("auth", "session"), auth = true).getValue("data"))

    // ─── Scheduled notifications ───────────────────────────────────────────────

    /** Sends later, once or repeatedly (see [ScheduleInput] and [Repeat]). */
    public suspend fun schedule(input: ScheduleInput, idempotencyKey: String? = null): Scheduled =
        json.decodeFromJsonElement(
            request("POST", url("scheduled"), json.encodeToJsonElement(input), auth = true, idempotencyKey = idempotencyKey)
                .getValue("data"),
        )

    /** Pending scheduled notifications, next first. */
    public suspend fun listScheduled(): List<Scheduled> =
        json.decodeFromJsonElement(ListSerializer(Scheduled.serializer()), request("GET", url("scheduled"), auth = true).getValue("data"))

    public suspend fun getScheduled(id: String): Scheduled =
        json.decodeFromJsonElement(request("GET", url("scheduled", id), auth = true).getValue("data"))

    /** Cancels a scheduled notification and its repeats. */
    public suspend fun cancelScheduled(id: String) {
        request("DELETE", url("scheduled", id), auth = true)
    }

    // ─── Templates ─────────────────────────────────────────────────────────────

    public suspend fun putTemplate(name: String, template: TemplateInput): Template =
        json.decodeFromJsonElement(
            request("PUT", url("templates", name), json.encodeToJsonElement(template), auth = true).getValue("data"),
        )

    public suspend fun listTemplates(): List<Template> =
        json.decodeFromJsonElement(ListSerializer(Template.serializer()), request("GET", url("templates"), auth = true).getValue("data"))

    public suspend fun getTemplate(name: String): Template =
        json.decodeFromJsonElement(request("GET", url("templates", name), auth = true).getValue("data"))

    public suspend fun deleteTemplate(name: String) {
        request("DELETE", url("templates", name), auth = true)
    }

    // ─── Native apps (FCM) ─────────────────────────────────────────────────────

    /**
     * Registers this app's FCM registration token for [channels] (replacing an earlier list).
     * Call it at every start and from `onNewToken`. Private channels need an apiKey with read access.
     */
    public suspend fun registerDevice(
        token: String,
        channels: List<String>,
        platform: DevicePlatform = DevicePlatform.ANDROID,
    ): DeviceRegistration {
        val body = buildJsonObject {
            put("token", JsonPrimitive(token))
            put("platform", JsonPrimitive(platform.name.lowercase()))
            put("channels", kotlinx.serialization.json.JsonArray(channels.map { JsonPrimitive(it) }))
        }
        val res = request("POST", url("push", "devices"), body)
        val data = res.getValue("data").jsonObject
        return DeviceRegistration(
            id = data.getValue("id").jsonPrimitive.content,
            channels = data.getValue("channels").jsonArray.map { it.jsonPrimitive.content },
            missing = (res["meta"] as? JsonObject)?.get("missing")?.jsonArray?.map { it.jsonPrimitive.content } ?: emptyList(),
        )
    }

    /** Removes a registration (for example on sign-out); false when it was not registered. */
    public suspend fun unregisterDevice(token: String): Boolean =
        request("POST", url("push", "devices", "unregister"), buildJsonObject { put("token", JsonPrimitive(token)) })
            .getValue("data").jsonObject.getValue("unregistered").jsonPrimitive.content == "true"

    // ─── Delivery reports ──────────────────────────────────────────────────────

    /** Messages sent, failed, removed and retrying per transport, and the opens reported (publish access). */
    public suspend fun getDelivery(channel: String, id: String): DeliveryReport =
        json.decodeFromJsonElement(request("GET", url("notifications", channel, id, "delivery"), auth = true).getValue("data"))

    /**
     * Counts an open in the delivery report: call it when the user taps a notification
     * ([OpenSource.FCM], with `id` and `channel` from the message data) or opens one in your
     * in-app list ([OpenSource.INBOX]).
     */
    public suspend fun reportOpened(channel: String, id: String, source: OpenSource = OpenSource.INBOX) {
        request("POST", url("notifications", channel, id, "opened"), buildJsonObject { put("source", json.encodeToJsonElement(source)) })
    }

    // ─── Webhooks (master API key only) ────────────────────────────────────────

    public suspend fun listWebhooks(): List<Webhook> =
        json.decodeFromJsonElement(ListSerializer(Webhook.serializer()), request("GET", url("webhooks"), auth = true).getValue("data"))

    /** Posts new notifications to Discord, Slack or your server ([WebhookKind.JSON], signed with [Webhook.secret]). */
    public suspend fun createWebhook(input: WebhookInput): Webhook =
        json.decodeFromJsonElement(request("POST", url("webhooks"), json.encodeToJsonElement(input), auth = true).getValue("data"))

    public suspend fun getWebhook(id: String): Webhook =
        json.decodeFromJsonElement(request("GET", url("webhooks", id), auth = true).getValue("data"))

    /** Changes a webhook. [allTypes] sends it every type again; [rotateSecret] makes a new signing secret. */
    public suspend fun updateWebhook(
        id: String,
        name: String? = null,
        url: String? = null,
        channels: List<String>? = null,
        types: List<NotificationType>? = null,
        allTypes: Boolean = false,
        enabled: Boolean? = null,
        rotateSecret: Boolean = false,
    ): Webhook {
        val body = buildJsonObject {
            name?.let { put("name", JsonPrimitive(it)) }
            url?.let { put("url", JsonPrimitive(it)) }
            channels?.let { put("channels", json.encodeToJsonElement(it)) }
            if (allTypes) put("types", JsonNull) else types?.let { put("types", json.encodeToJsonElement(it)) }
            enabled?.let { put("enabled", JsonPrimitive(it)) }
            if (rotateSecret) put("rotateSecret", JsonPrimitive(true))
        }
        return json.decodeFromJsonElement(request("PATCH", this.url("webhooks", id), body, auth = true).getValue("data"))
    }

    public suspend fun deleteWebhook(id: String) {
        request("DELETE", url("webhooks", id), auth = true)
    }

    /** Sends a test message now. */
    public suspend fun testWebhook(id: String): WebhookTestResult =
        json.decodeFromJsonElement(request("POST", url("webhooks", id, "test"), buildJsonObject {}, auth = true).getValue("data"))

    // ─── API keys (master API key only) ────────────────────────────────────────

    /**
     * Creates a scoped key. [channels] holds exact names, prefixes ending in `*`
     * (e.g. `user-*`), or `*` for every channel. The token is returned only here.
     */
    public suspend fun createKey(
        name: String,
        scopes: List<Scope>,
        channels: List<String>,
        expiresInDays: Int? = null,
    ): CreatedKey {
        val body = buildJsonObject {
            put("name", JsonPrimitive(name))
            put("scopes", kotlinx.serialization.json.JsonArray(scopes.map { JsonPrimitive(it.apiName) }))
            put("channels", kotlinx.serialization.json.JsonArray(channels.map { JsonPrimitive(it) }))
            if (expiresInDays != null) put("expiresInDays", JsonPrimitive(expiresInDays))
        }
        return json.decodeFromJsonElement(request("POST", url("keys"), body, auth = true).getValue("data"))
    }

    public suspend fun listKeys(): List<ApiKey> =
        json.decodeFromJsonElement(ListSerializer(ApiKey.serializer()), request("GET", url("keys"), auth = true).getValue("data"))

    /** Revokes a key at once. */
    public suspend fun revokeKey(id: String): ApiKey =
        json.decodeFromJsonElement(request("DELETE", url("keys", id), auth = true).getValue("data"))

    // ─── Transport ─────────────────────────────────────────────────────────────

    private inline fun url(vararg segments: String, query: HttpUrl.Builder.() -> Unit = {}): HttpUrl =
        base.newBuilder().apply {
            segments.forEach { addPathSegment(it) }
            query()
        }.build()

    private fun decodeList(element: JsonElement?): List<Notification> =
        element?.let { json.decodeFromJsonElement(ListSerializer(Notification.serializer()), it) } ?: emptyList()

    private suspend fun request(
        method: String,
        url: HttpUrl,
        body: JsonElement? = null,
        auth: Boolean = false,
        idempotencyKey: String? = null,
    ): JsonObject {
        val builder = Request.Builder().url(url)
            .header("Accept", "application/json")
            .header("User-Agent", "cf-notifications-kotlin/$VERSION")
        if (auth && apiKey.isNullOrEmpty()) throw NotificationApiException("UNAUTHORIZED", "This method needs apiKey")
        if (!apiKey.isNullOrEmpty()) builder.header("Authorization", "Bearer $apiKey")
        if (!idempotencyKey.isNullOrEmpty()) builder.header("Idempotency-Key", idempotencyKey)
        builder.method(method, body?.toString()?.toRequestBody(JSON_MEDIA))

        val (status, retryAfter, raw) = try {
            http.newCall(builder.build()).await().use { r ->
                Triple(r.code, r.header("Retry-After")?.toIntOrNull(), r.body?.string().orEmpty())
            }
        } catch (e: InterruptedIOException) {
            throw NotificationApiException("TIMEOUT", e.message ?: "timed out", cause = e)
        } catch (e: IOException) {
            throw NotificationApiException("NETWORK_ERROR", e.message ?: e.toString(), cause = e)
        }

        val parsed = try {
            json.parseToJsonElement(raw) as? JsonObject
        } catch (e: Exception) {
            null
        } ?: throw NotificationApiException("PARSE_ERROR", "Invalid JSON (HTTP $status)", status, retryAfter = retryAfter)

        if (parsed["success"]?.jsonPrimitive?.contentOrNull != "true") {
            val err = parsed["error"] as? JsonObject
            val details = (err?.get("details") as? kotlinx.serialization.json.JsonArray)?.map {
                val o = it.jsonObject
                (o["path"]?.jsonPrimitive?.contentOrNull ?: "") to (o["message"]?.jsonPrimitive?.contentOrNull ?: "")
            } ?: emptyList()
            throw NotificationApiException(
                err?.get("code")?.jsonPrimitive?.contentOrNull ?: "UNKNOWN",
                err?.get("message")?.jsonPrimitive?.contentOrNull ?: "HTTP $status",
                status,
                details,
                retryAfter,
            )
        }
        return parsed
    }

    public companion object {
        public const val VERSION: String = "2.4.0"
        private val JSON_MEDIA = "application/json".toMediaType()
        private val sharedClient: OkHttpClient by lazy { OkHttpClient() }

        /** JSON configuration used for models (ignores unknown fields, omits nulls). */
        public val json: Json = Json {
            ignoreUnknownKeys = true
            explicitNulls = false
            encodeDefaults = false
        }
    }
}

private suspend fun Call.await(): Response = suspendCancellableCoroutine { cont ->
    enqueue(object : Callback {
        override fun onResponse(call: Call, response: Response) = cont.resume(response)
        override fun onFailure(call: Call, e: IOException) {
            if (!cont.isCancelled) cont.resumeWithException(e)
        }
    })
    cont.invokeOnCancellation { runCatching { cancel() } }
}
