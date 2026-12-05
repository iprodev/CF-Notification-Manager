<?php
// End-to-end tests against a running Worker (NM_BASE_URL, NM_API_KEY); see sdk/e2e/run.sh.
declare(strict_types=1);

require __DIR__ . '/../NotificationClient.php';

use CfNotifications\ApiException;
use CfNotifications\FeedSync;
use CfNotifications\NotificationClient;

$failures = 0;
function check(bool $ok, string $what): void
{
    global $failures;
    echo ($ok ? '  ✓ ' : '  ✗ ') . $what . "\n";
    if (!$ok) {
        $failures++;
    }
}
function expectError(callable $fn, string $code, string $what): ?ApiException
{
    try {
        $fn();
    } catch (ApiException $e) {
        check($e->errorCode === $code, "$what → $code (got {$e->errorCode})");
        return $e;
    }
    check(false, "$what should throw $code");
    return null;
}

expectError(fn() => (new NotificationClient('http://127.0.0.1:9'))->notify(['channel' => 'a', 'title' => 't', 'body' => 'b']), 'UNAUTHORIZED', 'writes need apiKey');
expectError(fn() => (new NotificationClient('http://127.0.0.1:9', 2))->health(), 'NETWORK_ERROR', 'connection refused is wrapped');

$base = getenv('NM_BASE_URL');
if (!$base) {
    echo "NM_BASE_URL not set; skipping end-to-end tests\n";
    exit($failures ? 1 : 0);
}

$admin  = new NotificationClient($base, ['apiKey' => getenv('NM_API_KEY')]);
$reader = new NotificationClient($base);
$a = 'php-' . bin2hex(random_bytes(5));
$b = 'php-' . bin2hex(random_bytes(5));

$sync = $reader->sync([$a, $b]);
$r = $sync->sync();
check($r['notifications'] === [] && count($r['missing']) === 2, 'first sync is empty and reports missing channels');

$input = ['channel' => $a, 'title' => 'One', 'body' => "first\nsecond", 'format' => 'text', 'data' => ['n' => 1]];
$n1 = $admin->notify($input, "k-$a");
$again = $admin->notify($input, "k-$a");
check($again['id'] === $n1['id'], 'idempotent retry returns the same notification');
check($n1['bodyText'] === "first\nsecond", 'format text keeps newlines in bodyText');

$sent = $admin->broadcast(['channels' => [$a, $b, $b], 'title' => 'Two', 'body' => '<b>bold</b><script>x()</script>']);
check($sent['sent'] === 2, 'broadcast de-duplicates channels');

$r = $sync->sync();
check(count($r['added']) === 3 && $r['pollAfter'] === 5, 'sync sees 3 new notifications');
check(!str_contains(json_encode($r['notifications']), 'script'), 'bodies are sanitized');

$admin->updateNotification($a, $n1['id'], ['title' => 'One!', 'data' => null]);
$r = $sync->sync();
check(count($r['updated']) === 1 && $r['updated'][0]['title'] === 'One!' && !isset($r['updated'][0]['data']), 'edit is seen');

$admin->deleteNotification($a, $n1['id']);
$r = $sync->sync();
check($r['removed'] === [$n1['id']], 'deletion is seen');

check($admin->clearChannel($b) === 1, 'clearChannel returns count');
$r = $sync->sync();
check(count($r['removed']) === 1 && count($r['notifications']) === 1, 'clear is seen');

$state   = json_decode(json_encode($sync->exportState()), true);
$resumed = new FeedSync($reader, [$b, $a], $state);
check(count($resumed->notifications()) === 1, 'state restores items');
check($resumed->sync()['changed'] === false, 'resumed sync has no changes');

$page = $reader->getNotifications($a, '', 10);
check(count($page['data']) === 1, 'getNotifications page');
check(count(iterator_to_array($reader->iterateNotifications($a))) === 1, 'iterateNotifications');
check(count($reader->getNotificationsFromChannels([$a, $b])) === 1, 'getNotificationsFromChannels uses feed');
check($reader->getNotification($a, $page['data'][0]['id'])['id'] === $page['data'][0]['id'], 'getNotification');

check($admin->channelStats($a)['total'] === 1, 'channelStats');
check(count(array_filter($admin->listChannels(), fn($c) => $c['name'] === $a)) === 1, 'listChannels');
check($admin->deleteChannel($a) === 1, 'deleteChannel');
check($sync->sync()['notifications'] === [], 'channel deletion is seen');

$e = expectError(fn() => $admin->notify(['channel' => 'BAD NAME', 'title' => 't', 'body' => 'b']), 'INVALID_CHANNEL', 'bad channel');
check($e !== null && $e->httpStatus === 400, 'status is 400');
$e = expectError(fn() => $admin->notify(['channel' => 'ok', 'title' => '', 'body' => 'b']), 'INVALID_BODY', 'empty title');
check($e !== null && ($e->details[0]['path'] ?? '') === 'title', 'details point at title');
expectError(fn() => (new NotificationClient($base, ['apiKey' => 'wrong-wrong-wrong']))->listChannels(), 'UNAUTHORIZED', 'wrong key');

// Private channels and scoped keys.
$prefix = 'phpp-' . bin2hex(random_bytes(4));
$ch     = "$prefix-a";
check($admin->createChannel($ch, 'private')['visibility'] === 'private', 'create a private channel');
$admin->notify(['channel' => $ch, 'title' => 'Secret', 'body' => 'x', 'format' => 'text']);
$anon = $reader->sync([$ch]);
$r    = $anon->sync();
check($r['notifications'] === [] && $r['missing'] === [$ch], 'private channel looks missing without a key');

$created = $admin->createKey('php e2e', ['read'], ["$prefix-*"], 1);
check(str_starts_with($created['token'], 'nmk_'), 'createKey returns the token once');
$keyClient = new NotificationClient($base, ['apiKey' => $created['token']]);
check($keyClient->session()['scopes'] === ['read'], 'session describes the key');
$keySync = $keyClient->sync([$ch]);
check(count($keySync->sync()['notifications']) === 1, 'read key sees the private channel');
$e = expectError(fn() => $keyClient->notify(['channel' => $ch, 'title' => 't', 'body' => 'b']), 'FORBIDDEN', 'read key cannot publish');
check($e !== null && $e->httpStatus === 403, 'status is 403');

$admin->setChannelVisibility($ch, 'public');
check(count($anon->sync()['notifications']) === 1, 'public channel is readable without a key');
$admin->setChannelVisibility($ch, 'private');
$r = $anon->sync();
check($r['notifications'] === [] && count($r['removed']) === 1, 'private again drops local items');

check(count(array_filter($admin->listKeys(), fn($k) => $k['id'] === $created['key']['id'])) === 1, 'listKeys');
check($admin->revokeKey($created['key']['id'])['revokedAt'] !== null, 'revokeKey');
expectError(fn() => $keySync->sync(), 'UNAUTHORIZED', 'revoked key');

echo $failures ? "FAILED ($failures)\n" : "OK\n";
exit($failures ? 1 : 0);
