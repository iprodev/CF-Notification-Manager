# WordPress SDK — admin notices

Shows notifications from your channels as dismissible notices in the WordPress admin. It is one file that works with PHP 7.4+ and WordPress 5.0+, and several plugins can include it safely.

```php
require_once __DIR__ . '/lib/NotificationClient.php';

$cfn = new \CfNotifications\AdminNotice([
    'api_base_url'  => 'https://your-worker.workers.dev',
    'channel'       => ['my-plugin', 'my-plugin-updates'],
    'notice_id'     => 'my_plugin',          // unique per plugin
    'notice_types'  => ['info', 'success', 'warning', 'error'],
    'capability'    => 'manage_options',
    'sync_interval' => 600,                  // seconds between syncs
    'max_notices'   => 5,
]);
$cfn->register();
```

In your plugin's `uninstall.php`, create the same `AdminNotice` and call `$cfn->uninstall()`. That removes the stored state and the users' dismissals.

How it behaves:

- **One request for all channels** through `/feed`. The result and the cursor are stored in a non-autoloaded option, so later syncs download only changes.
- **Syncs at most once per `sync_interval`** (default 10 minutes, minimum 60 seconds), not on every admin page.
- **When the API is down** it keeps showing what it already has and backs off from 5 minutes up to 1 hour, so admin pages never hang.
- **Dismissals are stored per user.** Old ones are cleaned up only after a successful sync, so an outage never brings back a dismissed notice.
- Bodies pass through `wp_kses_post`. Titles and links are escaped, and text gets `dir="auto"` for RTL languages.

`fetchNotifications()` (the v1 API) still works. `clearCache()` forces a sync on the next page load.

## Private channels

To show notices from private channels, add an `api_key` with **only the `read` scope**, limited to the plugin's channels. Plugin files can be read by anyone who installs the plugin, so never use the master key or a key that can publish:

```php
$cfn = new \CfNotifications\AdminNotice([
    'api_base_url' => 'https://your-worker.workers.dev',
    'channel'      => ['my-plugin-customers'],
    'notice_id'    => 'my_plugin',
    'api_key'      => 'nmk_…',   // scopes: ["read"], channels: ["my-plugin-*"]
]);
```

If the key is revoked, the plugin keeps what it already showed and backs off as during an outage.
