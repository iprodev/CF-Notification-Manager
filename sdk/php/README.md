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

## Private channels and keys

Public channels need no key. For private channels pass a key with only the `read` scope; it is sent with every request:

```php
$reader = new NotificationClient($url, ['apiKey' => 'nmk_…']); // read-only key

// With the master key (server side):
$created = $admin->createKey('Billing bot', ['publish'], ['billing-*'], 365); // ['key' => [...], 'token' => 'nmk_…']
$admin->createChannel('team-alerts', 'private');
$admin->setChannelVisibility('team-alerts', 'public');
$admin->listKeys();
$admin->revokeKey($created['key']['id']);
$reader->session(); // ['via' => 'key', 'scopes' => ['read'], ...]
```

Outside the key's scopes or channels you get an `ApiException` with `errorCode` `FORBIDDEN` (403).

## Templates and scheduling

```php
$admin->putTemplate('order-shipped', ['title' => 'Order {{orderId}} shipped', 'body' => 'Hi {{name|there}}', 'format' => 'text']);
$admin->notify(['channel' => 'my-shop', 'template' => 'order-shipped', 'vars' => ['orderId' => 1042]]);

$s = $admin->schedule([
    'channel' => 'team', 'title' => 'Stand-up', 'body' => 'In 10 minutes',
    'sendAt'  => new DateTimeImmutable('2026-12-07 09:20', new DateTimeZone('Europe/Stockholm')),
    'repeat'  => ['every' => 'day', 'timezone' => 'Europe/Stockholm', 'count' => 30],
]);
$admin->cancelScheduled($s['id']);
```

## Delivery reports and webhooks

```php
$report = $admin->getDelivery('my-shop', $id);          // $report['totals']['sent'], ['opened'] …
$client->reportOpened('my-shop', $id);                   // an open in your own UI

$hook = $admin->createWebhook(['name' => 'Backend', 'kind' => 'json', 'url' => 'https://api.example.com/hooks/notifications']);
// keep $hook['secret'] on your server
```

Check json webhook requests:

```php
$body = file_get_contents('php://input');
if (!NotificationClient::verifyWebhook($secret, $body, $_SERVER['HTTP_X_WEBHOOK_TIMESTAMP'] ?? null, $_SERVER['HTTP_X_WEBHOOK_SIGNATURE'] ?? null)) {
    http_response_code(401);
    exit;
}
$event = json_decode($body, true);
```
