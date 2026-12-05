<?php

declare(strict_types=1);

namespace CfNotifications;

/**
 * Notification Manager API — PHP SDK (v2)
 *
 * One file, no dependencies besides ext-curl and ext-json. PHP 8.1+.
 * Public channels can be read without a key. Private channels need a key with the
 * "read" scope; writing needs "publish" or "manage" (or the master API key).
 *
 * Keep a local copy in sync (one request per poll, state stored by you):
 *
 *   $client = new NotificationClient('https://your-worker.workers.dev');
 *   $sync   = $client->sync(['my-shop', 'server-alerts'], json_decode(@file_get_contents('state.json') ?: 'null', true));
 *   $result = $sync->sync();
 *   file_put_contents('state.json', json_encode($sync->exportState()));
 *   foreach ($result['added'] as $n) { echo $n['title'], "\n"; }
 *
 * Publish:
 *
 *   $admin = new NotificationClient($url, ['apiKey' => getenv('API_KEY')]);
 *   $admin->notify(['channel' => 'my-shop', 'title' => 'New order', 'body' => 'Order #1042', 'format' => 'text'], 'order-1042');
 */

/** Thrown for API errors and for TIMEOUT / NETWORK_ERROR / PARSE_ERROR. */
class ApiException extends \RuntimeException
{
    /**
     * @param array<int, array{path: string, message: string}> $details
     */
    public function __construct(
        public readonly string $errorCode,
        string $message,
        public readonly int $httpStatus = 0,
        public readonly array $details = [],
        public readonly ?int $retryAfter = null,
    ) {
        parent::__construct("[{$errorCode}] {$message}", $httpStatus);
    }
}

class NotificationClient
{
    public const VERSION = '2.4.0';

    private string $baseUrl;
    private ?string $apiKey;
    private int $timeout;

    /**
     * @param int|array{apiKey?: string, timeout?: int} $options  An int is the timeout in seconds (v1 signature).
     *   apiKey: the master API key or a scoped key (nmk_…). It is sent with every request:
     *   reads need it only for private channels, writes always.
     */
    public function __construct(string $baseUrl, int|array $options = [])
    {
        if (is_int($options)) {
            $options = ['timeout' => $options];
        }
        $this->baseUrl = rtrim($baseUrl, '/');
        $this->apiKey  = $options['apiKey'] ?? null;
        $this->timeout = (int) ($options['timeout'] ?? 15);
    }

    // ─── Reading (public channels need no key) ───────────────────────────────

    /**
     * Snapshot (no $since) or the changes after $since, for up to 50 channels.
     *
     * @param string[] $channels
     * @return array{items: array[], deleted: array[], cleared: array[], cursor: string, hasMore: bool, reset: bool, missing: string[], pollAfter: int}
     */
    public function feed(array $channels, ?string $since = null, ?int $limit = null): array
    {
        if ($channels === []) {
            throw new \InvalidArgumentException('channels must not be empty');
        }
        $query = ['channels' => implode(',', $channels)];
        if ($since !== null && $since !== '') {
            $query['since'] = $since;
        }
        if ($limit !== null) {
            $query['limit'] = $limit;
        }
        $res  = $this->request('GET', '/feed?' . http_build_query($query));
        $data = $res['data'] ?? [];
        $meta = $res['meta'] ?? [];
        return [
            'items'     => $data['items'] ?? [],
            'deleted'   => $data['deleted'] ?? [],
            'cleared'   => $data['cleared'] ?? [],
            'cursor'    => (string) ($meta['cursor'] ?? ''),
            'hasMore'   => (bool) ($meta['hasMore'] ?? false),
            'reset'     => (bool) ($meta['reset'] ?? false),
            'missing'   => $meta['missing'] ?? [],
            'pollAfter' => (int) ($meta['pollAfter'] ?? 60),
        ];
    }

    /**
     * @param string[] $channels
     * @param array|null $state  Value returned earlier by FeedSync::exportState()
     */
    public function sync(array $channels, ?array $state = null, int $limit = 50): FeedSync
    {
        return new FeedSync($this, $channels, $state, $limit);
    }

    /**
     * One page of a channel.
     *
     * @return array{data: array[], meta: array{count: int, cursor?: string, hasMore: bool}}
     */
    public function getNotifications(
        string $channel,
        string $type = '',
        int $limit = 20,
        string $order = 'desc',
        ?string $cursor = null
    ): array {
        $query = array_filter(
            ['type' => $type, 'limit' => $limit, 'order' => $order, 'cursor' => $cursor],
            fn($v) => $v !== null && $v !== ''
        );
        $res = $this->request('GET', '/notifications/' . rawurlencode($channel) . '?' . http_build_query($query));
        return ['data' => $res['data'] ?? [], 'meta' => $res['meta'] ?? ['count' => 0, 'hasMore' => false]];
    }

    /** @return array<string, mixed> the notification */
    public function getNotification(string $channel, string $id): array
    {
        return $this->request('GET', '/notifications/' . rawurlencode($channel) . '/' . rawurlencode($id))['data'];
    }

    /** @return \Generator<int, array<string, mixed>> */
    public function iterateNotifications(string $channel, string $type = '', string $order = 'desc'): \Generator
    {
        $cursor = null;
        do {
            $page = $this->getNotifications($channel, $type, 100, $order, $cursor);
            foreach ($page['data'] as $notification) {
                yield $notification;
            }
            $cursor = ($page['meta']['hasMore'] ?? false) ? ($page['meta']['cursor'] ?? null) : null;
        } while ($cursor);
    }

    /**
     * Newest notifications of several channels, newest first, in one /feed request.
     *
     * @param string[] $channels
     * @return array[]
     */
    public function getNotificationsFromChannels(array $channels, string $type = '', int $limit = 50, string $order = 'desc'): array
    {
        if ($channels === []) {
            return [];
        }
        $items = $this->feed(array_values(array_unique($channels)), null, min($limit, 100))['items'];
        if ($type !== '') {
            $items = array_values(array_filter($items, fn($n) => ($n['type'] ?? '') === $type));
        }
        usort($items, fn($a, $b) => $order === 'asc'
            ? ($a['createdAt'] ?? 0) <=> ($b['createdAt'] ?? 0)
            : ($b['createdAt'] ?? 0) <=> ($a['createdAt'] ?? 0));
        return $items;
    }

    /** @return array{status: string, version: string} */
    public function health(): array
    {
        return $this->request('GET', '/health')['data'];
    }

    // ─── Writing (API key required) ──────────────────────────────────────────

    /**
     * @param array{channel: string, title: string, body: string, format?: string, type?: string, url?: string, data?: array, ttl?: int} $input
     * @param string|null $idempotencyKey  Same key + same body within 24 h returns the original notification.
     * @return array<string, mixed> the notification
     */
    public function notify(array $input, ?string $idempotencyKey = null): array
    {
        return $this->request('POST', '/notify', $input, true, $idempotencyKey)['data'];
    }

    /**
     * @param array $input  Same as notify() but with 'channels' => [...] or 'all' => true instead of 'channel'.
     * @return array{sent: int, channels: string[], notifications: array[]}
     */
    public function broadcast(array $input, ?string $idempotencyKey = null): array
    {
        return $this->request('POST', '/broadcast', $input, true, $idempotencyKey)['data'];
    }

    /** @param array $patch  Fields to change; 'url' => null / 'data' => null remove them. */
    public function updateNotification(string $channel, string $id, array $patch): array
    {
        $path = '/notifications/' . rawurlencode($channel) . '/' . rawurlencode($id);
        return $this->request('PATCH', $path, $patch, true)['data'];
    }

    public function deleteNotification(string $channel, string $id): void
    {
        $this->request('DELETE', '/notifications/' . rawurlencode($channel) . '/' . rawurlencode($id), null, true);
    }

    /** @return int number of notifications deleted */
    public function clearChannel(string $channel): int
    {
        return (int) $this->request('DELETE', '/notifications/' . rawurlencode($channel), null, true)['data']['deleted'];
    }

    /** @return array[] */
    public function listChannels(): array
    {
        return $this->request('GET', '/channels', null, true)['data'];
    }

    /**
     * Idempotent: an existing channel is returned unchanged.
     *
     * @param string|null $visibility 'public' or 'private'; null uses the server default.
     */
    public function createChannel(string $name, ?string $visibility = null): array
    {
        $body = ['name' => $name];
        if ($visibility !== null) {
            $body['visibility'] = $visibility;
        }
        return $this->request('POST', '/channels', $body, true)['data'];
    }

    /** Makes a channel 'public' or 'private'. Readers that lose access drop its notifications. */
    public function setChannelVisibility(string $name, string $visibility): array
    {
        return $this->request('PATCH', '/channels/' . rawurlencode($name), ['visibility' => $visibility], true)['data'];
    }

    /** @return int notifications removed */
    public function deleteChannel(string $name): int
    {
        return (int) $this->request('DELETE', '/channels/' . rawurlencode($name), null, true)['data']['notificationsRemoved'];
    }

    public function channelStats(string $name): array
    {
        return $this->request('GET', '/channels/' . rawurlencode($name) . '/stats', null, true)['data'];
    }

    // ─── Scheduled notifications ─────────────────────────────────────────────

    /**
     * Sends later, once or repeatedly. $input holds channel, channels or all => true, the content
     * (or template + vars), sendAt (DateTimeInterface, Unix ms or ISO 8601) and optionally
     * repeat => ['every' => 'hour'|'day'|'week'|'month', 'interval', 'timezone', 'count', 'until'].
     */
    public function schedule(array $input, ?string $idempotencyKey = null): array
    {
        $input['sendAt'] = self::time($input['sendAt'] ?? null);
        if (isset($input['repeat']['until'])) {
            $input['repeat']['until'] = self::time($input['repeat']['until']);
        }
        return $this->request('POST', '/scheduled', $input, true, $idempotencyKey)['data'];
    }

    /** @return array[] */
    public function listScheduled(): array
    {
        return $this->request('GET', '/scheduled', null, true)['data'];
    }

    public function getScheduled(string $id): array
    {
        return $this->request('GET', '/scheduled/' . rawurlencode($id), null, true)['data'];
    }

    public function cancelScheduled(string $id): void
    {
        $this->request('DELETE', '/scheduled/' . rawurlencode($id), null, true);
    }

    // ─── Templates ───────────────────────────────────────────────────────────

    /**
     * Creates or replaces a template. Use {{name}} or {{name|fallback}} in title, body and url;
     * send with notify(['channel' => …, 'template' => $name, 'vars' => […]]).
     *
     * @param array{title: string, body: string, description?: string, format?: string, type?: string, url?: string, data?: array, ttl?: int} $template
     */
    public function putTemplate(string $name, array $template): array
    {
        return $this->request('PUT', '/templates/' . rawurlencode($name), $template, true)['data'];
    }

    /** @return array[] */
    public function listTemplates(): array
    {
        return $this->request('GET', '/templates', null, true)['data'];
    }

    public function getTemplate(string $name): array
    {
        return $this->request('GET', '/templates/' . rawurlencode($name), null, true)['data'];
    }

    public function deleteTemplate(string $name): void
    {
        $this->request('DELETE', '/templates/' . rawurlencode($name), null, true);
    }

    // ─── Delivery reports ────────────────────────────────────────────────────

    /** Messages sent, failed, removed and retrying per transport, and the opens reported (publish access). */
    public function getDelivery(string $channel, string $id): array
    {
        return $this->request('GET', '/notifications/' . rawurlencode($channel) . '/' . rawurlencode($id) . '/delivery', null, true)['data'];
    }

    /** Counts an open in the delivery report. $source: 'inbox', 'fcm' or 'webpush'. */
    public function reportOpened(string $channel, string $id, string $source = 'inbox'): void
    {
        $this->request('POST', '/notifications/' . rawurlencode($channel) . '/' . rawurlencode($id) . '/opened', ['source' => $source]);
    }

    // ─── Webhooks (master API key) ───────────────────────────────────────────

    /** @return array[] */
    public function listWebhooks(): array
    {
        return $this->request('GET', '/webhooks', null, true)['data'];
    }

    /**
     * Posts new notifications to Discord, Slack or your own server ('json', signed: keep 'secret').
     *
     * @param array{name: string, kind: string, url: string, channels?: string[], types?: ?string[], enabled?: bool} $input
     */
    public function createWebhook(array $input): array
    {
        return $this->request('POST', '/webhooks', $input, true)['data'];
    }

    public function getWebhook(string $id): array
    {
        return $this->request('GET', '/webhooks/' . rawurlencode($id), null, true)['data'];
    }

    /** Changes name, url, channels, types (null: every type), enabled; 'rotateSecret' => true for a new secret. */
    public function updateWebhook(string $id, array $patch): array
    {
        return $this->request('PATCH', '/webhooks/' . rawurlencode($id), $patch, true)['data'];
    }

    public function deleteWebhook(string $id): void
    {
        $this->request('DELETE', '/webhooks/' . rawurlencode($id), null, true);
    }

    /** Sends a test message now: ['delivered' => bool, 'httpStatus' => int, 'detail' => ?string, 'webhook' => array]. */
    public function testWebhook(string $id): array
    {
        return $this->request('POST', '/webhooks/' . rawurlencode($id) . '/test', null, true)['data'];
    }

    /**
     * Checks a request from a 'json' webhook: the raw body (file_get_contents('php://input'))
     * and the X-Webhook-Timestamp and X-Webhook-Signature headers. Requests older than
     * $toleranceSeconds are rejected (0 turns the age check off).
     */
    public static function verifyWebhook(string $secret, string $body, ?string $timestamp, ?string $signature, int $toleranceSeconds = 300): bool
    {
        if ($secret === '' || $signature === null || $timestamp === null || !preg_match('/^\d+$/', trim($timestamp))) {
            return false;
        }
        $ts = (int) trim($timestamp);
        if ($toleranceSeconds > 0 && abs(time() - $ts) > $toleranceSeconds) {
            return false;
        }
        $expected = 'v1=' . hash_hmac('sha256', $ts . '.' . $body, $secret);
        return hash_equals($expected, trim($signature));
    }

    private static function time(mixed $value): mixed
    {
        return $value instanceof \DateTimeInterface ? (int) ($value->format('U.u') * 1000) : $value;
    }

    /** Describes the key in use: its scopes and channel patterns, or admin => true. */
    public function session(): array
    {
        return $this->request('GET', '/auth/session', null, true)['data'];
    }

    // ─── API keys (master API key only) ──────────────────────────────────────

    /**
     * Creates a scoped key. Returns ['key' => [...], 'token' => 'nmk_…']; the token is shown only once.
     *
     * @param string[] $scopes   any of 'read', 'publish', 'manage'
     * @param string[] $channels exact names, prefixes ending in '*' (e.g. 'user-*'), or '*'
     */
    public function createKey(string $name, array $scopes, array $channels, ?int $expiresInDays = null): array
    {
        $body = ['name' => $name, 'scopes' => array_values($scopes), 'channels' => array_values($channels)];
        if ($expiresInDays !== null) {
            $body['expiresInDays'] = $expiresInDays;
        }
        return $this->request('POST', '/keys', $body, true)['data'];
    }

    /** @return array[] */
    public function listKeys(): array
    {
        return $this->request('GET', '/keys', null, true)['data'];
    }

    /** Revokes a key at once. */
    public function revokeKey(string $id): array
    {
        return $this->request('DELETE', '/keys/' . rawurlencode($id), null, true)['data'];
    }

    // ─── Transport ───────────────────────────────────────────────────────────

    /**
     * @return array<string, mixed> decoded response envelope
     * @throws ApiException
     */
    private function request(string $method, string $path, ?array $body = null, bool $auth = false, ?string $idempotencyKey = null): array
    {
        $headers = ['Accept: application/json', 'User-Agent: cf-notifications-php/' . self::VERSION];
        if ($auth && !$this->apiKey) {
            throw new ApiException('UNAUTHORIZED', 'This method needs the apiKey option');
        }
        if ($this->apiKey) {
            $headers[] = 'Authorization: Bearer ' . $this->apiKey;
        }
        if ($body !== null) {
            $headers[] = 'Content-Type: application/json';
        }
        if ($idempotencyKey !== null && $idempotencyKey !== '') {
            $headers[] = 'Idempotency-Key: ' . $idempotencyKey;
        }

        $retryAfter = null;
        $curl = curl_init($this->baseUrl . $path);
        if ($curl === false) {
            throw new ApiException('NETWORK_ERROR', 'Failed to initialise cURL');
        }
        $options = [
            CURLOPT_CUSTOMREQUEST  => $method,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT        => $this->timeout,
            CURLOPT_CONNECTTIMEOUT => min($this->timeout, 10),
            CURLOPT_HTTPHEADER     => $headers,
            CURLOPT_HEADERFUNCTION => function ($ch, string $line) use (&$retryAfter): int {
                if (stripos($line, 'retry-after:') === 0) {
                    $value = trim(substr($line, 12));
                    $retryAfter = ctype_digit($value) ? (int) $value : null;
                }
                return strlen($line);
            },
        ];
        if ($body !== null) {
            $options[CURLOPT_POSTFIELDS] = json_encode($body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        }
        curl_setopt_array($curl, $options);

        $raw    = curl_exec($curl);
        $errno  = curl_errno($curl);
        $error  = curl_error($curl);
        $status = (int) curl_getinfo($curl, CURLINFO_HTTP_CODE);

        if ($errno !== 0) {
            $code = $errno === CURLE_OPERATION_TIMEDOUT ? 'TIMEOUT' : 'NETWORK_ERROR';
            throw new ApiException($code, "cURL error {$errno}: {$error}");
        }
        if (!is_string($raw)) {
            throw new ApiException('NETWORK_ERROR', 'Empty response', $status);
        }

        $json = json_decode($raw, true);
        if (!is_array($json)) {
            throw new ApiException('PARSE_ERROR', 'Invalid JSON (HTTP ' . $status . '): ' . substr($raw, 0, 200), $status, [], $retryAfter);
        }
        if (empty($json['success'])) {
            $err = is_array($json['error'] ?? null) ? $json['error'] : [];
            throw new ApiException(
                (string) ($err['code'] ?? 'UNKNOWN'),
                (string) ($err['message'] ?? "HTTP {$status}"),
                $status,
                is_array($err['details'] ?? null) ? $err['details'] : [],
                $retryAfter
            );
        }
        return $json;
    }
}

/**
 * Keeps a local, consistent copy of channels using /feed.
 * Store exportState() (it is JSON-serializable) and pass it back to resume.
 */
class FeedSync
{
    /** @var string[] */
    private array $channels;
    /** @var array<string, array> */
    private array $items = [];
    private ?string $cursor = null;
    private int $pollAfter = 60;
    /** @var string[] */
    private array $missing = [];

    /** @param string[] $channels */
    public function __construct(private NotificationClient $client, array $channels, ?array $state = null, private int $limit = 50)
    {
        $channels = array_values(array_unique($channels));
        sort($channels);
        if ($channels === []) {
            throw new \InvalidArgumentException('channels must not be empty');
        }
        $this->channels = $channels;

        $saved = $state['channels'] ?? null;
        if (is_array($saved)) {
            sort($saved);
            if ($saved === $channels) {
                $this->cursor = $state['cursor'] ?? null;
                foreach ($state['items'] ?? [] as $n) {
                    $this->items[$n['id']] = $n;
                }
            }
        }
    }

    public function cursor(): ?string
    {
        return $this->cursor;
    }

    public function pollAfter(): int
    {
        return $this->pollAfter;
    }

    /** @return string[] */
    public function missing(): array
    {
        return $this->missing;
    }

    /** @return array[] active notifications, newest first */
    public function notifications(): array
    {
        $now    = (int) floor(microtime(true) * 1000);
        $active = array_values(array_filter($this->items, fn($n) => ($n['expiresAt'] ?? 0) > $now));
        usort($active, fn($a, $b) => ($b['createdAt'] ?? 0) <=> ($a['createdAt'] ?? 0));
        return $active;
    }

    public function exportState(): array
    {
        return ['version' => 1, 'channels' => $this->channels, 'cursor' => $this->cursor, 'items' => array_values($this->items)];
    }

    /**
     * Fetches all pending changes and applies them.
     *
     * @return array{notifications: array[], added: array[], updated: array[], removed: string[], changed: bool, pollAfter: int, missing: string[]}
     */
    public function sync(): array
    {
        $before = $this->items;
        $rounds = 0;
        do {
            $page = $this->client->feed($this->channels, $this->cursor, $this->limit);
            $this->apply($page);
            $rounds++;
        } while ($page['hasMore'] && $rounds < 50);

        $now = (int) floor(microtime(true) * 1000);
        foreach ($this->items as $id => $n) {
            if (($n['expiresAt'] ?? 0) <= $now) {
                unset($this->items[$id]);
            }
        }
        $this->pollAfter = $page['pollAfter'];
        $this->missing   = $page['missing'];

        $added = $updated = [];
        foreach ($this->items as $id => $n) {
            if (!isset($before[$id])) {
                $added[] = $n;
            } elseif (($before[$id]['updatedAt'] ?? 0) !== ($n['updatedAt'] ?? 0)) {
                $updated[] = $n;
            }
        }
        $removed = array_values(array_diff(array_keys($before), array_keys($this->items)));

        return [
            'notifications' => $this->notifications(),
            'added'         => $added,
            'updated'       => $updated,
            'removed'       => array_map('strval', $removed),
            'changed'       => $added !== [] || $updated !== [] || $removed !== [],
            'pollAfter'     => $this->pollAfter,
            'missing'       => $this->missing,
        ];
    }

    private function apply(array $page): void
    {
        if ($page['reset'] || $this->cursor === null) {
            $this->items = [];
        }
        // Cleared channels (any reason, including access_revoked) and channels the key can no
        // longer read (listed in missing) lose their local notifications.
        $gone = array_flip(array_merge(array_column($page['cleared'], 'channel'), $page['missing'] ?? []));
        if ($gone) {
            foreach ($this->items as $id => $n) {
                if (isset($gone[$n['channel'] ?? ''])) {
                    unset($this->items[$id]);
                }
            }
        }
        foreach ($page['deleted'] as $d) {
            unset($this->items[$d['id']]);
        }
        foreach ($page['items'] as $n) {
            $this->items[$n['id']] = $n;
        }
        $this->cursor = $page['cursor'];
    }
}
