import { closeDatabase } from "@sentinel/database";
import {
	closeAllQueues,
	createHealthServer,
	createLaneWorker,
	ensureBullmqWorkerTier,
	FAST_QUEUE_NAME,
	getFastQueue,
	getRpcStats,
	getSchedulerEventQueue,
	getSlowQueue,
	getStandardQueue,
	getWorkerEventQueue,
	getWorkerRpcQueue,
	isSchedulerOriginJob,
	raceWithTimeout,
	SCHEDULER_EVENT_QUEUE_NAME,
	SLOW_QUEUE_NAME,
	STANDARD_QUEUE_NAME,
	WORKER_BULLMQ_TIERS,
	WORKER_EVENT_QUEUE_NAME,
	WORKER_RPC_QUEUE_NAME,
} from "@sentinel/queue";
import { captureException, flushSentry, initSentry } from "@sentinel/sentry";
import { assertCryptoEnvConfigured, tornApi } from "@sentinel/torn-api";
import { isOilRigEnabled, Logger } from "@sentinel/utils";

import { HANDLERS } from "./src/handlers.ts";
import { mercTargetManager } from "./src/handlers/subversive/contract.handler.ts";
import { runQueuedJobHandler } from "./src/job-processor.ts";
import {
	getBullmqSchedulerStatus,
	reconcileBullmqSchedulers,
	synthesizeBullmqWorkerStatuses,
} from "./src/lib/bullmq-schedulers";
import { startHealthchecksHeartbeat } from "./src/lib/healthchecks-heartbeat";
import { startSchedulerEventWorker } from "./src/lib/scheduler-event-worker";
import {
	getSubscriberHealth,
	isSubscriberHealthAttentionNeeded,
	isSubscriberHealthDegraded,
} from "./src/lib/subscriber-health";
import { ensureBattlestatsLedgerSubscription } from "./src/subscribers/personal/battlestats.ts";
import { ensureCompanySyncSubscription } from "./src/subscribers/personal/company.ts";
import { ensureCrimesLedgerSubscription } from "./src/subscribers/personal/crimes.ts";
import { ensureStocksLedgerSubscription } from "./src/subscribers/personal/stocks.ts";
import { ensureStockFillsSubscription } from "./src/subscribers/stocks/fills.ts";
import { ensureStockPaymentsSubscription } from "./src/subscribers/stocks/payments.ts";
import { startWorkerEventConsumer } from "./src/worker-events.ts";
import { startWorkerRpcConsumer } from "./src/worker-rpc.ts";
import {
	REGISTERED_WORKERS,
	startRegisteredWorkers,
} from "./src/workers/registry";

const logger = new Logger("Worker");

// Error reporting over the Sentry protocol (GlitchTip-compatible);
// completely inert unless SENTRY_DSN is set.
initSentry("worker");

// Fail at boot, not silently at runtime, when the crypto env is missing:
// without ENCRYPTION_KEY every stored-key pool decrypts to empty, and
// without API_KEY_HASH_PEPPER enrolment hashes match no lookup.
try {
	assertCryptoEnvConfigured();
} catch (err) {
	logger.error("Refusing to start with invalid crypto configuration:", err);
	process.exit(1);
}

// Unknown job names still fail loudly. Handler failures of
// scheduler-origin jobs are thrown (WP1/gate G1) so
// `waitUntilFinished` rejects and the queued executor can map it back
// to `JobResultError` — runner-origin jobs run with
// `attempts: 1`/`removeOnFail: true` (the runner owns retry/backoff),
// so BullMQ attempts/backoff and lane `failed` counts do not fire for
// them; those belong to the WP3 job-scheduler templates. One-off jobs
// still return a JobResult value for their fire-and-forget producers.
//
// Deadline semantics: the scheduler owns each cycle's timeout budget and
// forwards it as the envelope's absolute `deadlineAt` (its AbortSignal cannot
// cross Redis); runQueuedJobHandler arms a per-job AbortController from that
// deadline — or, when the envelope has none, derives it from the shared
// timeout map at `job.processedOn` (WP2/gate G2) — and passes the signal to
// the handler. Per-worker serialization is
// therefore scheduler-side *plus* cooperative: the runner awaits its race
// against the same deadline, and a handler that observes the signal stops
// instead of overlapping the next cycle. A handler that ignores the signal
// cannot be force-killed and may still overlap — it is reported as a deadline
// failure, and the runner's retry hold remains the backstop for that case.
// Cross-worker parallelism stays safe; lane concurrency bounds (fast 4 /
// standard 4 / slow 1) bound DB/key-pool pressure while keeping long
// sweeps from ever starving the fast loops. Tiered (adaptive) workers
// additionally carry a processor-side in-flight guard below: BullMQ
// creates the next iteration at pickup, so a cycle longer than its
// tier interval would otherwise overlap itself.
const tieredCyclesInFlight = new Set<string>();

const processScheduledJob: Parameters<typeof createLaneWorker>[0] = async (
	job,
) => {
	const handler = Object.hasOwn(HANDLERS, job.name)
		? HANDLERS[job.name]
		: undefined;
	if (!handler) {
		throw new Error(`No handler registered for job "${job.name}"`);
	}

	// Tier switching only applies to jobs from this worker's own tier
	// schedulers (`repeat:<worker>:tier:<secs>:<millis>`): runner jobs,
	// plain BullMQ jobs and force-run one-offs never trigger it, so
	// un-migrated workers are unaffected while the wave rolls out.
	const isTierJob =
		WORKER_BULLMQ_TIERS[job.name] !== undefined &&
		String(job.id).startsWith(`repeat:${job.name}:tier:`);
	if (isTierJob && tieredCyclesInFlight.has(job.name)) {
		logger.warn(
			`Skipping overlapping tiered cycle for '${job.name}' (previous cycle still running).`,
		);
		return { ok: true };
	}
	if (isTierJob) tieredCyclesInFlight.add(job.name);
	try {
		const result = await runQueuedJobHandler({
			name: job.name,
			deadlineAt: job.data.deadlineAt,
			processedOn: job.processedOn,
			// Empty on BullMQ job-scheduler templates (frozen data); fall
			// back to the per-tick job id so logs/Sentry stay per-iteration.
			correlationId: job.data.correlationId || String(job.id),
			schedulerOrigin: isSchedulerOriginJob(job),
			payload: job.data.payload,
			handler,
			onError: (error) => logger.error(`Handler "${job.name}" failed:`, error),
		});
		// Adaptive handlers return their desired next-run epoch; on a
		// tier job that becomes the tier switch (quantised up in the
		// queue package). Switch failures never fail the cycle itself.
		if (isTierJob && result.ok && typeof result.data === "number") {
			try {
				await ensureBullmqWorkerTier(
					job.name,
					Math.max(0, result.data - Date.now()),
				);
			} catch (err) {
				logger.warn(`Could not switch BullMQ tier for '${job.name}':`, err);
			}
		}
		return result;
	} finally {
		if (isTierJob) tieredCyclesInFlight.delete(job.name);
	}
};

const laneWorkers = (["fast", "standard", "slow"] as const).map((lane) =>
	createLaneWorker(processScheduledJob, lane),
);

// Lane-worker Redis/backend errors are logged once by the queue factory's
// handler (attachQueueErrorHandler); no per-worker "error" listener here,
// which would double-log every outage.

// Apply API-produced worker events (bounty defeats, recruitment cache resets)
// to this process's live in-memory state.
const workerEventConsumer = startWorkerEventConsumer();

// Answer synchronous merc RPC requests (claim/release/message-recorded)
// against this process's live MercTargetManager.
const workerRpcConsumer = startWorkerRpcConsumer();

ensureBattlestatsLedgerSubscription();
ensureCrimesLedgerSubscription();
ensureStocksLedgerSubscription();

if (isOilRigEnabled()) {
	ensureCompanySyncSubscription();
} else {
	logger.warn(
		"Oil rig feature disabled (OIL_RIG_ENABLED unset). Skipping company sync in worker process.",
	);
}

ensureStockPaymentsSubscription();
ensureStockFillsSubscription();

// Scheduler control plane (moved here when the sentinel-scheduler
// container was deleted): partition workers, reconcile BullMQ
// definitions at boot and every 15m, consume force-run events, and
// send the Healthchecks dead-man heartbeat. All workers tick from
// Redis; this process only maintains the definitions.
const { bullmqWorkers } = await startRegisteredWorkers();
let reconcileInFlight: Promise<void> | null = null;
const runReconcile = (reason: string): Promise<void> => {
	if (reconcileInFlight) return reconcileInFlight;
	reconcileInFlight = (async () => {
		try {
			const summary = await raceWithTimeout(
				reconcileBullmqSchedulers(bullmqWorkers, {
					registeredWorkerIds: REGISTERED_WORKERS.map((w) => w.id),
				}),
				10_000,
			);
			if (summary && summary.missing.length > 0) {
				logger.error(
					`BullMQ scheduler reconcile (${reason}) incomplete; missing: ${summary.missing.join(", ")}`,
				);
			}
		} catch (err) {
			logger.error(`BullMQ scheduler reconcile (${reason}) failed:`, err);
			captureException(err, { service: "worker" });
		} finally {
			reconcileInFlight = null;
		}
	})();
	return reconcileInFlight;
};
await runReconcile("boot");
const reconcileTimer = setInterval(() => {
	void runReconcile("periodic");
}, 15 * 60_000);
reconcileTimer.unref?.();
const schedulerEventWorker = startSchedulerEventWorker();
const isBullmqDegraded = (): boolean => {
	const bullmq = getBullmqSchedulerStatus();
	return bullmq.present < bullmqWorkers.length || bullmq.missing.length > 0;
};
const healthchecksHeartbeat = startHealthchecksHeartbeat({
	pingUrl: process.env.HEALTHCHECKS_PING_URL,
	isDegraded: isBullmqDegraded,
});

const healthPort = Number(process.env.WORKER_HEALTH_PORT) || 3003;
const healthServer = createHealthServer({
	port: healthPort,
	service: "sentinel-worker",
	queues: {
		[FAST_QUEUE_NAME]: getFastQueue(),
		[STANDARD_QUEUE_NAME]: getStandardQueue(),
		[SLOW_QUEUE_NAME]: getSlowQueue(),
		[WORKER_EVENT_QUEUE_NAME]: getWorkerEventQueue(),
		[WORKER_RPC_QUEUE_NAME]: getWorkerRpcQueue(),
		[SCHEDULER_EVENT_QUEUE_NAME]: getSchedulerEventQueue(),
	},
	// Liveness split, as for queues: only a subscriber failing *now*
	// (recent failure, no success since) degrades; a recovered or stale
	// failure is attention-needed only, so one transient subscriber error
	// cannot keep this service 503 until restart.
	degraded: () => isSubscriberHealthDegraded() || isBullmqDegraded(),
	payload: async (queues) => ({
		queue: queues[STANDARD_QUEUE_NAME] ?? null,
		subscribers: getSubscriberHealth(),
		subscribersAttentionNeeded: isSubscriberHealthAttentionNeeded(),
		// Per-process Torn limiter instrumentation (waits/breaches);
		// compare across services to judge cross-process overshoot.
		tornRateLimit: tornApi.getRateLimitStats(),
		// RPC client counters (requests/retries/timeouts) for this process's
		// outbound worker/bot RPC calls.
		rpc: getRpcStats(),
		handlers: Object.keys(HANDLERS).length,
		bullmqSchedulers: getBullmqSchedulerStatus(),
		bullmqWorkers: await synthesizeBullmqWorkerStatuses(bullmqWorkers),
	}),
});
logger.info(`Healthcheck server listening on port ${healthPort}`);

let shuttingDown = false;
const shutdown = async (signal: string): Promise<void> => {
	if (shuttingDown) {
		// Second signal: exit now rather than ignoring it until SIGKILL.
		logger.warn("Second shutdown signal received; exiting immediately.");
		process.exit(1);
	}
	shuttingDown = true;
	logger.warn(`Received ${signal}. Shutting down Worker...`);
	clearInterval(reconcileTimer);
	healthchecksHeartbeat?.stop();
	healthServer.stop();

	// A Redis outage must not turn a redeploy's SIGTERM into a hang: cap
	// each shutdown step so the container can always exit and be replaced.
	// The steps are sequenced, each with its own cap — a slow flush must
	// not starve the queue closes of their budget, and `closeDatabase()`
	// (sql.end()) must not start until the flush and the consumers have
	// settled, or it would cut their in-flight writes off mid-flight.
	// (Array order inside `Promise.allSettled` does not sequence
	// anything: the closes in a batch still run concurrently, which is
	// why the DB close is its own step, last.)
	//
	// 1. Flush mercenary target state (claims, posted messages, immunity
	//    locks): a redeploy sends SIGTERM and writes are coalesced, so
	//    the last few seconds of changes would otherwise be lost.
	try {
		await raceWithTimeout(mercTargetManager.flushPersist(), 5_000);
	} catch (err) {
		logger.warn("Failed to persist merc target state during shutdown:", err);
	}

	// 2. Consumers and producer queues.
	try {
		await raceWithTimeout(
			Promise.allSettled([
				...laneWorkers.map((laneWorker) => laneWorker.close()),
				workerEventConsumer.close(),
				workerRpcConsumer.close(),
				schedulerEventWorker.close(),
				closeAllQueues(),
			]),
			5_000,
		);
	} catch (err) {
		logger.warn("Failed to close Worker consumers cleanly:", err);
	}

	// 2b. Flush once more: lane jobs in flight during step 1 may have
	// mutated mercenary state after the first flush snapshot (consumer
	// closes above wait for those jobs, so this catches their writes).
	// Idempotent and cheap when nothing changed.
	try {
		await raceWithTimeout(mercTargetManager.flushPersist(), 5_000);
	} catch (err) {
		logger.warn("Failed to persist merc target state on second flush:", err);
	}

	// 3. Database, last.
	try {
		await raceWithTimeout(closeDatabase(), 5_000);
	} catch (err) {
		logger.warn("Failed to close Worker database cleanly:", err);
	}

	logger.info("Worker shutdown complete.");
	await flushSentry();
	process.exit(0);
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("unhandledRejection", (reason) => {
	logger.error("Unhandled Promise Rejection in Worker:", reason);
	captureException(reason);
});
process.on("uncaughtException", (error) => {
	logger.error("Uncaught Exception in Worker:", error);
	captureException(error);
});
