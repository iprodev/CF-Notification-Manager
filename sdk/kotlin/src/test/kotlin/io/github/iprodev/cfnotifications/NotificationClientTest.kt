package io.github.iprodev.cfnotifications

import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** End-to-end tests need NM_BASE_URL and NM_API_KEY (see sdk/e2e/run.sh); the rest always run. */
class NotificationClientTest {
    private val base = System.getenv("NM_BASE_URL").orEmpty()
    private val key = System.getenv("NM_API_KEY").orEmpty()
    private fun uniq() = "kt-" + UUID.randomUUID().toString().take(10)

    @Test
    fun timeoutBecomesTimeoutError() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("{}").setHeadersDelay(2, TimeUnit.SECONDS))
            val client = NotificationClient(server.url("/").toString(), timeoutMillis = 200)
            val e = assertFailsWith<NotificationApiException> { client.health() }
            assertEquals("TIMEOUT", e.code)
        }
    }

    @Test
    fun patchSendsNulls() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("""{"success":true,"data":{"id":"1","channel":"c","title":"T","body":"b","createdAt":1,"expiresAt":2}}"""))
            NotificationClient(server.url("/").toString(), apiKey = "k")
                .updateNotification("c", "1", NotificationPatch(title = "T", removeUrl = true, removeData = true))
            val req = server.takeRequest()
            assertEquals("PATCH", req.method)
            assertEquals("/notifications/c/1", req.path)
            val body = Json.parseToJsonElement(req.body.readUtf8()).jsonObject
            assertEquals(setOf("title", "url", "data"), body.keys)
            assertEquals("null", body["url"].toString())
        }
    }

    @Test
    fun writesNeedApiKey() = runBlocking {
        val e = assertFailsWith<NotificationApiException> {
            NotificationClient("http://127.0.0.1:9").notify(NotifyInput("a", "t", "b"))
        }
        assertEquals("UNAUTHORIZED", e.code)
    }

    @Test
    fun endToEnd() = runBlocking {
        if (base.isEmpty()) return@runBlocking println("skipped: NM_BASE_URL not set")
        val admin = NotificationClient(base, apiKey = key)
        val reader = NotificationClient(base)
        val a = uniq()
        val b = uniq()

        val sync = reader.sync(listOf(a, b))
        var r = sync.sync()
        assertTrue(r.notifications.isEmpty())
        assertEquals(setOf(a, b), r.missing.toSet())

        val input = NotifyInput(a, "One", "first\nsecond", format = "text", data = buildJsonObject { put("n", JsonPrimitive(1)) })
        val n1 = admin.notify(input, idempotencyKey = "k-$a")
        assertEquals(n1.id, admin.notify(input, idempotencyKey = "k-$a").id)
        assertEquals("first\nsecond", n1.bodyText)

        val sent = admin.broadcast(BroadcastInput("Two", "<b>bold</b><script>x()</script>", channels = listOf(a, b), type = NotificationType.WARNING))
        assertEquals(2, sent.sent)

        r = sync.sync()
        assertEquals(3, r.added.size)
        assertEquals(5, r.pollAfter)
        assertFalse(r.notifications.any { "script" in it.body })

        admin.updateNotification(a, n1.id, NotificationPatch(title = "One!", removeData = true))
        r = sync.sync()
        assertEquals(listOf("One!"), r.updated.map { it.title })
        assertEquals(null, r.updated.single().data)

        admin.deleteNotification(a, n1.id)
        assertEquals(listOf(n1.id), sync.sync().removed)

        assertEquals(1, admin.clearChannel(b))
        r = sync.sync()
        assertEquals(1, r.removed.size)
        assertEquals(1, r.notifications.size)

        val saved = NotificationClient.json.encodeToString(FeedSyncState.serializer(), sync.state)
        val resumed = reader.sync(listOf(b, a), NotificationClient.json.decodeFromString(FeedSyncState.serializer(), saved))
        assertEquals(1, resumed.notifications.size)
        assertFalse(resumed.sync().changed)

        val page = reader.getNotifications(a, limit = 10)
        assertEquals(1, page.notifications.size)
        assertEquals(1, reader.iterateNotifications(a).toList().size)
        assertEquals(page.notifications.single().id, reader.getNotification(a, page.notifications.single().id).id)

        assertEquals(1, admin.channelStats(a).total)
        assertTrue(admin.listChannels().any { it.name == a })
        assertEquals(1, admin.deleteChannel(a))
        assertTrue(sync.sync().notifications.isEmpty())

        val bad = assertFailsWith<NotificationApiException> { admin.notify(NotifyInput("BAD NAME", "t", "b")) }
        assertEquals("INVALID_CHANNEL", bad.code)
        assertEquals(400, bad.status)
        val empty = assertFailsWith<NotificationApiException> { admin.notify(NotifyInput("ok", "", "b")) }
        assertEquals("title", empty.details.first().first)
        val wrong = assertFailsWith<NotificationApiException> { NotificationClient(base, apiKey = "wrong-wrong-wrong").listChannels() }
        assertEquals(401, wrong.status)

        val ch = uniq()
        admin.notify(NotifyInput(ch, "Watched", "x", format = "text"))
        assertEquals("Watched", reader.sync(listOf(ch)).watch().first().notifications.single().title)
    }

    @Test
    fun liveOverWebSocket() = runBlocking {
        if (base.isEmpty()) return@runBlocking println("skipped: NM_BASE_URL not set")
        val admin = NotificationClient(base, apiKey = key)
        val ch = uniq()
        admin.notify(NotifyInput(ch, "Before", "x", format = "text"))
        val results = kotlinx.coroutines.channels.Channel<SyncResult>(kotlinx.coroutines.channels.Channel.UNLIMITED)
        val job = launch { NotificationClient(base).sync(listOf(ch)).live().collect { results.send(it) } }
        try {
            withTimeout(10_000) {
                assertEquals(listOf("Before"), results.receive().notifications.map { it.title })
                val n = admin.notify(NotifyInput(ch, "Live!", "y", format = "text"))
                assertEquals(listOf(n.id), results.receive().added.map { it.id })
                admin.deleteNotification(ch, n.id)
                assertEquals(listOf(n.id), results.receive().removed)
            }
        } finally {
            job.cancel()
        }
    }

    @Test
    fun privateChannelsAndScopedKeys() = runBlocking {
        if (base.isEmpty()) return@runBlocking println("skipped: NM_BASE_URL not set")
        val admin = NotificationClient(base, apiKey = key)
        val prefix = uniq()
        val ch = "$prefix-a"
        assertEquals(Visibility.PRIVATE, admin.createChannel(ch, Visibility.PRIVATE).visibility)
        admin.notify(NotifyInput(ch, "Secret", "x", format = "text"))

        val anon = NotificationClient(base).sync(listOf(ch))
        var r = anon.sync()
        assertTrue(r.notifications.isEmpty())
        assertEquals(listOf(ch), r.missing)

        val created = admin.createKey("kotlin e2e", listOf(Scope.READ), listOf("$prefix-*"), expiresInDays = 1)
        assertTrue(created.token.startsWith("nmk_"))
        val keyed = NotificationClient(base, apiKey = created.token)
        assertEquals(listOf(Scope.READ), keyed.session().scopes)
        val sync = keyed.sync(listOf(ch))
        assertEquals(listOf("Secret"), sync.sync().notifications.map { it.title })
        val forbidden = assertFailsWith<NotificationApiException> { keyed.notify(NotifyInput(ch, "t", "b")) }
        assertEquals("FORBIDDEN" to 403, forbidden.code to forbidden.status)

        // Live with the key in the Authorization header; revoking the key ends the flow.
        val results = kotlinx.coroutines.channels.Channel<SyncResult>(kotlinx.coroutines.channels.Channel.UNLIMITED)
        val errors = mutableListOf<Throwable>()
        val job = launch { keyed.sync(listOf(ch)).live(onError = { errors += it }).collect { results.send(it) } }
        withTimeout(10_000) {
            assertEquals(listOf("Secret"), results.receive().notifications.map { it.title })
        }

        admin.setChannelVisibility(ch, Visibility.PUBLIC)
        assertEquals(1, anon.sync().notifications.size)
        admin.setChannelVisibility(ch, Visibility.PRIVATE)
        r = anon.sync()
        assertTrue(r.notifications.isEmpty())
        assertEquals(1, r.removed.size)

        assertTrue(admin.listKeys().any { it.id == created.key.id })
        assertTrue(admin.revokeKey(created.key.id).revokedAt != null)
        withTimeout(10_000) { job.join() }
        assertEquals("UNAUTHORIZED", (errors.last() as NotificationApiException).code)
        val revoked = assertFailsWith<NotificationApiException> { sync.sync() }
        assertEquals(401, revoked.status)
    }

    @Test
    fun templatesSchedulingAndDevices() = runBlocking {
        if (base.isEmpty()) return@runBlocking println("skipped: NM_BASE_URL not set")
        val admin = NotificationClient(base, apiKey = key)
        val tpl = uniq()
        val ch = uniq()
        val t = admin.putTemplate(tpl, TemplateInput(title = "Order {{orderId}} shipped", body = "Hi {{name|there}}", format = "text"))
        assertEquals(listOf("name", "orderId"), t.variables.map { it.name })
        val n = admin.notify(NotifyInput(ch, template = tpl, vars = mapOf("orderId" to "42")))
        assertEquals("Order 42 shipped" to "Hi there", n.title to n.bodyText)
        val missing = assertFailsWith<NotificationApiException> { admin.notify(NotifyInput(ch, template = tpl)) }
        assertEquals("vars.orderId", missing.details.first().first)

        val once = admin.schedule(ScheduleInput(sendAt = System.currentTimeMillis() + 2000, channel = ch, title = "Later", body = "x", format = "text"))
        assertEquals(null, once.repeat)
        val weekly = admin.schedule(
            ScheduleInput(
                sendAt = System.currentTimeMillis() + 86_400_000,
                channel = ch,
                template = tpl,
                vars = mapOf("orderId" to "7"),
                repeat = Repeat(every = "week", timezone = "Europe/Stockholm", count = 3),
            ),
        )
        assertEquals("Order 7 shipped", weekly.title)
        assertTrue(admin.listScheduled().any { it.id == weekly.id })
        admin.cancelScheduled(weekly.id)
        assertEquals(404, assertFailsWith<NotificationApiException> { admin.getScheduled(weekly.id) }.status)

        val sync = NotificationClient(base).sync(listOf(ch))
        var titles = emptyList<String>()
        repeat(20) {
            if ("Later" !in titles) {
                kotlinx.coroutines.delay(500)
                titles = sync.sync().notifications.map { it.title }
            }
        }
        assertTrue("Later" in titles)
        admin.deleteTemplate(tpl)

        val token = "e2e" + "x".repeat(40) + ":APA91b" + "y".repeat(100)
        assertTrue(admin.registerDevice(token, listOf(uniq()), DevicePlatform.IOS).id.startsWith("ps_"))
        assertTrue(admin.unregisterDevice(token))
    }

    @Test
    fun verifyWebhookChecksSignatureAndAge() {
        val body = "{\"event\":\"webhook.test\",\"webhookId\":\"wh_1\"}"
        val sig = "v1=1cd7bd9cb356ca83c08e98a2ff35196fc27ee87515a54432941cf5c4f20e461f"
        assertTrue(verifyWebhook("whsec_test-secret", body, "1700000000", sig, toleranceSeconds = 0))
        assertFalse(verifyWebhook("whsec_test-secret", "$body ", "1700000000", sig, toleranceSeconds = 0))
        assertFalse(verifyWebhook("whsec_other", body, "1700000000", sig, toleranceSeconds = 0))
        assertFalse(verifyWebhook("whsec_test-secret", body, "1700000000", sig))
    }

    @Test
    fun deliveryAndWebhooks() = runBlocking {
        if (base.isEmpty()) return@runBlocking println("skipped: NM_BASE_URL not set")
        val admin = NotificationClient(base, apiKey = key)
        val reader = NotificationClient(base)
        val ch = uniq()
        val n = admin.notify(NotifyInput(ch, "Report", "Body", format = "text"))
        reader.reportOpened(ch, n.id)
        reader.reportOpened(ch, n.id, OpenSource.FCM)
        val report = admin.getDelivery(ch, n.id)
        assertEquals(2, report.totals.opened)
        assertEquals(1, report.transports.fcm.opened)

        val hook = admin.createWebhook(WebhookInput("kt", WebhookKind.JSON, "https://hooks.example.org/kt", channels = listOf(ch)))
        assertTrue(hook.secret!!.startsWith("whsec_"))
        val updated = admin.updateWebhook(hook.id, types = listOf(NotificationType.ERROR), rotateSecret = true)
        assertEquals(listOf(NotificationType.ERROR), updated.types)
        assertTrue(updated.secret != hook.secret)
        assertEquals(null, admin.updateWebhook(hook.id, allTypes = true).types)
        assertTrue(admin.listWebhooks().any { it.id == hook.id })
        admin.testWebhook(hook.id)
        admin.deleteWebhook(hook.id)
        val e = assertFailsWith<NotificationApiException> { admin.getWebhook(hook.id) }
        assertEquals(404, e.status)
    }
}
