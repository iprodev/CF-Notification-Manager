<?php
/**
 * CF Notifications — Embeddable WordPress admin notices (v2)
 *
 * Drop this single file into any plugin. Notifications from the Notification
 * Manager API are shown as dismissible admin notices. Several plugins can
 * include this file; the first copy loaded is used.
 *
 * v2 syncs all configured channels with ONE request to /feed, stores the result
 * (and the feed cursor) in a non-autoloaded option, and only syncs again after
 * `sync_interval` seconds (default 10 minutes). When the API is unreachable it
 * backs off (5 min → 1 h) instead of slowing down every admin page.
 *
 * Usage in your plugin:
 *
 *   require_once __DIR__ . '/lib/NotificationClient.php';
 *
 *   $cfn = new \CfNotifications\AdminNotice([
 *       'api_base_url'  => 'https://your-worker.workers.dev',
 *       'channel'       => ['my-plugin', 'my-plugin-updates'], // one name or a list
 *       'notice_id'     => 'my_plugin',                        // MUST be unique per plugin
 *       'notice_types'  => ['info', 'success', 'warning', 'error'],
 *       'capability'    => 'manage_options',
 *       'sync_interval' => 600,                                // seconds
 *       'max_notices'   => 5,
 *       // Only for private channels: a key with just the "read" scope (never a
 *       // publish/manage key or the master key — plugin files are readable by others).
 *       'api_key'       => 'nmk_…',
 *   ]);
 *   $cfn->register();
 *
 *   // On plugin uninstall:
 *   $cfn->uninstall();
 *
 * Requires PHP 7.4+ and WordPress 5.0+.
 */

declare( strict_types = 1 );

namespace CfNotifications;

defined( 'ABSPATH' ) || exit;

if ( class_exists( AdminNotice::class ) ) {
	return;
}

class AdminNotice {

	public const VERSION = '2.1.0';

	private const ALLOWED_TYPES  = [ 'info', 'success', 'warning', 'error' ];
	private const MAX_DISMISSED  = 200;
	private const MIN_INTERVAL   = 60;
	private const MAX_BACKOFF    = 3600;
	private const LOCK_SECONDS   = 30;
	private const MAX_PAGES      = 5;

	/** @var array<string,mixed> */
	private $config;
	/** @var string[] */
	private $channels;
	/** @var string */
	private $noticeId;
	/** @var string */
	private $stateOption;
	/** @var string */
	private $lockKey;
	/** @var string */
	private $userMetaKey;
	/** @var string */
	private $ajaxDismissAction;
	/** @var string */
	private $nonceAction;

	/** @var array<string, array{nonce:string, action:string, instance:string}> */
	private static $pendingDismissScript = [];
	/** @var bool */
	private static $dismissScriptPrinted = false;
	/** @var array<string,true> */
	private static $printedIds = [];

	/**
	 * @param array<string,mixed> $config See the file header.
	 */
	public function __construct( array $config ) {
		if ( empty( $config['api_base_url'] ) || empty( $config['channel'] ) || empty( $config['notice_id'] ) ) {
			_doing_it_wrong( __METHOD__, 'CfNotifications\AdminNotice requires api_base_url, channel and notice_id.', self::VERSION );
		}

		$defaults = [
			'notice_types'  => self::ALLOWED_TYPES,
			'capability'    => 'manage_options',
			'sync_interval' => 600,
			'max_notices'   => 5,
			'timeout'       => 5,
			'api_key'       => '',
		];
		// v1 called the interval "cache_ttl".
		if ( isset( $config['cache_ttl'] ) && ! isset( $config['sync_interval'] ) ) {
			$config['sync_interval'] = $config['cache_ttl'];
		}
		$this->config = array_merge( $defaults, $config );

		$types                        = array_values( array_intersect( (array) $this->config['notice_types'], self::ALLOWED_TYPES ) );
		$this->config['notice_types'] = $types ? $types : self::ALLOWED_TYPES;
		$this->config['sync_interval'] = max( self::MIN_INTERVAL, (int) $this->config['sync_interval'] );

		$channels = array_values( array_unique( array_filter( array_map( 'strval', (array) ( $config['channel'] ?? [] ) ) ) ) );
		sort( $channels );
		$this->channels = $channels;

		$id                      = sanitize_key( (string) ( $config['notice_id'] ?? '' ) );
		$this->noticeId          = 'cfn_' . $id;
		$this->stateOption       = 'cfn_state_' . $id;
		$this->lockKey           = 'cfn_lock_' . $id;
		$this->userMetaKey       = 'cfn_dismissed_' . $id;
		$this->ajaxDismissAction = 'cfn_dismiss_' . $id;
		$this->nonceAction       = 'cfn_nonce_' . $id;
	}

	/** Hooks into WordPress. Call once during your plugin bootstrap. */
	public function register(): void {
		add_action( 'admin_notices', [ $this, 'renderAdminNotices' ] );
		add_action( 'admin_enqueue_scripts', [ $this, 'enqueueAssets' ] );
		add_action( 'admin_footer', [ $this, 'printDismissScript' ] );
		add_action( 'wp_ajax_' . $this->ajaxDismissAction, [ $this, 'ajaxDismiss' ] );
	}

	// ─── Admin notices ─────────────────────────────────────────────────────────

	public function renderAdminNotices(): void {
		if ( ! current_user_can( $this->config['capability'] ) ) {
			return;
		}

		$state     = $this->maybeSync();
		$dismissed = $this->dismissedIds();
		$items     = $this->activeItems( $state );
		$shown     = 0;

		foreach ( $items as $notif ) {
			$id   = (string) ( $notif['id'] ?? '' );
			$type = (string) ( $notif['type'] ?? 'info' );
			if ( $id === '' || ! in_array( $type, $this->config['notice_types'], true ) ) {
				continue;
			}
			if ( in_array( $id, $dismissed, true ) || isset( self::$printedIds[ $id ] ) ) {
				continue;
			}
			if ( $shown >= (int) $this->config['max_notices'] ) {
				break;
			}
			self::$printedIds[ $id ] = true;
			$shown++;
			$this->printNotice( $notif, $type, $id );
		}

		// Prune only after a successful sync, so an outage never resurrects dismissed notices.
		if ( (int) $state['last_sync'] > 0 && $state['last_error'] === '' ) {
			$this->pruneDismissed( $dismissed, array_column( $items, 'id' ) );
		}

		if ( $shown > 0 ) {
			self::$pendingDismissScript[ $this->noticeId ] = [
				'nonce'    => wp_create_nonce( $this->nonceAction ),
				'action'   => $this->ajaxDismissAction,
				'instance' => $this->noticeId,
			];
		}
	}

	/** @param array<string,mixed> $notif */
	private function printNotice( array $notif, string $type, string $id ): void {
		$classes = [
			'success' => 'notice-success',
			'warning' => 'notice-warning',
			'error'   => 'notice-error',
		];
		$wpClass = $classes[ $type ] ?? 'notice-info';

		echo '<div class="notice ' . esc_attr( $wpClass ) . ' is-dismissible cfn-notice"'
			. ' data-cfn-id="' . esc_attr( $id ) . '"'
			. ' data-cfn-instance="' . esc_attr( $this->noticeId ) . '">';
		echo '<p dir="auto"><strong>' . esc_html( (string) ( $notif['title'] ?? '' ) ) . '</strong>';
		// The server already sanitizes HTML; wp_kses_post is a second layer.
		echo ' — ' . wp_kses_post( (string) ( $notif['body'] ?? '' ) );
		if ( ! empty( $notif['url'] ) ) {
			echo ' <a href="' . esc_url( (string) $notif['url'] ) . '" target="_blank" rel="noopener noreferrer">' . esc_html__( 'Open', 'default' ) . ' ↗</a>';
		}
		$createdAt = (int) ( $notif['createdAt'] ?? 0 );
		if ( $createdAt > 0 ) {
			echo ' <small style="color:#787c82">(' . esc_html( sprintf( '%s ago', human_time_diff( (int) ( $createdAt / 1000 ), time() ) ) ) . ')</small>';
		}
		echo '</p></div>';
	}

	// ─── Dismiss ───────────────────────────────────────────────────────────────

	/** Prints one script for all instances in the admin footer. */
	public function printDismissScript(): void {
		if ( empty( self::$pendingDismissScript ) || self::$dismissScriptPrinted ) {
			return;
		}
		self::$dismissScriptPrinted = true;
		$instances                  = wp_json_encode( array_values( self::$pendingDismissScript ) );
		?>
		<script>
		(function () {
			var instances = <?php echo $instances; // phpcs:ignore WordPress.Security.EscapeOutput -- JSON from wp_json_encode ?>;
			instances.forEach(function (cfg) {
				document.querySelectorAll('.cfn-notice[data-cfn-instance="' + cfg.instance + '"]').forEach(function (el) {
					el.addEventListener('click', function (e) {
						if (!e.target.closest || !e.target.closest('.notice-dismiss')) return;
						var id = el.dataset.cfnId;
						if (!id) return;
						fetch(ajaxurl, {
							method: 'POST',
							credentials: 'same-origin',
							headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
							body: 'action=' + encodeURIComponent(cfg.action)
								+ '&_wpnonce=' + encodeURIComponent(cfg.nonce)
								+ '&notification_id=' + encodeURIComponent(id)
						});
					});
				});
			});
		})();
		</script>
		<?php
	}

	public function ajaxDismiss(): void {
		check_ajax_referer( $this->nonceAction );
		if ( ! current_user_can( $this->config['capability'] ) ) {
			wp_send_json_error( [ 'message' => 'Unauthorized' ], 403 );
		}
		$id        = sanitize_text_field( wp_unslash( (string) ( $_POST['notification_id'] ?? '' ) ) ); // phpcs:ignore WordPress.Security.NonceVerification -- checked above
		$dismissed = $this->dismissedIds();
		if ( $id !== '' && ! in_array( $id, $dismissed, true ) ) {
			$dismissed[] = $id;
			if ( count( $dismissed ) > self::MAX_DISMISSED ) {
				$dismissed = array_slice( $dismissed, -self::MAX_DISMISSED );
			}
			update_user_meta( get_current_user_id(), $this->userMetaKey, $dismissed );
		}
		wp_send_json_success();
	}

	public function enqueueAssets(): void {
		$handle = 'cfn-shared-' . $this->noticeId;
		if ( wp_style_is( $handle, 'registered' ) ) {
			return;
		}
		wp_register_style( $handle, false, [], self::VERSION );
		wp_add_inline_style( $handle, '.cfn-notice p{margin:.5em 0}.cfn-notice small{font-size:11px}' );
		wp_enqueue_style( $handle );
	}

	// ─── Sync ──────────────────────────────────────────────────────────────────

	/**
	 * Returns the stored state, syncing first when the interval has passed.
	 *
	 * @return array<string,mixed>
	 */
	public function maybeSync( bool $force = false ): array {
		$state = $this->loadState();
		if ( ! $force && time() < (int) $state['next_sync'] ) {
			return $state;
		}
		if ( $this->channels === [] || get_transient( $this->lockKey ) ) {
			return $state;
		}
		set_transient( $this->lockKey, 1, self::LOCK_SECONDS );

		try {
			$state = $this->sync( $state );
		} finally {
			delete_transient( $this->lockKey );
		}
		update_option( $this->stateOption, $state, false );
		return $state;
	}

	/**
	 * @param array<string,mixed> $state
	 * @return array<string,mixed>
	 */
	private function sync( array $state ): array {
		$base = rtrim( (string) $this->config['api_base_url'], '/' );
		$args = [
			'timeout'    => (int) $this->config['timeout'],
			'user-agent' => 'WordPress/CfNotifications-' . self::VERSION,
			'headers'    => [ 'Accept' => 'application/json' ],
		];
		if ( (string) $this->config['api_key'] !== '' ) {
			$args['headers']['Authorization'] = 'Bearer ' . (string) $this->config['api_key'];
		}

		for ( $page = 0; $page < self::MAX_PAGES; $page++ ) {
			$query = [ 'channels' => implode( ',', $this->channels ), 'limit' => 100 ];
			if ( $state['cursor'] !== null && $state['cursor'] !== '' ) {
				$query['since'] = $state['cursor'];
			}
			$response = wp_remote_get( $base . '/feed?' . http_build_query( $query ), $args );

			$error      = null;
			$retryAfter = 0;
			$json       = null;
			if ( is_wp_error( $response ) ) {
				$error = $response->get_error_message();
			} else {
				$code       = (int) wp_remote_retrieve_response_code( $response );
				$retryAfter = (int) wp_remote_retrieve_header( $response, 'retry-after' );
				$json       = json_decode( (string) wp_remote_retrieve_body( $response ), true );
				if ( $code !== 200 || ! is_array( $json ) || empty( $json['success'] ) ) {
					$error = is_array( $json ) && isset( $json['error']['message'] ) ? (string) $json['error']['message'] : "HTTP {$code}";
				}
			}

			if ( $error !== null ) {
				$state['failures']   = (int) $state['failures'] + 1;
				$backoff             = min( 300 * ( 2 ** ( $state['failures'] - 1 ) ), self::MAX_BACKOFF );
				$state['next_sync']  = time() + max( $backoff, $retryAfter );
				$state['last_error'] = $error;
				return $state;
			}

			$state = $this->apply( $state, $json['data'] ?? [], $json['meta'] ?? [] );
			if ( empty( $json['meta']['hasMore'] ) ) {
				break;
			}
		}

		$pollAfter           = (int) ( $json['meta']['pollAfter'] ?? 60 );
		$state['failures']   = 0;
		$state['last_error'] = '';
		$state['last_sync']  = time();
		$state['next_sync']  = time() + max( (int) $this->config['sync_interval'], $pollAfter );
		return $state;
	}

	/**
	 * Applies one /feed response: cleared channels (and channels the key cannot read, listed
	 * in meta.missing), then deletions, then new or edited items.
	 *
	 * @param array<string,mixed> $state
	 * @param array<string,mixed> $data
	 * @param array<string,mixed> $meta
	 * @return array<string,mixed>
	 */
	private function apply( array $state, array $data, array $meta ): array {
		$items = ( $state['cursor'] === null || ! empty( $meta['reset'] ) ) ? [] : (array) $state['items'];

		$gone = [];
		foreach ( (array) ( $data['cleared'] ?? [] ) as $c ) {
			$gone[ (string) ( $c['channel'] ?? '' ) ] = true;
		}
		foreach ( (array) ( $meta['missing'] ?? [] ) as $missing ) {
			$gone[ (string) $missing ] = true;
		}
		if ( $gone ) {
			foreach ( $items as $id => $n ) {
				if ( isset( $gone[ (string) ( $n['channel'] ?? '' ) ] ) ) {
					unset( $items[ $id ] );
				}
			}
		}
		foreach ( (array) ( $data['deleted'] ?? [] ) as $d ) {
			unset( $items[ (string) ( $d['id'] ?? '' ) ] );
		}
		foreach ( (array) ( $data['items'] ?? [] ) as $n ) {
			if ( ! isset( $n['id'] ) ) {
				continue;
			}
			// Keep only what is displayed, to keep the option small.
			$items[ (string) $n['id'] ] = array_intersect_key(
				$n,
				array_flip( [ 'id', 'channel', 'title', 'body', 'bodyText', 'type', 'url', 'createdAt', 'updatedAt', 'expiresAt' ] )
			);
		}

		$now = (int) floor( microtime( true ) * 1000 );
		foreach ( $items as $id => $n ) {
			if ( (int) ( $n['expiresAt'] ?? 0 ) <= $now ) {
				unset( $items[ $id ] );
			}
		}

		$state['items']  = $items;
		$state['cursor'] = isset( $meta['cursor'] ) ? (string) $meta['cursor'] : $state['cursor'];
		return $state;
	}

	/** @return array<string,mixed> */
	private function loadState(): array {
		$empty = [
			'version'    => 2,
			'channels'   => $this->channels,
			'cursor'     => null,
			'items'      => [],
			'next_sync'  => 0,
			'failures'   => 0,
			'last_sync'  => 0,
			'last_error' => '',
		];
		$state = get_option( $this->stateOption );
		if ( ! is_array( $state ) || ( $state['channels'] ?? null ) !== $this->channels ) {
			return $empty;
		}
		return array_merge( $empty, $state );
	}

	/**
	 * @param array<string,mixed> $state
	 * @return array<int, array<string,mixed>> active notifications, newest first
	 */
	private function activeItems( array $state ): array {
		$now   = (int) floor( microtime( true ) * 1000 );
		$items = array_values(
			array_filter(
				(array) $state['items'],
				function ( $n ) use ( $now ) {
					return (int) ( $n['expiresAt'] ?? 0 ) > $now;
				}
			)
		);
		usort(
			$items,
			function ( $a, $b ) {
				return ( $b['createdAt'] ?? 0 ) <=> ( $a['createdAt'] ?? 0 );
			}
		);
		return $items;
	}

	// ─── Public helpers ────────────────────────────────────────────────────────

	/**
	 * v1-compatible accessor. Returns the stored notifications (syncing first if due, or now with $force).
	 *
	 * @return array{success: bool, notifications: array, meta: array, error: string}
	 */
	public function fetchNotifications( bool $force = false ): array {
		$state = $this->maybeSync( $force );
		$items = $this->activeItems( $state );
		return [
			'success'       => $state['last_error'] === '' || $items !== [],
			'notifications' => $items,
			'meta'          => [
				'count'     => count( $items ),
				'channels'  => $this->channels,
				'last_sync' => (int) $state['last_sync'],
				'next_sync' => (int) $state['next_sync'],
			],
			'error'         => (string) $state['last_error'],
		];
	}

	/** Forces the next page load to sync. */
	public function clearCache(): void {
		$state = $this->loadState();
		$state['next_sync'] = 0;
		update_option( $this->stateOption, $state, false );
	}

	/** Removes everything this instance stored. Call from your plugin's uninstall routine. */
	public function uninstall(): void {
		delete_option( $this->stateOption );
		delete_transient( $this->lockKey );
		delete_metadata( 'user', 0, $this->userMetaKey, '', true );
	}

	// ─── Internals ─────────────────────────────────────────────────────────────

	/** @return string[] */
	private function dismissedIds(): array {
		$value = get_user_meta( get_current_user_id(), $this->userMetaKey, true );
		return is_array( $value ) ? array_values( array_map( 'strval', $value ) ) : [];
	}

	/**
	 * Forgets dismissed IDs that no longer exist. The stored state is the complete
	 * set of active notifications, so this never resurrects a dismissed notice.
	 *
	 * @param string[] $dismissed
	 * @param array<int, mixed> $currentIds
	 */
	private function pruneDismissed( array $dismissed, array $currentIds ): void {
		if ( $dismissed === [] ) {
			return;
		}
		$current = array_map( 'strval', $currentIds );
		$pruned  = array_values( array_intersect( $dismissed, $current ) );
		if ( count( $pruned ) !== count( $dismissed ) ) {
			update_user_meta( get_current_user_id(), $this->userMetaKey, $pruned );
		}
	}
}
