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
	getBullmqSchedulerStatus,
	reconcileBullmqSchedulers,
	synthesizeBullmqWorkerStatuses,
} from "./src/lib/bullmq-schedulers";
import { startHealthchecksHeartbeat } from "./src/lib/healthchecks-heartbeat";
import {
	getAllRunnerStatuses,
	getRunnerCycleCounters,
	stopAllRunners,
} from "./src/lib/scheduler";
import { startSchedulerEventWorker } from "./src/lib/scheduler-event-worker";
import {
	getBullmqScheduledWorkers,
	REGISTERED_WORKERS,
	startRegisteredWorkers,
} from "./src/workers/registry";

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
	const { startedRunners, bullmqWorkers } = await startRegisteredWorkers();
	const workerCount = startedRunners + bullmqWorkers.length;
	logger.info(
		`${workerCount} registered workers (${startedRunners} runners, ${bullmqWorkers.length} BullMQ-scheduled).`,
	);

	// 6. Reconcile BullMQ job schedulers (WP3). Always run, even with
	// zero BullMQ-flagged workers: the removal pass is what makes
	// flipping a worker back to a runner (rollback) or disabling it
	// actually stop its Redis definition ticking. Bounded so a Redis
	// outage degrades health (below) instead of hanging boot.
	try {
		const summary = await raceWithTimeout(
			reconcileBullmqSchedulers(bullmqWorkers, {
				registeredWorkerIds: REGISTERED_WORKERS.map((w) => w.id),
			}),
			10_000,
		);
		if (summary && summary.missing.length > 0) {
			logger.error(
				`BullMQ scheduler reconcile incomplete; missing: ${summary.missing.join(", ")}`,
			);
		}
	} catch (err) {
		logger.error("BullMQ scheduler reconcile failed:", err);
		captureException(err, { service: "scheduler" });
	}

	// Degraded when any runner is failing, or when a producer is
	// missing: for runner workers this process is the sole producer of
	// ticks, so a silently absent runner means a worker that will
	// never fire again; BullMQ-scheduled workers count via the last
	// reconcile's present/missing (WP4 replaces this with live Redis
	// synthesis). The same predicate gates the Healthchecks dead-man
	// success pings below (SPOF §7.2 step 1): while degraded, no ping
	// is sent and the external check goes down once its grace window
	// passes.
	const isDegraded = (): boolean => {
		const runners = getAllRunnerStatuses();
		const bullmq = getBullmqSchedulerStatus();
		return (
			runners.length + bullmq.present < workerCount ||
			bullmq.missing.length > 0 ||
			runners.some((r) => r.consecutiveFailures > 0)
		);
	};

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
		degraded: isDegraded,
		payload: async () => {
			const runners = getAllRunnerStatuses();
			const iso = (ts: number | null) =>
				ts ? new Date(ts).toISOString() : null;
			return {
				workerCount,
				activeRunnersCount: runners.length,
				bullmqSchedulers: getBullmqSchedulerStatus(),
				// Live Redis synthesis for migrated workers (WP4/G6):
				// next tick + previous scheduled slot + retained failures.
				bullmqWorkers: await synthesizeBullmqWorkerStatuses(
					getBullmqScheduledWorkers(),
				),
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
					avgDurationMs: r.avgDurationMs,
					cycleCount: r.cycleCount,
					nextRunAt: iso(r.nextRunAt),
				})),
			};
		},
	});
	logger.info(`Healthcheck server listening on port ${healthPort}`);

	// External dead-man heartbeat: success pings to Healthchecks only
	// while healthy (see isDegraded above). Inert unless
	// HEALTHCHECKS_PING_URL is set in the scheduler's environment.
	const healthchecksHeartbeat = startHealthchecksHeartbeat({
		pingUrl: process.env.HEALTHCHECKS_PING_URL,
		isDegraded,
	});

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
		healthchecksHeartbeat?.stop();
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
