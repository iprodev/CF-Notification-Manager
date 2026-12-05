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

Or run `gradle publishToMavenLocal` in this folder and depend on `io.github.iprodev:cf-notifications:2.0.0` from `mavenLocal()`.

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
