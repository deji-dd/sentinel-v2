import {
	closeDatabase,
	ensureCapitalOperator,
	ensureTargetGuildConfigs,
	recordBootAlert,
} from "@sentinel/database";
import { closeAllQueues, raceWithTimeout } from "@sentinel/queue";
import { captureException, flushSentry, initSentry } from "@sentinel/sentry";
import { assertCryptoEnvConfigured } from "@sentinel/torn-api";

import { app } from "./src/app";
import { env } from "./src/config/env";
import { startApiEventWorker } from "./src/lib/api-event-worker";
import { subversiveDibsManager } from "./src/lib/dibs-manager";
import { logger } from "./src/lib/logger";

// Error reporting over the Sentry protocol (GlitchTip-compatible);
// completely inert unless SENTRY_DSN is set.
initSentry("api");

// Fail at boot, not silently at runtime, when the crypto env is missing:
// without ENCRYPTION_KEY every stored-key pool decrypts to empty, and
// without API_KEY_HASH_PEPPER enrolment hashes match no lookup.
try {
	assertCryptoEnvConfigured();
} catch (err) {
	logger.error("Refusing to start with invalid crypto configuration:", err);
	process.exit(1);
}

await ensureTargetGuildConfigs();
// The live operator represents the owner's character; link its Torn id so fees
// and owner deposits land on an investor the portfolio view can resolve.
await ensureCapitalOperator("live", { tornId: env.OWNER_TORN_ID });
await recordBootAlert("api");

// The dibs board is held in RAM for the 1-second evaluation loop, so restore the
// persisted board — claims included — before the scheduler's first war snapshot
// arrives. Without this a redeploy released every held dibs, and the channel
// sweep then deleted those members' callouts as orphans.
await subversiveDibsManager.hydrateFromStore();

const apiEventWorker = startApiEventWorker();

app.listen(env.PORT, () => {
	logger.info(
		`Server running at http://${app.server?.hostname}:${app.server?.port}`,
	);
	logger.info(
		`Swagger Documentation available at http://${app.server?.hostname}:${app.server?.port}/swagger`,
	);
});

let shuttingDown = false;
const shutdown = async (signal: string) => {
	// Re-entrancy guard (mirrors bot/worker): a second signal — or a
	// signal racing the first — must not re-run the flush/close sequence.
	if (shuttingDown) {
		// Second signal: the operator wants out now (e.g. a hung flush).
		// Exit immediately rather than ignoring it until SIGKILL.
		logger.warn("Second shutdown signal received; exiting immediately.");
		process.exit(1);
	}
	shuttingDown = true;
	logger.info(`Received ${signal}. Gracefully stopping server...`);
	// Stop accepting traffic FIRST: requests handled during the flush
	// below would mutate the dibs board after its final persist and
	// those mutations would be lost at process.exit.
	app.stop();

	// A Redis/DB outage must not turn a redeploy's SIGTERM into a hang:
	// cap each shutdown step so the container can always exit and be
	// replaced. The steps are sequenced, each with its own cap — a slow
	// flush must not starve the queue closes of their budget, and
	// `closeDatabase()` (sql.end()) must not start until the flush and
	// the consumers have settled, or it would cut their in-flight
	// writes off mid-flight. (Array order inside `Promise.allSettled`
	// does not sequence anything: the closes in a batch still run
	// concurrently, which is why the DB close is its own step, last —
	// mirrors the worker's shutdown.)
	//
	// 1. Flush the dibs board: a redeploy sends SIGTERM and writes are
	//    coalesced, so the last few seconds of claims would otherwise
	//    be lost.
	try {
		await raceWithTimeout(subversiveDibsManager.flushPersist(), 5_000);
	} catch (err) {
		logger.warn("Failed to persist dibs board during shutdown:", err);
	}

	// 2. Consumers and producer queues.
	try {
		await raceWithTimeout(
			Promise.allSettled([apiEventWorker.close(), closeAllQueues()]),
			5_000,
		);
	} catch (err) {
		logger.warn("Failed to close queue workers cleanly:", err);
	}

	// 2b. Flush once more: in-flight handlers that were running during
	// step 1 (app.stop() stops new traffic, not continuations) may have
	// mutated the board after the first flush snapshot. The flush is
	// idempotent and cheap when nothing changed; this closes the
	// post-flush mutation window (modulo a step genuinely timing out
	// above, which raceWithTimeout now logs).
	try {
		await raceWithTimeout(subversiveDibsManager.flushPersist(), 5_000);
	} catch (err) {
		logger.warn("Failed to persist dibs board on second flush:", err);
	}

	// 3. Database, last.
	try {
		await raceWithTimeout(closeDatabase(), 5_000);
	} catch (err) {
		logger.warn("Failed to close database cleanly:", err);
	}

	await flushSentry();
	process.exit(0);
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("unhandledRejection", (reason) => {
	logger.error("Unhandled Promise Rejection in API:", reason);
	captureException(reason);
});
process.on("uncaughtException", (error) => {
	logger.error("Uncaught Exception in API:", error);
	captureException(error);
});

export type { App } from "./src/app";
