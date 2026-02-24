<?php
/**
 * CF Notifications — Embeddable Admin Notice Library
 *
 * Drop this single file into any WordPress plugin and instantiate it.
 * Notifications from the Cloudflare Worker API are shown as dismissible
 * WordPress admin notices. Multiple plugins can include this file safely.
 *
 * Usage in your plugin:
 *
 *   require_once __DIR__ . '/lib/NotificationClient.php';
 *
 *   $cfn = new \CfNotifications\AdminNotice([
 *       'api_base_url'  => 'https://your-worker.workers.dev',
 *       'channel'       => 'my-plugin-channel',
 *       'notice_id'     => 'my_plugin',           // MUST be unique per plugin
 *       'notice_types'  => ['info', 'success', 'warning', 'error'],
 *       'capability'    => 'manage_options',
 *       'cache_ttl'     => 60,                    // seconds
 *   ]);
 *   $cfn->register();
 */

declare( strict_types = 1 );

namespace CfNotifications;

defined( 'ABSPATH' ) || exit;

if ( class_exists( AdminNotice::class ) ) {
    return;
}

class AdminNotice {

    private const VERSION        = '1.0.0';
    private const ALLOWED_TYPES  = [ 'info', 'success', 'warning', 'error' ];
    private const MAX_DISMISSED  = 200; // cap stored dismissed IDs per instance

    /** @var array<string,mixed> */
    private array $config;

    // Identifiers scoped to this instance
    private string $noticeId;
    private string $transientKey;
    private string $userMetaKey;
    private string $ajaxDismissAction;
    private string $nonceAction;

    /**
     * @param array{
     *   api_base_url:  string,
     *   channel:       string|string[],  // one channel or an array of channels
     *   notice_id:     string,
     *   notice_types?: string[],
     *   capability?:   string,
     *   cache_ttl?:    int,
     * } $config
     */
    public function __construct( array $config ) {
        if ( empty( $config['api_base_url'] ) || empty( $config['channel'] ) || empty( $config['notice_id'] ) ) {
            _doing_it_wrong( __METHOD__, 'CfNotifications\AdminNotice requires api_base_url, channel, and notice_id.', self::VERSION );
        }

        // Normalise channel to an array
        if ( is_string( $config['channel'] ) ) {
            $config['channel'] = [ $config['channel'] ];
        }

        $defaults = [
            'notice_types' => self::ALLOWED_TYPES,
            'capability'   => 'manage_options',
            'cache_ttl'    => 60,
        ];

        $merged = array_merge( $defaults, $config );

        // Validate notice_types: only allow known values to avoid silent misconfig
        $merged['notice_types'] = array_values(
            array_intersect( (array) $merged['notice_types'], self::ALLOWED_TYPES )
        );
        if ( empty( $merged['notice_types'] ) ) {
            $merged['notice_types'] = self::ALLOWED_TYPES;
        }

        $this->config = $merged;

        $id = sanitize_key( $this->config['notice_id'] );

        // Transient key includes a hash of all channel names so changing
        // the channel list automatically busts the cache.
        $channelHash = substr( md5( implode( ',', $this->config['channel'] ) ), 0, 8 );

        // Use md5 of the full key to guarantee it never exceeds 172 chars
        // (WordPress silently truncates longer transient keys, breaking the cache).
        $rawKey = 'cfn_data_' . $id . '_' . $channelHash;
        $this->transientKey = strlen( $rawKey ) > 172
            ? 'cfn_' . md5( $rawKey )
            : $rawKey;

        // Prefix all internal keys with the notice_id to isolate instances.
        $this->noticeId          = 'cfn_' . $id;
        $this->userMetaKey       = 'cfn_dismissed_' . $id;
        $this->ajaxDismissAction = 'cfn_dismiss_' . $id;
        $this->nonceAction       = 'cfn_nonce_' . $id;
    }

    /**
     * Hook into WordPress. Call once during your plugin bootstrap.
     */
    public function register(): void {
        add_action( 'admin_notices',         [ $this, 'renderAdminNotices' ] );
        add_action( 'admin_enqueue_scripts', [ $this, 'enqueueAssets' ] );
        add_action( 'admin_footer',          [ $this, 'printDismissScript' ] );
        add_action( 'wp_ajax_' . $this->ajaxDismissAction, [ $this, 'ajaxDismiss' ] );
    }

    // ─── Admin Notices ─────────────────────────────────────────────────────────

    public function renderAdminNotices(): void {
        if ( ! current_user_can( $this->config['capability'] ) ) {
            return;
        }

        $result      = $this->fetchNotifications();
        $noticeTypes = $this->config['notice_types']; // already validated in constructor
        $dismissed   = (array) ( get_user_meta( get_current_user_id(), $this->userMetaKey, true ) ?: [] );

        if ( ! $result['success'] || empty( $result['notifications'] ) ) {
            return;
        }

        // Collect current notification IDs to prune stale dismissed entries
        $currentIds = array_column( $result['notifications'], 'id' );

        $printed = false;

        foreach ( $result['notifications'] as $notif ) {
            $type = $notif['type'] ?? 'info';
            $id   = $notif['id']   ?? '';

            if ( ! in_array( $type, $noticeTypes, true ) ) {
                continue;
            }
            if ( in_array( $id, $dismissed, true ) ) {
                continue;
            }
            // Cross-instance deduplication: skip if another plugin instance
            // already printed this notification ID on this page load.
            if ( self::isAlreadyPrinted( $id ) ) {
                continue;
            }
            self::markPrinted( $id );

            $wp_class = match ( $type ) {
                'success' => 'notice-success',
                'warning' => 'notice-warning',
                'error'   => 'notice-error',
                default   => 'notice-info',
            };

            echo '<div class="notice ' . esc_attr( $wp_class ) . ' is-dismissible cfn-notice"'
                . ' data-cfn-id="' . esc_attr( $id ) . '"'
                . ' data-cfn-instance="' . esc_attr( $this->noticeId ) . '">';
            echo '<p>';
            echo '<strong>' . esc_html( $notif['title'] ?? '' ) . '</strong>';
            // Body may contain HTML (e.g. from the WYSIWYG editor); use wp_kses_post
            // to allow safe formatting tags while stripping scripts/iframes/etc.
            echo ' — ' . wp_kses_post( $notif['body'] ?? '' );

            // Validate createdAt is a positive integer before using it
            $createdAt = isset( $notif['createdAt'] ) ? intval( $notif['createdAt'] ) : 0;
            if ( $createdAt > 0 ) {
                $timestamp = (int) ( $createdAt / 1000 );
                echo ' <small style="color:#999">(' . esc_html( human_time_diff( $timestamp, time() ) . ' ago' ) . ')</small>';
            }

            echo '</p>';
            echo '</div>';

            $printed = true;
        }

        // Prune dismissed IDs that no longer exist in the API response,
        // preventing unbounded growth of the user_meta array over time.
        if ( $printed ) {
            $this->pruneDismissed( $dismissed, $currentIds );
            self::$pendingDismissScript[ $this->noticeId ] = [
                'nonce'    => wp_create_nonce( $this->nonceAction ),
                'action'   => $this->ajaxDismissAction,
                'instance' => $this->noticeId,
            ];
        }
    }

    // ─── Dismiss Script (footer) ────────────────────────────────────────────────

    /**
     * Script is printed in admin_footer (not inline in admin_notices) to keep
     * HTML structure valid. One script tag handles all instances per page load.
     *
     * @var array<string, array{nonce:string, action:string, instance:string}>
     */
    private static array $pendingDismissScript = [];

    public function printDismissScript(): void {
        if ( empty( self::$pendingDismissScript ) || self::$dismissScriptPrinted ) {
            return;
        }
        self::$dismissScriptPrinted = true;

        $instances = wp_json_encode( array_values( self::$pendingDismissScript ) );
        ?>
        <script>
        (function() {
            var instances = <?php echo $instances; // already encoded, safe to echo directly ?>;

            instances.forEach(function(cfg) {
                document.querySelectorAll('.cfn-notice[data-cfn-instance="' + cfg.instance + '"]')
                    .forEach(function(el) {
                        el.addEventListener('click', function(e) {
                            if (!e.target.classList.contains('notice-dismiss')) return;

                            var id = el.dataset.cfnId;
                            if (!id) return;

                            fetch(ajaxurl, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                                body: 'action=' + encodeURIComponent(cfg.action)
                                    + '&_wpnonce=' + encodeURIComponent(cfg.nonce)
                                    + '&notification_id=' + encodeURIComponent(id),
                            });
                        });
                    });
            });
        })();
        </script>
        <?php
    }

    /** @var bool */
    private static bool $dismissScriptPrinted = false;

    // ─── AJAX: Dismiss ─────────────────────────────────────────────────────────

    public function ajaxDismiss(): void {
        check_ajax_referer( $this->nonceAction );

        if ( ! current_user_can( $this->config['capability'] ) ) {
            wp_send_json_error( [ 'message' => 'Unauthorized' ], 403 );
        }

        $id        = sanitize_text_field( $_POST['notification_id'] ?? '' );
        $userId    = get_current_user_id();
        $dismissed = (array) ( get_user_meta( $userId, $this->userMetaKey, true ) ?: [] );

        if ( $id && ! in_array( $id, $dismissed, true ) ) {
            $dismissed[] = $id;

            // Cap the dismissed list to avoid unbounded user_meta growth
            if ( count( $dismissed ) > self::MAX_DISMISSED ) {
                $dismissed = array_slice( $dismissed, -self::MAX_DISMISSED );
            }

            update_user_meta( $userId, $this->userMetaKey, $dismissed );
        }

        wp_send_json_success();
    }

    // ─── Assets ────────────────────────────────────────────────────────────────

    public function enqueueAssets(): void {
        // Scope the CSS handle to this instance to prevent collisions between
        // plugins that embed different versions of this library.
        $handle = 'cfn-shared-' . $this->noticeId;
        if ( wp_style_is( $handle, 'registered' ) ) {
            return;
        }
        wp_register_style( $handle, false, [ 'wp-admin' ] );
        wp_add_inline_style( $handle, '
            .cfn-notice p { margin: 0.5em 0; }
            .cfn-notice small { font-size: 11px; }
        ' );
        wp_enqueue_style( $handle );
    }

    // ─── API ───────────────────────────────────────────────────────────────────

    /**
     * Fetch notifications from all configured channels, merge and sort by
     * createdAt descending, then cache the combined result.
     *
     * @return array{success: bool, notifications: array, meta: array, error: string}
     */
    public function fetchNotifications( bool $force = false ): array {
        if ( ! $force ) {
            $cached = get_transient( $this->transientKey );
            if ( false !== $cached ) {
                return $cached;
            }
        }

        $base     = rtrim( $this->config['api_base_url'], '/' );
        $channels = (array) $this->config['channel'];
        $args     = [
            'timeout'    => 10,
            'user-agent' => 'WordPress/CfNotifications-' . self::VERSION,
        ];

        $all    = [];
        $errors = [];

        foreach ( $channels as $channel ) {
            $url      = "{$base}/notifications/" . rawurlencode( $channel ) . '?limit=50&order=desc';
            $response = wp_remote_get( $url, $args );

            if ( is_wp_error( $response ) ) {
                $errors[] = "[{$channel}] " . $response->get_error_message();
                continue;
            }

            $code = wp_remote_retrieve_response_code( $response );
            $json = json_decode( wp_remote_retrieve_body( $response ), true );

            if ( $code !== 200 || empty( $json['success'] ) ) {
                $errors[] = "[{$channel}] " . ( $json['error']['message'] ?? "HTTP {$code}" );
                continue;
            }

            foreach ( $json['data'] ?? [] as $notif ) {
                $all[] = $notif;
            }
        }

        if ( empty( $all ) && ! empty( $errors ) ) {
            return [ 'success' => false, 'notifications' => [], 'meta' => [], 'error' => implode( '; ', $errors ) ];
        }

        // Sort merged results by createdAt descending (newest first)
        usort( $all, fn( $a, $b ) => ( $b['createdAt'] ?? 0 ) <=> ( $a['createdAt'] ?? 0 ) );

        $result = [
            'success'       => true,
            'notifications' => $all,
            'meta'          => [ 'count' => count( $all ), 'channels' => $channels ],
            'error'         => ! empty( $errors ) ? implode( '; ', $errors ) : '',
        ];

        set_transient( $this->transientKey, $result, (int) $this->config['cache_ttl'] );

        return $result;
    }

    /** Invalidate the cached response for this instance. */
    public function clearCache(): void {
        delete_transient( $this->transientKey );
    }

    // ─── Helpers ───────────────────────────────────────────────────────────────

    /**
     * Remove dismissed IDs that no longer appear in the current API response.
     * Prevents unbounded growth of the user_meta record over time.
     *
     * @param string[] $dismissed   Currently stored dismissed IDs.
     * @param string[] $currentIds  IDs present in the latest API response.
     */
    private function pruneDismissed( array $dismissed, array $currentIds ): void {
        if ( empty( $dismissed ) || empty( $currentIds ) ) {
            return;
        }
        $pruned = array_values( array_intersect( $dismissed, $currentIds ) );
        if ( count( $pruned ) !== count( $dismissed ) ) {
            update_user_meta( get_current_user_id(), $this->userMetaKey, $pruned );
        }
    }

    // ─── Cross-instance deduplication (static, shared across all instances) ───

    /** @var array<string,true> */
    private static array $printedIds = [];

    private static function isAlreadyPrinted( string $id ): bool {
        return isset( self::$printedIds[ $id ] );
    }

    private static function markPrinted( string $id ): void {
        self::$printedIds[ $id ] = true;
    }
}
