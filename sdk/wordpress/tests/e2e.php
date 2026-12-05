<?php
// Tests AdminNotice against a running Worker (NM_BASE_URL, NM_API_KEY) using a
// minimal stand-in for the WordPress functions it calls. See sdk/e2e/run.sh.
declare(strict_types=1);

define('ABSPATH', __DIR__);

// ─── WordPress stand-ins ─────────────────────────────────────────────────────
$GLOBALS['wp'] = ['options' => [], 'transients' => [], 'usermeta' => [], 'http_calls' => 0, 'json' => null, 'actions' => []];

class WP_Error { public function __construct(private string $msg) {} public function get_error_message(): string { return $this->msg; } }
function add_action($hook, $cb) { $GLOBALS['wp']['actions'][$hook] = $cb; }
function _doing_it_wrong($f, $m, $v) { throw new RuntimeException($m); }
function sanitize_key($k) { return preg_replace('/[^a-z0-9_\-]/', '', strtolower((string) $k)); }
function sanitize_text_field($s) { return trim(strip_tags((string) $s)); }
function wp_unslash($s) { return $s; }
function current_user_can($cap) { return true; }
function get_current_user_id() { return 1; }
function get_user_meta($u, $k, $single) { return $GLOBALS['wp']['usermeta'][$k] ?? ''; }
function update_user_meta($u, $k, $v) { $GLOBALS['wp']['usermeta'][$k] = $v; return true; }
function delete_metadata($t, $o, $k, $v, $all) { unset($GLOBALS['wp']['usermeta'][$k]); return true; }
function get_option($k, $d = false) { return $GLOBALS['wp']['options'][$k] ?? $d; }
function update_option($k, $v, $autoload = null) { $GLOBALS['wp']['options'][$k] = $v; return true; }
function delete_option($k) { unset($GLOBALS['wp']['options'][$k]); return true; }
function get_transient($k) { return $GLOBALS['wp']['transients'][$k] ?? false; }
function set_transient($k, $v, $ttl) { $GLOBALS['wp']['transients'][$k] = $v; return true; }
function delete_transient($k) { unset($GLOBALS['wp']['transients'][$k]); return true; }
function is_wp_error($x) { return $x instanceof WP_Error; }
function wp_remote_get($url, $args) {
    $GLOBALS['wp']['http_calls']++;
    $headers = [];
    $ch = curl_init($url);
    $sent = [];
    foreach ($args['headers'] ?? [] as $k => $v) { $sent[] = "$k: $v"; }
    $GLOBALS['wp']['last_headers'] = $args['headers'] ?? [];
    curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => $args['timeout'] ?? 5, CURLOPT_HTTPHEADER => $sent,
        CURLOPT_HEADERFUNCTION => function ($c, $line) use (&$headers) {
            if (strpos($line, ':') !== false) { [$k, $v] = explode(':', $line, 2); $headers[strtolower(trim($k))] = trim($v); }
            return strlen($line);
        }]);
    $body = curl_exec($ch);
    if ($body === false) return new WP_Error(curl_error($ch));
    return ['response' => ['code' => curl_getinfo($ch, CURLINFO_HTTP_CODE)], 'body' => $body, 'headers' => $headers];
}
function wp_remote_retrieve_response_code($r) { return $r['response']['code']; }
function wp_remote_retrieve_body($r) { return $r['body']; }
function wp_remote_retrieve_header($r, $h) { return $r['headers'][strtolower($h)] ?? ''; }
function esc_attr($s) { return htmlspecialchars((string) $s, ENT_QUOTES); }
function esc_html($s) { return htmlspecialchars((string) $s, ENT_QUOTES); }
function esc_html__($s, $d) { return esc_html($s); }
function esc_url($s) { return htmlspecialchars((string) $s, ENT_QUOTES); }
function wp_kses_post($s) { return strip_tags((string) $s, '<p><b><strong><i><em><a><br><ul><ol><li>'); }
function human_time_diff($a, $b) { return max(1, intdiv(abs($b - $a), 60)) . ' mins'; }
function wp_create_nonce($a) { return 'nonce'; }
function wp_json_encode($v) { return json_encode($v); }
function check_ajax_referer($a) { return true; }
function wp_send_json_success($d = null) { $GLOBALS['wp']['json'] = ['success' => true]; }
function wp_send_json_error($d = null, $s = null) { $GLOBALS['wp']['json'] = ['success' => false]; }
function wp_style_is($h, $l) { return false; }
function wp_register_style(...$a) {}
function wp_add_inline_style(...$a) {}
function wp_enqueue_style(...$a) {}

require __DIR__ . '/../NotificationClient.php';
require __DIR__ . '/../NotificationClient.php'; // a second plugin including the same file must be harmless

use CfNotifications\AdminNotice;

$failures = 0;
function check(bool $ok, string $what): void { global $failures; echo ($ok ? '  ✓ ' : '  ✗ ') . $what . "\n"; if (!$ok) $failures++; }
// Every WordPress page load is a fresh PHP process; reset per-page static state between renders.
function newPage(): void {
    foreach (['printedIds' => [], 'pendingDismissScript' => [], 'dismissScriptPrinted' => false] as $prop => $value) {
        $r = new ReflectionProperty(AdminNotice::class, $prop);
        $r->setAccessible(true);
        $r->setValue(null, $value);
    }
}
function render(AdminNotice $n): string { newPage(); ob_start(); $n->renderAdminNotices(); return (string) ob_get_clean(); }
function api(string $method, string $path, ?array $body = null): array {
    $ch = curl_init(getenv('NM_BASE_URL') . $path);
    curl_setopt_array($ch, [CURLOPT_CUSTOMREQUEST => $method, CURLOPT_RETURNTRANSFER => true,
        CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . getenv('NM_API_KEY'), 'Content-Type: application/json'],
        CURLOPT_POSTFIELDS => $body === null ? null : json_encode($body)]);
    return json_decode((string) curl_exec($ch), true);
}
function expireSync(string $id): void { $GLOBALS['wp']['options']['cfn_state_' . $id]['next_sync'] = 0; }

// ─── Outage: no exception, backoff, nothing shown ────────────────────────────
$down = new AdminNotice(['api_base_url' => 'http://127.0.0.1:9', 'channel' => 'x', 'notice_id' => 'down', 'timeout' => 2]);
$GLOBALS['wp']['http_calls'] = 0;
check(render($down) === '', 'unreachable API renders nothing');
render($down);
check($GLOBALS['wp']['http_calls'] === 1, 'after a failure it backs off instead of retrying on every page');
$state = $GLOBALS['wp']['options']['cfn_state_down'];
check($state['next_sync'] >= time() + 290 && $state['failures'] === 1, 'backoff of about 5 minutes is stored');

$base = getenv('NM_BASE_URL');
if (!$base) { echo "NM_BASE_URL not set; skipping end-to-end tests\n"; exit($failures ? 1 : 0); }

// ─── Normal flow ─────────────────────────────────────────────────────────────
$a = 'wp-' . bin2hex(random_bytes(4));
$b = 'wp-' . bin2hex(random_bytes(4));
$n1 = api('POST', '/notify', ['channel' => $a, 'title' => 'Update available', 'body' => '<p>Version <b>2.0</b><script>evil()</script></p>', 'type' => 'warning', 'url' => 'https://example.com/changelog'])['data'];
$n2 = api('POST', '/notify', ['channel' => $b, 'title' => 'سلام', 'body' => 'پیام تست', 'format' => 'text'])['data'];
api('POST', '/notify', ['channel' => $b, 'title' => 'Hidden type', 'body' => 'x', 'type' => 'error']);

$notice = new AdminNotice(['api_base_url' => $base, 'channel' => [$a, $b], 'notice_id' => 'myplugin', 'notice_types' => ['info', 'warning', 'success'], 'cache_ttl' => 120]);
$notice->register();
check(isset($GLOBALS['wp']['actions']['admin_notices']), 'register() hooks admin_notices');

$GLOBALS['wp']['http_calls'] = 0;
$html = render($notice);
check($GLOBALS['wp']['http_calls'] === 1, 'one request for all channels');
check(str_contains($html, 'Update available') && str_contains($html, 'سلام'), 'both channels are shown');
check(!str_contains($html, 'evil') && !str_contains($html, '<script'), 'no script in output');
check(str_contains($html, 'notice-warning') && str_contains($html, 'href="https://example.com/changelog"'), 'type class and link');
check(!str_contains($html, 'Hidden type'), 'notice_types filter applies');
check(str_contains($html, 'dir="auto"'), 'RTL-friendly markup');

render($notice);
check($GLOBALS['wp']['http_calls'] === 1, 'no request again before sync_interval');
$state = $GLOBALS['wp']['options']['cfn_state_myplugin'];
check($state['next_sync'] >= time() + 115, 'cache_ttl (v1 name) sets the interval');

// Deletion is picked up through the feed cursor.
api('DELETE', "/notifications/$a/{$n1['id']}");
expireSync('myplugin');
$html = render($notice);
check($GLOBALS['wp']['http_calls'] === 2, 'syncs again when due');
check(!str_contains($html, 'Update available') && str_contains($html, 'سلام'), 'deleted notification disappears');

// Dismiss.
$_POST['notification_id'] = $n2['id'];
$notice->ajaxDismiss();
check($GLOBALS['wp']['json']['success'] === true, 'dismiss succeeds');
check(!str_contains(render($notice), 'سلام'), 'dismissed notice is hidden');

// Dismissed IDs survive an outage and are pruned once the notification is gone.
api('DELETE', "/notifications/$b/{$n2['id']}");
expireSync('myplugin');
render($notice);
check(($GLOBALS['wp']['usermeta']['cfn_dismissed_myplugin'] ?? []) === [], 'dismissed IDs are pruned after the notification is deleted');

// Footer script is printed once per page and only when a notice was shown.
api('POST', '/notify', ['channel' => $a, 'title' => 'Footer check', 'body' => 'x', 'format' => 'text']);
expireSync('myplugin');
render($notice);
ob_start(); $notice->printDismissScript(); $script = (string) ob_get_clean();
ob_start(); $notice->printDismissScript(); $twice = (string) ob_get_clean();
check(str_contains($script, 'cfn_dismiss_myplugin') && $twice === '', 'dismiss script printed once per page');

// v1 helpers.
$res = $notice->fetchNotifications();
check($res['success'] === true && $res['error'] === '' && isset($res['meta']['next_sync']), 'fetchNotifications() still works');

$notice->uninstall();
check(!isset($GLOBALS['wp']['options']['cfn_state_myplugin']) && !isset($GLOBALS['wp']['usermeta']['cfn_dismissed_myplugin']), 'uninstall() removes stored data');

api('DELETE', "/channels/$a");
api('DELETE', "/channels/$b");

// ─── Private channel with a read-only key ────────────────────────────────────
$p = 'wpp-' . bin2hex(random_bytes(4));
api('POST', '/channels', ['name' => $p, 'visibility' => 'private']);
api('POST', '/notify', ['channel' => $p, 'title' => 'Members only', 'body' => 'x', 'format' => 'text']);
$anon = new AdminNotice(['api_base_url' => $base, 'channel' => $p, 'notice_id' => 'anon']);
check(!str_contains(render($anon), 'Members only'), 'private channel is hidden without a key');
$key = api('POST', '/keys', ['name' => 'wp e2e', 'scopes' => ['read'], 'channels' => [$p]])['data'];
$keyed = new AdminNotice(['api_base_url' => $base, 'channel' => $p, 'notice_id' => 'keyed', 'api_key' => $key['token']]);
check(str_contains(render($keyed), 'Members only'), 'api_key reads the private channel');
check(($GLOBALS['wp']['last_headers']['Authorization'] ?? '') === 'Bearer ' . $key['token'], 'api_key is sent as a Bearer token');
api('PATCH', "/channels/$p", ['visibility' => 'public']);
expireSync('anon');
check(str_contains(render($anon), 'Members only'), 'public again: shown without a key');
api('PATCH', "/channels/$p", ['visibility' => 'private']);
expireSync('anon');
check(!str_contains(render($anon), 'Members only'), 'private again: stored copy is dropped');
api('DELETE', '/keys/' . $key['key']['id']);
expireSync('keyed');
render($keyed);
check(($GLOBALS['wp']['options']['cfn_state_keyed']['failures'] ?? 0) === 1, 'a revoked key backs off like an outage');
api('DELETE', "/channels/$p");

echo $failures ? "FAILED ($failures)\n" : "OK\n";
exit($failures ? 1 : 0);
