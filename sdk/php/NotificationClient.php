<?php

declare(strict_types=1);

namespace CfNotifications;

/**
 * Cloudflare Worker Notification API — PHP Client SDK
 *
 * Read-only client for polling notifications from a channel.
 * No API key required — GET /notifications/:channel is public.
 *
 * Usage:
 *   $client = new NotificationClient('https://your-worker.workers.dev');
 *   $page   = $client->getNotifications('my-app');
 *   foreach ($page['data'] as $notif) { ... }
 */
class NotificationClient
{
    private string $baseUrl;
    private int    $timeout;

    public function __construct(string $baseUrl, int $timeout = 10)
    {
        $this->baseUrl = rtrim($baseUrl, '/');
        $this->timeout = $timeout;
    }

    // ─── Read operations ─────────────────────────────────────────────────────

    /**
     * List notifications for a channel.
     *
     * @param  string      $type    Filter by type: info|success|warning|error
     * @param  int         $limit   1–100
     * @param  string      $order   asc|desc
     * @param  string|null $cursor  Pagination cursor from previous response meta
     * @return array{data: array, meta: array}
     */
    public function getNotifications(
        string  $channel,
        string  $type   = '',
        int     $limit  = 20,
        string  $order  = 'desc',
        ?string $cursor = null
    ): array {
        $query = array_filter([
            'type'   => $type,
            'limit'  => $limit,
            'order'  => $order,
            'cursor' => $cursor,
        ]);

        $path = '/notifications/' . rawurlencode($channel);
        if ($query) {
            $path .= '?' . http_build_query($query);
        }

        return $this->request($path);
    }

    /**
     * Fetch a single notification by ID.
     */
    public function getNotification(string $channel, string $id): array
    {
        return $this->request('/notifications/' . rawurlencode($channel) . '/' . rawurlencode($id));
    }

    // ─── Multi-channel ────────────────────────────────────────────────────────

    /**
     * Fetch notifications from multiple channels in parallel (curl_multi),
     * merge and sort by createdAt descending.
     *
     * @param  string[] $channels
     * @param  string   $type    Filter by type (applied to every channel)
     * @param  int      $limit   Per-channel limit (1–100)
     * @param  string   $order   asc|desc — applied before merge; final list is always desc
     * @return array[]           Flat sorted array of notification objects
     * @throws \RuntimeException if every channel request fails
     */
    public function getNotificationsFromChannels(
        array  $channels,
        string $type  = '',
        int    $limit = 20,
        string $order = 'desc'
    ): array {
        if (empty($channels)) {
            return [];
        }

        $query = array_filter(['type' => $type, 'limit' => $limit, 'order' => $order]);
        $qs    = $query ? '?' . http_build_query($query) : '';

        $headers = ['Content-Type: application/json', 'Accept: application/json'];

        $multi   = curl_multi_init();
        $handles = [];

        foreach ($channels as $channel) {
            $url    = $this->baseUrl . '/notifications/' . rawurlencode($channel) . $qs;
            $handle = curl_init($url);
            curl_setopt_array($handle, [
                CURLOPT_RETURNTRANSFER => true,
                CURLOPT_TIMEOUT        => $this->timeout,
                CURLOPT_HTTPHEADER     => $headers,
            ]);
            curl_multi_add_handle($multi, $handle);
            $handles[$channel] = $handle;
        }

        do {
            $status = curl_multi_exec($multi, $active);
            if ($active) curl_multi_select($multi);
        } while ($active && $status === CURLM_OK);

        $all    = [];
        $errors = [];

        foreach ($handles as $channel => $handle) {
            $raw   = curl_multi_getcontent($handle);
            $errno = curl_errno($handle);
            curl_multi_remove_handle($multi, $handle);
            curl_close($handle);

            if ($errno !== 0 || !is_string($raw)) {
                $errors[] = "[{$channel}] cURL error";
                continue;
            }

            $json = json_decode($raw, true);
            if (empty($json['success'])) {
                $errors[] = "[{$channel}] " . ($json['error']['message'] ?? 'unknown error');
                continue;
            }

            foreach ($json['data'] ?? [] as $notif) {
                $all[] = $notif;
            }
        }

        curl_multi_close($multi);

        if (empty($all) && !empty($errors)) {
            throw new \RuntimeException('All channel requests failed: ' . implode('; ', $errors));
        }

        usort($all, fn($a, $b) => ($b['createdAt'] ?? 0) <=> ($a['createdAt'] ?? 0));

        return $all;
    }

    // ─── Pagination helper ────────────────────────────────────────────────────

    /**
     * Iterate over all notifications in a channel, handling pagination automatically.
     *
     * @return \Generator<int, array<string,mixed>>
     */
    public function iterateNotifications(string $channel, string $type = '', string $order = 'desc'): \Generator
    {
        $cursor = null;

        do {
            $result  = $this->getNotifications($channel, $type, 100, $order, $cursor);
            $data    = $result['data']          ?? [];
            $meta    = $result['meta']          ?? [];
            $cursor  = $meta['cursor']          ?? null;
            $hasMore = $meta['hasMore']         ?? false;

            foreach ($data as $notification) {
                yield $notification;
            }
        } while ($hasMore && $cursor);
    }

    // ─── HTTP transport ───────────────────────────────────────────────────────

    /**
     * @return array<string,mixed>
     * @throws \RuntimeException on HTTP/network error or non-success response
     */
    private function request(string $path): array
    {
        $url  = $this->baseUrl . $path;
        $curl = curl_init($url);

        if ($curl === false) {
            throw new \RuntimeException('Failed to initialise cURL');
        }

        curl_setopt_array($curl, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT        => $this->timeout,
            CURLOPT_HTTPHEADER     => ['Accept: application/json'],
        ]);

        $raw   = curl_exec($curl);
        $errno = curl_errno($curl);
        $error = curl_error($curl);
        $code  = curl_getinfo($curl, CURLINFO_HTTP_CODE);
        curl_close($curl);

        if ($errno !== 0) {
            throw new \RuntimeException("cURL error [{$errno}]: {$error}");
        }

        if (!is_string($raw)) {
            throw new \RuntimeException('Empty response from server');
        }

        $json = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);

        if (!isset($json['success'])) {
            throw new \RuntimeException("Unexpected response (HTTP {$code}): {$raw}");
        }

        if ($json['success'] === false) {
            $msg = $json['error']['message'] ?? "HTTP {$code}";
            $cod = $json['error']['code']    ?? 'UNKNOWN';
            throw new \RuntimeException("[{$cod}] {$msg}", $code);
        }

        return $json;
    }
}
