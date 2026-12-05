package io.github.iprodev.cfnotifications

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.isActive
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import kotlin.random.Random
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlin.math.max
import kotlin.math.min

/**
 * Keeps a local, consistent copy of channels using `/feed`.
 *
 * Persist [state] (it is `@Serializable`; encode it with [NotificationClient.json])
 * and pass it back to resume without downloading everything again.
 */
public class FeedSync internal constructor(
    private val client: NotificationClient,
    channels: List<String>,
    state: FeedSyncState?,
    private val limit: Int,
) {
    public val channels: List<String> = channels.distinct().sorted()

    private val mutex = Mutex()
    private val items = LinkedHashMap<String, Notification>()
    private var cursor: String? = null

    /** Seconds the server asked to wait before the next sync. */
    public var pollAfter: Int = 60
        private set

    /** Requested channels that did not exist at the last sync. */
    public var missing: List<String> = emptyList()
        private set

    init {
        require(this.channels.isNotEmpty()) { "channels must not be empty" }
        if (state != null && state.channels.distinct().sorted() == this.channels) {
            cursor = state.cursor
            state.items.forEach { items[it.id] = it }
        }
    }

    /** Active notifications, newest first. */
    public val notifications: List<Notification>
        get() = synchronized(items) { active() }

    /** Snapshot for persistence. */
    public val state: FeedSyncState
        get() = synchronized(items) { FeedSyncState(channels = channels, cursor = cursor, items = items.values.toList()) }

    /** Fetches all pending changes (following `hasMore`) and applies them. */
    public suspend fun sync(): SyncResult = mutex.withLock {
        val before = synchronized(items) { HashMap(items) }
        var page: FeedResult
        var rounds = 0
        do {
            page = client.feed(channels, cursor, limit)
            synchronized(items) { apply(page) }
            rounds++
        } while (page.hasMore && rounds < 50)

        synchronized(items) {
            pollAfter = page.pollAfter
            missing = page.missing
            diff(before)
        }
    }

    /** Drops expired items and describes what changed since [before]. Call with the lock held. */
    private fun diff(before: Map<String, Notification>): SyncResult {
        val now = System.currentTimeMillis()
        items.values.removeAll { it.expiresAt <= now }
        val added = items.values.filter { it.id !in before }
        val updated = items.values.filter { old -> before[old.id]?.let { it.updatedAt != old.updatedAt } == true }
        val removed = before.keys.filter { it !in items }
        return SyncResult(active(), added, updated, removed, pollAfter, missing)
    }

    private fun apply(page: FeedResult) {
        if (page.reset || cursor == null) items.clear()
        // Cleared channels (any reason, including access_revoked) and channels the key can
        // no longer read (listed in missing) lose their local notifications.
        val gone = page.cleared.map { it.channel }.toSet() + page.missing
        if (gone.isNotEmpty()) items.values.removeAll { it.channel in gone }
        page.deleted.forEach { items.remove(it.id) }
        page.items.forEach { items[it.id] = it }
        cursor = page.cursor
    }

    private fun active(): List<Notification> {
        val now = System.currentTimeMillis()
        return items.values.filter { it.expiresAt > now }.sortedByDescending { it.createdAt }
    }

    /**
     * Real-time version of [watch]: one WebSocket to `/ws` receives every change as it
     * happens (one request per connection instead of one per poll). Emits after the
     * first sync and whenever something changed; reconnects with exponential backoff
     * and resumes from the last cursor. OkHttp sends protocol pings every minute.
     * Collect it inside `repeatOnLifecycle` so the socket closes in the background.
     * When the key is revoked or expires, an `UNAUTHORIZED` error goes to [onError]
     * and the flow completes.
     */
    public fun live(onError: (Throwable) -> Unit = {}, onStatus: (String) -> Unit = {}): Flow<SyncResult> = channelFlow {
        var retry = 0
        var first = true
        var before: Map<String, Notification> = synchronized(items) { HashMap(items) }
        while (currentCoroutineContext().isActive) {
            val messages = Channel<String>(Channel.UNLIMITED)
            onStatus("connecting")
            val socket = client.openWebSocket(channels, synchronized(items) { cursor }, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    onStatus("live")
                }
                override fun onMessage(webSocket: WebSocket, text: String) {
                    messages.trySend(text)
                }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                    if (code == CLOSE_UNAUTHORIZED) {
                        messages.close(NotificationApiException("UNAUTHORIZED", reason.ifEmpty { "Credentials expired or revoked" }, 401))
                    } else {
                        messages.close()
                    }
                }
                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    messages.close()
                }
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    val error = if (response?.code == 401) {
                        NotificationApiException("UNAUTHORIZED", "Invalid, expired or revoked key", 401, cause = t)
                    } else {
                        NotificationApiException("NETWORK_ERROR", t.message ?: t.toString(), cause = t)
                    }
                    messages.close(error)
                }
            })
            try {
                for (text in messages) {
                    val (type, page) = client.parseFeedMessage(text) ?: continue
                    val result = synchronized(items) {
                        apply(page)
                        if (type == "sync") missing = page.missing
                        if (type == "sync" && page.hasMore) null else diff(before).also { before = HashMap(items) }
                    } ?: continue
                    retry = 0
                    if (first || result.changed) send(result)
                    first = false
                }
            } catch (e: CancellationException) {
                socket.close(1000, null)
                throw e
            } catch (e: Exception) {
                onError(e)
                // Reconnecting with a revoked or expired key would fail again.
                if (e is NotificationApiException && e.status == 401) return@channelFlow
            } finally {
                socket.cancel()
            }
            onStatus("offline")
            val backoff = minOf(1000L shl minOf(retry, 6), 60_000L) + Random.nextLong(1000)
            retry++
            delay(backoff)
        }
    }

    /**
     * Syncs now and then every `pollAfter` seconds, emitting after the first sync
     * and whenever something changed. Errors go to [onError] and are followed by a
     * backoff (honouring `Retry-After`). Collect it inside `repeatOnLifecycle` on
     * Android so polling stops while the app is in the background.
     */
    public fun watch(minIntervalSeconds: Int = 0, onError: (Throwable) -> Unit = {}): Flow<SyncResult> = flow {
        var first = true
        var failures = 0
        var lastRetryAfter: Int? = null
        while (currentCoroutineContext().isActive) {
            val result = try {
                sync()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                failures++
                lastRetryAfter = (e as? NotificationApiException)?.retryAfter
                onError(e)
                null
            }
            val waitSeconds = if (result != null) {
                failures = 0
                if (first || result.changed) emit(result) // outside try: downstream errors are not swallowed
                first = false
                result.pollAfter
            } else {
                lastRetryAfter ?: min(60 * (1 shl min(failures - 1, 4)), 900)
            }
            delay(max(waitSeconds, minIntervalSeconds) * 1000L)
        }
    }
}

private const val CLOSE_UNAUTHORIZED = 4001
