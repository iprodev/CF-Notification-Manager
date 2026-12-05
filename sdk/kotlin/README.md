# Kotlin SDK (Android / JVM)

Coroutines-based and built on OkHttp and kotlinx.serialization. It compiles to Java 11 bytecode, so it runs on Android and any current JVM.

## Install

Copy `src/main/kotlin/io/github/iprodev/cfnotifications/` into your module and add:

```kotlin
plugins { kotlin("plugin.serialization") version "2.1.0" }

dependencies {
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
```

Or run `gradle publishToMavenLocal` in this folder and depend on `io.github.iprodev:cf-notifications:2.3.0` from `mavenLocal()`.

## Android: live list that stops in the background

```kotlin
val client = NotificationClient("https://your-worker.workers.dev")
val saved = prefs.getString("nm", null)?.let { NotificationClient.json.decodeFromString(FeedSyncState.serializer(), it) }
val sync = client.sync(listOf("my-shop", "server-alerts"), saved)

lifecycleScope.launch {
    repeatOnLifecycle(Lifecycle.State.STARTED) {          // cancelled while in the background
        sync.live(onError = { Log.w("nm", it) }).collect { result ->   // WebSocket; watch() polls instead
            prefs.edit().putString("nm", NotificationClient.json.encodeToString(FeedSyncState.serializer(), sync.state)).apply()
            adapter.submitList(result.notifications)
        }
    }
}
```

`live()` keeps a WebSocket open, with OkHttp sending protocol pings every minute, so updates arrive instantly. It reconnects with backoff and resumes from the cursor. `watch()` polls `/feed` instead.

## Publish (server side)

```kotlin
val admin = NotificationClient(url, apiKey = System.getenv("API_KEY"))
admin.notify(NotifyInput("my-shop", "New order", "Order #1042", format = "text", type = NotificationType.SUCCESS), idempotencyKey = "order-1042")
admin.broadcast(BroadcastInput("Maintenance", "Tonight 02:00 UTC", channels = listOf("shop-a", "shop-b")))
admin.updateNotification("my-shop", id, NotificationPatch(title = "Order shipped", removeUrl = true))
```

Errors throw `NotificationApiException`, which has `code`, `status`, `details` and `retryAfter`. Tests: `gradle test` (the end-to-end tests run when `NM_BASE_URL` is set).

## Private channels and keys

Public channels need no key. For private channels pass a key with only the `read` scope; it is sent with every request (as a header on the WebSocket too):

```kotlin
val reader = NotificationClient(url, apiKey = "nmk_…") // read-only key
reader.sync(listOf("team-alerts")).live(onError = { e ->
    if (e is NotificationApiException && e.code == "UNAUTHORIZED") askForNewKey() // the flow completes
}).collect { show(it.notifications) }

// With the master key (server side):
val created = admin.createKey("Billing bot", listOf(Scope.PUBLISH), listOf("billing-*"), expiresInDays = 365)
// created.token is shown only once
admin.createChannel("team-alerts", Visibility.PRIVATE)
admin.setChannelVisibility("team-alerts", Visibility.PUBLIC)
admin.revokeKey(created.key.id)
```

Outside the key's scopes or channels you get `NotificationApiException` with code `FORBIDDEN` (403).

## Native push (FCM) on Android

With Firebase Messaging in your app and `FCM_SERVICE_ACCOUNT` on the server, register the token so the API pushes new notifications to the device:

```kotlin
val client = NotificationClient(url)                          // apiKey = a read key, for private channels
val token = FirebaseMessaging.getInstance().token.await()
client.registerDevice(token, listOf("my-shop"), DevicePlatform.ANDROID)
// In your FirebaseMessagingService: override fun onNewToken(token: String) → registerDevice again.
```

Each message carries `data` with `id`, `channel`, `type`, `url` and `createdAt`.

## Templates and scheduling (server side)

```kotlin
admin.putTemplate("order-shipped", TemplateInput(title = "Order {{orderId}} shipped", body = "Hi {{name|there}}", format = "text"))
admin.notify(NotifyInput("my-shop", template = "order-shipped", vars = mapOf("orderId" to "1042")))
admin.schedule(ScheduleInput(sendAt = Instant.parse("2026-12-07T08:20:00Z").toEpochMilli(), channel = "team",
    title = "Stand-up", body = "In 10 minutes", repeat = Repeat(every = "day", timezone = "Europe/Stockholm", count = 30)))
```

## Delivery reports, opens and webhooks

```kotlin
// When the user taps a notification (the intent extras hold id and channel from the message data):
client.reportOpened(channel, id, OpenSource.FCM)

// Server side:
val report = admin.getDelivery("my-shop", id)          // report.totals.sent, .opened …
val hook = admin.createWebhook(WebhookInput("Backend", WebhookKind.JSON, "https://api.example.com/hooks/notifications"))
// keep hook.secret on your server; check requests with
verifyWebhook(secret, rawBody, call.request.header("X-Webhook-Timestamp"), call.request.header("X-Webhook-Signature"))
```
