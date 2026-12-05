# Client SDKs

Official clients for the Notification Manager API. Each one covers the whole API (reading, publishing and management) and includes a **FeedSync** helper. FeedSync keeps a local copy of several channels up to date with one `/feed` request per poll, waits `pollAfter` between polls, honours `Retry-After` and backs off on errors.

| Language | Folder | Install | Best for |
|----------|--------|---------|----------|
| JavaScript / TypeScript | [`javascript/`](javascript/) | copy one file, or import from jsDelivr | Browsers, Node.js, Deno, Bun, Workers |
| Dart / Flutter | [`dart/`](dart/) | `git` dependency in `pubspec.yaml` | Flutter apps (Android, iOS, web, desktop) |
| Kotlin | [`kotlin/`](kotlin/) | copy sources or `publishToMavenLocal` | Android apps, JVM servers |
| Python | [`python/`](python/) | `pip install "git+…#subdirectory=sdk/python"` | Scripts, bots, Django/FastAPI |
| Go | [`go/`](go/) | `go get github.com/iprodev/cf-notification-manager/sdk/go@main` | Servers, CLIs |
| Rust | [`rust/`](rust/) | `cargo` git dependency | Servers, CLIs, desktop apps |
| PHP | [`php/`](php/) | copy one file, or Composer | PHP apps, Laravel |
| WordPress | [`wordpress/`](wordpress/) | copy one file into your plugin | Admin notices in WordPress plugins |

**Real time:** the JavaScript, Dart/Flutter and Kotlin SDKs also have `live()`. It keeps a WebSocket to `/ws` open, so changes arrive instantly, reconnects with backoff and resumes from the cursor. The JavaScript version falls back to polling where WebSocket is not available. Server-side SDKs keep polling `/feed`, which suits processes that run from cron or start and stop often.

All SDKs follow the same rules:

- **Reading is public; writing needs an API key.** Never ship the API key inside an app or a web page. Publish from your server.
- `notify` and `broadcast` accept an **idempotency key**. Retrying with the same key never sends a duplicate.
- Errors carry the API `code` (for example `INVALID_BODY`), the HTTP `status`, validation `details` and `retryAfter`. Network problems become `TIMEOUT` or `NETWORK_ERROR`.
- FeedSync state is plain JSON (channels, cursor, items). Save it so a restart does not download everything again.

## Testing

`sdk/e2e/run.sh` starts the Worker locally and runs every SDK against it. Pass names to run only some of them:

```bash
sdk/e2e/run.sh            # all
sdk/e2e/run.sh js dart    # js, python, go, php, wordpress, dart, kotlin, rust
```

CI runs the full suite on every push.
