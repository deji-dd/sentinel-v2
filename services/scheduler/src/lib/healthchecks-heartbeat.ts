import { Logger } from "@sentinel/utils";

const logger = new Logger("Scheduler", "HealthchecksHeartbeat");

/** Expected gap between success pings; matches the check's 1-minute period. */
export const HEALTHCHECKS_PING_INTERVAL_MS = 60_000;

const HEALTHCHECKS_PING_TIMEOUT_MS = 10_000;

export type HealthchecksHeartbeatOptions = {
	/**
	 * Full Healthchecks ping URL (`https://hc-ping.com/<uuid>` or the
	 * slug form). Treated as a secret: it is never logged. Missing/blank
	 * disables the heartbeat entirely (local dev and tests stay inert).
	 */
	pingUrl?: string | null;
	/** Same predicate as the scheduler `/health` degraded check. */
	isDegraded: () => boolean;
	/** Override for tests; defaults to {@link HEALTHCHECKS_PING_INTERVAL_MS}. */
	intervalMs?: number;
	/** Per-ping abort timeout; defaults to 10s. */
	requestTimeoutMs?: number;
	/** Override for tests; defaults to the global `fetch`. */
	fetchImpl?: typeof fetch;
};

export type HealthchecksHeartbeat = {
	stop: () => void;
	/** Sends one success ping if healthy; resolves false when skipped/failed. */
	pingNow: () => Promise<boolean>;
};

/**
 * Starts the external dead-man heartbeat (SPOF §7.2 step 1): pings
 * Healthchecks every minute, but only while the scheduler reports
 * healthy. A degraded scheduler sends nothing, so the check goes down
 * once its grace window passes — covering scheduler death, a wedged
 * event loop, a crash-loop, and host loss alike. Transient runner
 * failures that clear inside the grace window never alert.
 *
 * Returns null when disabled (no URL) or misconfigured (invalid URL);
 * a bad heartbeat must never take the scheduler itself down.
 */
export function startHealthchecksHeartbeat(
	options: HealthchecksHeartbeatOptions,
): HealthchecksHeartbeat | null {
	const pingUrl = options.pingUrl?.trim();
	if (!pingUrl) return null;

	try {
		const parsed = new URL(pingUrl);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new Error(`unsupported protocol ${parsed.protocol}`);
		}
	} catch (err) {
		logger.error(
			"HEALTHCHECKS_PING_URL is not a valid http(s) URL; heartbeat disabled:",
			err,
		);
		return null;
	}

	const intervalMs =
		options.intervalMs !== undefined &&
		Number.isFinite(options.intervalMs) &&
		options.intervalMs > 0
			? options.intervalMs
			: HEALTHCHECKS_PING_INTERVAL_MS;
	const requestTimeoutMs =
		options.requestTimeoutMs !== undefined &&
		Number.isFinite(options.requestTimeoutMs) &&
		options.requestTimeoutMs > 0
			? options.requestTimeoutMs
			: HEALTHCHECKS_PING_TIMEOUT_MS;
	const fetchImpl = options.fetchImpl ?? fetch;

	let stopped = false;
	let inFlight: Promise<boolean> | null = null;
	let activeController: AbortController | null = null;

	const pingNow = (): Promise<boolean> => {
		if (stopped) return Promise.resolve(false);
		if (inFlight) return inFlight;
		if (options.isDegraded()) {
			logger.debug("Skipping Healthchecks ping: scheduler health is degraded.");
			return Promise.resolve(false);
		}

		inFlight = (async (): Promise<boolean> => {
			const controller = new AbortController();
			activeController = controller;
			const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
			try {
				const response = await fetchImpl(pingUrl, {
					signal: controller.signal,
				});
				if (!response.ok) {
					if (!stopped) {
						logger.warn(
							`Healthchecks ping failed with HTTP ${response.status}.`,
						);
					}
					return false;
				}
				logger.debug("Healthchecks ping sent.");
				return true;
			} catch (err) {
				// A failed ping never throws: the next interval retries,
				// and absence of pings is itself the failure signal.
				if (!stopped) {
					logger.warn("Failed to ping Healthchecks:", err);
				}
				return false;
			} finally {
				clearTimeout(timeout);
				if (activeController === controller) activeController = null;
				inFlight = null;
			}
		})();
		return inFlight;
	};

	const timer = setInterval(() => {
		void pingNow();
	}, intervalMs);
	timer.unref?.();

	logger.info(
		`Healthchecks heartbeat enabled (success ping every ${
			intervalMs < 1000
				? `${intervalMs}ms`
				: `${Math.round(intervalMs / 1000)}s`
		} while healthy).`,
	);
	// Ping immediately so a redeploy clears a stale "down" promptly
	// instead of waiting out the first interval.
	void pingNow();

	return {
		pingNow,
		stop: () => {
			stopped = true;
			clearInterval(timer);
			activeController?.abort();
		},
	};
}
