import {
	closeDatabase,
	ensureTargetGuildConfigs,
	recordBootAlert,
} from "@sentinel/database";
import {
	closeAllQueues,
	createHealthServer,
	FAST_QUEUE_NAME,
	getFastQueue,
	getSchedulerEventQueue,
	getSlowQueue,
	getStandardQueue,
	raceWithTimeout,
	SCHEDULER_EVENT_QUEUE_NAME,
	SLOW_QUEUE_NAME,
	STANDARD_QUEUE_NAME,
} from "@sentinel/queue";
import { captureException, flushSentry, initSentry } from "@sentinel/sentry";
import { Logger } from "@sentinel/utils";

import {
	getAllRunnerStatuses,
	getRunnerCycleCounters,
	stopAllRunners,
} from "./src/lib/scheduler";
import { startSchedulerEventWorker } from "./src/lib/scheduler-event-worker";
import { startRegisteredWorkers } from "./src/workers/registry";

const logger = new Logger("Scheduler");

// Error reporting over the Sentry protocol (GlitchTip-compatible);
// completely inert unless SENTRY_DSN is set.
initSentry("scheduler");

async function main() {
	logger.info("Initializing...");

	// 1. Auto-provision target guild configs and reconcile modules against environment
	const cleanupResult = await ensureTargetGuildConfigs();
	if (cleanupResult.deauthorizedGuilds.length > 0) {
		logger.warn(
			`Startup: Deauthorized ${cleanupResult.deauthorizedGuilds.length} stale guild(s) and disabled ${cleanupResult.deactivatedModulesCount} orphaned module(s): [${cleanupResult.deauthorizedGuilds.join(", ")}]`,
		);
	}

	// 2. Consume scheduler events (force-run requests) from the queue
	const schedulerEventWorker = startSchedulerEventWorker();

	// 3. Record boot alert in database
	await recordBootAlert("scheduler");

	// 5. Start registered background workers with staggered boot
	const workerCount = await startRegisteredWorkers();
	logger.info(`${workerCount} registered workers.`);

	// 5. Start lightweight internal healthcheck server with telemetry.
	// Subscriber health is reported by the worker's /health, not here.
	const healthPort = Number(process.env.SCHEDULER_HEALTH_PORT) || 3001;
	const healthServer = createHealthServer({
		port: healthPort,
		service: "sentinel-scheduler",
		queues: {
			[FAST_QUEUE_NAME]: getFastQueue(),
			[STANDARD_QUEUE_NAME]: getStandardQueue(),
			[SLOW_QUEUE_NAME]: getSlowQueue(),
			[SCHEDULER_EVENT_QUEUE_NAME]: getSchedulerEventQueue(),
		},
		// Degraded when any runner is failing, or when runners are missing:
		// this process is the sole producer of scheduled ticks (until the
		// BullMQ migration), so a silently absent runner means a worker
		// that will never fire again. Near-term SPOF mitigation is a
		// second scheduler replica (the `scheduled:<worker>` dedupe id
		// collapses overlap) plus this absence signal for alerting.
		degraded: () => {
			const runners = getAllRunnerStatuses();
			return (
				runners.length < workerCount ||
				runners.some((r) => r.consecutiveFailures > 0)
			);
		},
		payload: () => {
			const runners = getAllRunnerStatuses();
			const iso = (ts: number | null) =>
				ts ? new Date(ts).toISOString() : null;
			return {
				workerCount,
				activeRunnersCount: runners.length,
				cycleCounters: getRunnerCycleCounters(),
				runners: runners.map((r) => ({
					worker: r.worker,
					schedule: r.schedule,
					isExecuting: r.isExecuting,
					consecutiveFailures: r.consecutiveFailures,
					lastError: r.lastError,
					lastRunAt: iso(r.lastRunAt),
					lastSuccessAt: iso(r.lastSuccessAt),
					lastDurationMs: r.lastDurationMs,
					nextRunAt: iso(r.nextRunAt),
				})),
			};
		},
	});
	logger.info(`Healthcheck server listening on port ${healthPort}`);

	// Graceful shutdown handling
	let shuttingDown = false;
	const shutdown = async (signal: string) => {
		// Re-entrancy guard (mirrors bot/worker/api): a second signal must
		// not re-stop the health server or re-await the runners.
		if (shuttingDown) {
			// Second signal: exit now rather than ignoring it until SIGKILL.
			logger.warn("Second shutdown signal received; exiting immediately.");
			process.exit(1);
		}
		shuttingDown = true;
		logger.warn(`Received ${signal}. Shutting down Scheduler...`);
		healthServer.stop();

		// Cap each shutdown step so a Redis outage (or a runner whose
		// current cycle never finishes) cannot hang a redeploy's SIGTERM.
		// The steps are sequenced, each with its own cap — a slow stop
		// must not starve the queue closes of their budget, and
		// `closeDatabase()` (sql.end()) must not start until the runners
		// and consumers have settled, or it would cut their in-flight
		// writes off mid-flight. (Array order inside
		// `Promise.allSettled` does not sequence anything: the closes in
		// a batch still run concurrently, which is why the DB close is
		// its own step, last — mirrors the worker's shutdown.)
		//
		// 1. Stop the runners: this persists runner/schedule state.
		try {
			await raceWithTimeout(stopAllRunners(), 5_000);
		} catch (err) {
			logger.warn("Failed to stop runners cleanly:", err);
		}

		// 2. Consumers and producer queues. closeAllQueues releases the
		//    per-lane queued executors' producer queues/event streams and
		//    every other lazily opened queue — they were previously
		//    abandoned to process exit.
		try {
			await raceWithTimeout(
				Promise.allSettled([schedulerEventWorker.close(), closeAllQueues()]),
				5_000,
			);
		} catch (err) {
			logger.warn("Failed to close queue workers cleanly:", err);
		}

		// 3. Database, last.
		try {
			await raceWithTimeout(closeDatabase(), 5_000);
		} catch (err) {
			logger.warn("Failed to close database cleanly:", err);
		}
		logger.info("Scheduler shutdown complete.");
		await flushSentry();
		process.exit(0);
	};

	process.on("unhandledRejection", (reason) => {
		logger.error("Unhandled Promise Rejection in Scheduler engine:", reason);
		captureException(reason);
	});

	process.on("uncaughtException", (error) => {
		logger.error("Uncaught Exception in Scheduler engine:", error);
		captureException(error);
	});

	process.on("SIGINT", () => void shutdown("SIGINT"));
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch(async (err) => {
	logger.error("Fatal error during Scheduler startup:", err);
	captureException(err);
	await flushSentry(1_000);
	process.exit(1);
});
