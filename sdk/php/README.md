# PHP SDK

One file that needs only `ext-curl` and `ext-json`. PHP 8.1+.

Copy `NotificationClient.php` into your project and `require` it, or add this folder as a Composer [path repository](https://getcomposer.org/doc/05-repositories.md#path) (`iprodev/cf-notification-client`).

## Keep in sync

PHP processes are short-lived, so FeedSync state is stored by you, for example in a file, the cache or the database:

```php
use CfNotifications\NotificationClient;

$client = new NotificationClient('https://your-worker.workers.dev');
$state  = json_decode(@file_get_contents('nm-state.json') ?: 'null', true);
$sync   = $client->sync(['my-shop', 'server-alerts'], $state);

$result = $sync->sync();                       // run from cron every few minutes
file_put_contents('nm-state.json', json_encode($sync->exportState()));
foreach ($result['added'] as $n) { echo "{$n['title']}: {$n['bodyText']}\n"; }
```

## Publish

```php
$admin = new NotificationClient($url, ['apiKey' => getenv('API_KEY')]);
$admin->notify(['channel' => 'my-shop', 'title' => 'New order', 'body' => 'Order #1042', 'format' => 'text'], 'order-1042');
$admin->broadcast(['channels' => ['shop-a', 'shop-b'], 'title' => 'Maintenance', 'body' => 'Tonight 02:00 UTC']);
$admin->updateNotification('my-shop', $id, ['title' => 'Order shipped', 'url' => null]);
```

Errors throw `CfNotifications\ApiException` (a `RuntimeException`), which has `errorCode`, `httpStatus`, `details` and `retryAfter`.
