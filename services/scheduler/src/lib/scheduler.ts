import { db, eq, workerSchedules } from "@sentinel/database";
import { runWithLogContext } from "@sentinel/logger";
import {
	type JobExecutionRequest,
	type JobExecutor,
	JobResultError,
} from "@sentinel/queue";
import { captureException } from "@sentinel/sentry";
import { Logger } from "@sentinel/utils";
import { Cron } from "croner";

/**
 * Calculates the next upcoming UTC target epoch timestamp for a given hour and minute (e.g. 3, 0 for 03:00 UTC).
 * @deprecated Use `{ type: 'cron', pattern: 'M H * * *', timezone: 'Etc/UTC' }` schedule instead.
 */
export function getNextUtcTargetTimestamp(hour: number, minute = 0): number {
	const now = new Date();
	const target = new Date(
		Date.UTC(
			now.getUTCFullYear(),
			now.getUTCMonth(),
			now.getUTCDate(),
			hour,
			minute,
			0,
			0,
		),
	);

	if (now.getTime() >= target.getTime()) {
		target.setUTCDate(target.getUTCDate() + 1);
	}

	return target.getTime();
}

export type RunnerSchedule =
	| { type: "interval"; seconds: number }
	| { type: "cron"; pattern: string; timezone?: string };

export type RetryPolicy = {
	/** Maximum consecutive retry attempts on failure. Defaults to 5 for cron, 3 for interval. */
	maxRetries?: number;
	/** Initial retry backoff in ms. Defaults to 60,000ms (1m) for cron, 10,000ms (10s) for interval. */
	initialBackoffMs?: number;
	/** Maximum backoff ceiling in ms. Defaults to 3,600,000ms (1 hour) for cron, 300,000ms (5m) for interval. */
	maxBackoffMs?: number;
};

/**
 * Effective execution timeout (ms) for a worker definition: the explicit
 * `timeoutMs` where set, else 85% of cadence (floor 5s) for interval
 * workers ≤60s, else 5 minutes. Exported so the shared worker timeout map
 * (`WORKER_TIMEOUT_BUDGETS_MS` in `@sentinel/queue`, WP2/gate G2) can be
 * guarded against the registry — the worker derives missing envelope
 * deadlines from that map, so a drifted entry would silently change the
 * abort signal BullMQ-template jobs receive.
 */
export function resolveEffectiveTimeoutMs(definition: {
	timeoutMs?: number;
	schedule: RunnerSchedule;
}): number {
	if (definition.timeoutMs !== undefined) return definition.timeoutMs;
	if (
		definition.schedule.type === "interval" &&
		definition.schedule.seconds <= 60
	) {
		return Math.max(
			5_000,
			Math.floor(definition.schedule.seconds * 1000 * 0.85),
		);
	}
	return 300_000;
}

export type RunnerStatus = {
	worker: string;
	schedule:
		| { type: "interval"; seconds: number }
		| { type: "cron"; pattern: string; timezone: string };
	isExecuting: boolean;
	isStopped: boolean;
	consecutiveFailures: number;
	lastError: string | null;
	lastRunAt: number | null;
	lastSuccessAt: number | null;
	/** Wall-clock duration of the most recent cycle in milliseconds. */
	lastDurationMs: number | null;
	nextRunAt: number | null;
	/** Lifetime cycle counters for this runner (observability export). */
	cycleCount: number;
	cycleFailures: number;
	cycleTimeouts: number;
	/** Mean cycle duration in milliseconds, or null before the first cycle. */
	avgDurationMs: number | null;
};

export type EventRunnerConfig = {
	/** Unique string ID / name of the worker job (e.g. 'torn_territory_blueprints_sync') */
	worker: string;
	/**
	 * Execution schedule: interval (in seconds) or cron expression (e.g. '0 3 * * *').
	 * Defaults to timezone 'Etc/UTC' for cron schedules if unspecified.
	 */
	schedule?: RunnerSchedule;
	/**
	 * Default execution cadence in seconds.
	 * Backward-compatible shorthand for `{ type: 'interval', seconds }`.
	 */
	defaultCadenceSeconds?: number;
	/** Optional initial delay in milliseconds to stagger boot executions */
	initialDelayMs?: number;
	/**
	 * For cron workers only: never catch up a missed tick at boot — wait for the
	 * next scheduled tick instead. Use for side-effectful jobs (notifications,
	 * digests) where a restart must not replay a run the system already did.
	 */
	skipBootRun?: boolean;
	/**
	 * On a brand-new schedule (no persisted row yet), run immediately instead
	 * of waiting for the first cron tick. Later boots keep the normal cadence.
	 */
	bootRun?: boolean;
	/**
	 * Maximum execution time in milliseconds before the cycle is aborted.
	 * If omitted for interval workers with cadence <= 60s, defaults to 85% of interval.
	 * If omitted for cron / long workers, defaults to 5 minutes (300,000ms).
	 * Set to 0 to disable timeout.
	 */
	timeoutMs?: number;
	/** Optional custom retry and failure backoff policy */
	retryPolicy?: RetryPolicy;
	/**
	 * Executor that runs each cycle. Required: in production this is always
	 * the registry's per-lane queued executor (all cycles run in the worker
	 * service). There is deliberately no in-process fallback — a runner
	 * must never silently execute a cycle locally.
	 */
	executor: JobExecutor;
};

export class ScheduledRunner {
	private config: EventRunnerConfig;
	private logger: Logger;
	private activeTimer: NodeJS.Timeout | null = null;
	private isExecuting = false;
	private isStopped = false;
	private executor: JobExecutor;
	/** Timestamp of the last timeout where the handler may not have stopped. */
	private orphanedHandlerDetectedAt: number | null = null;
	/** Set when triggerNow() fires while a cycle is already executing. */
	private forceRunQueued = false;
	private schedule:
		| { type: "interval"; seconds: number }
		| { type: "cron"; pattern: string; timezone: string };
	private cronInstance: Cron | null = null;

	private lastPersistedAt = 0;
	private consecutiveFailures = 0;
	private lastError: string | null = null;
	private lastSuccessAt: number | null = null;
	private lastRunAt: number | null = null;
	private lastDurationMs: number | null = null;
	private nextRunAt: number | null = null;
	private executionCounter = 0;
	/** Lifetime cycle counters (see RunnerStatus.cycleCount et al.). */
	private cycleCount = 0;
	private cycleFailureCount = 0;
	private cycleTimeoutCount = 0;
	private cycleTotalDurationMs = 0;
	/** Set once a suspiciously-immediate reschedule has been reported. */
	private hasWarnedAboutImmediateReschedule = false;
	private retryPolicy: Required<RetryPolicy>;

	constructor(config: EventRunnerConfig) {
		this.config = config;
		this.logger = new Logger(config.worker);
		this.executor = config.executor;

		if (config.schedule) {
			if (config.schedule.type === "cron") {
				const timezone = config.schedule.timezone ?? "Etc/UTC";
				this.schedule = {
					type: "cron",
					pattern: config.schedule.pattern,
					timezone,
				};
				this.cronInstance = new Cron(config.schedule.pattern, { timezone });
			} else {
				this.schedule = {
					type: "interval",
					seconds: Math.max(1, config.schedule.seconds),
				};
			}
		} else if (config.defaultCadenceSeconds !== undefined) {
			this.schedule = {
				type: "interval",
				seconds: Math.max(1, config.defaultCadenceSeconds),
			};
		} else {
			this.schedule = {
				type: "interval",
				seconds: 86400,
			};
		}

		const isCron = this.schedule.type === "cron";
		this.retryPolicy = {
			maxRetries: config.retryPolicy?.maxRetries ?? (isCron ? 5 : 3),
			initialBackoffMs:
				config.retryPolicy?.initialBackoffMs ?? (isCron ? 60_000 : 10_000),
			maxBackoffMs:
				config.retryPolicy?.maxBackoffMs ?? (isCron ? 3_600_000 : 300_000),
		};
	}

	/**
	 * Effective execution timeout in milliseconds.
	 */
	private get effectiveTimeoutMs(): number {
		return resolveEffectiveTimeoutMs({
			timeoutMs: this.config.timeoutMs,
			schedule: this.schedule,
		});
	}

	/**
	 * Returns the calculated next run epoch in milliseconds.
	 */
	private getNextScheduledTimeMs(): number {
		if (this.schedule.type === "cron") {
			const nextDate = this.cronInstance?.nextRun();
			return nextDate ? nextDate.getTime() : Date.now() + 86400000;
		}
		return Date.now() + this.schedule.seconds * 1000;
	}

	/**
	 * Effective cadence in seconds for DB recording.
	 */
	private get effectiveCadenceSeconds(): number {
		if (this.schedule.type === "interval") {
			return this.schedule.seconds;
		}
		return this.config.defaultCadenceSeconds ?? 86400;
	}

	/**
	 * Configured cadence in seconds, used to judge whether a reschedule delay is
	 * suspiciously short for this worker.
	 */
	private get configuredCadenceSeconds(): number {
		return this.effectiveCadenceSeconds;
	}

	/**
	 * Starts the scheduled execution loop with persistent DB state check.
	 */
	async start(): Promise<void> {
		if (this.isStopped) this.isStopped = false;

		try {
			// 1. Query persistent schedule state from database
			let schedule = await db.query.workerSchedules.findFirst({
				where: eq(workerSchedules.id, this.config.worker),
			});

			const now = Date.now();

			if (!schedule) {
				const initialNextRunAt =
					!this.config.bootRun &&
					this.schedule.type === "cron" &&
					this.cronInstance
						? (this.cronInstance.nextRun() ?? new Date(now))
						: new Date(now);

				const [createdSchedule] = await db
					.insert(workerSchedules)
					.values({
						id: this.config.worker,
						cadenceSeconds: this.effectiveCadenceSeconds,
						nextRunAt: initialNextRunAt,
					})
					.onConflictDoUpdate({
						target: workerSchedules.id,
						set: {
							cadenceSeconds: this.effectiveCadenceSeconds,
							updatedAt: new Date(),
						},
					})
					.returning();
				schedule = createdSchedule;
			}

			if (!schedule) {
				this.logger.error("Failed to initialize worker schedule state.");
				this.scheduleNext(0);
				return;
			}

			let delayMs = 0;

			// 2. A persisted cron tick in the past would normally run immediately
			//    on boot. Jobs that must only fire on their fixed tick opt out.
			//    An explicit forceRun still wins — that is an operator asking for
			//    an immediate execution.
			if (
				!schedule.forceRun &&
				this.config.skipBootRun &&
				this.schedule.type === "cron"
			) {
				delayMs = Math.max(0, this.getNextScheduledTimeMs() - now);
			} else if (
				schedule.nextRunAt &&
				schedule.nextRunAt.getTime() > now &&
				!schedule.forceRun
			) {
				delayMs = schedule.nextRunAt.getTime() - now;
			} else if (
				this.config.initialDelayMs &&
				this.config.initialDelayMs > 0 &&
				!schedule.forceRun
			) {
				delayMs = this.config.initialDelayMs;
				this.logger.info(`Staggering boot execution by ${delayMs}ms`);
			}

			this.scheduleNext(delayMs);
		} catch (err) {
			this.logger.error("Failed to load schedule from database:", err);
			// Fallback to immediate execution on DB error
			this.scheduleNext(0);
		}
	}

	private scheduleNext(delayMs: number): void {
		if (this.isStopped) return;
		if (this.activeTimer) clearTimeout(this.activeTimer);

		const safeDelay = Math.max(0, delayMs);
		this.activeTimer = setTimeout(() => this.executeAndReschedule(), safeDelay);
	}

	private async executeAndReschedule(): Promise<void> {
		if (this.isExecuting || this.isStopped) return;
		this.isExecuting = true;

		let customNextRunMs: number | undefined;
		let executionFailed = false;
		let timedOut = false;
		const startTime = Date.now();

		// Diagnostics: an orphaned handler that outlived its timeout will
		// overlap the next cycle and contend for the DB pool / Torn API keys.
		// Queued cycles now receive the deadline (and arm their own signal
		// worker-side), so this only fires when a handler ignores its signal
		// altogether — cancellation is cooperative and cannot force-kill it.
		if (this.orphanedHandlerDetectedAt) {
			const orphanedForMs = startTime - this.orphanedHandlerDetectedAt;
			if (orphanedForMs < 60_000) {
				this.logger.warn(
					`Previous cycle's handler was still running ${Math.round(orphanedForMs / 1000)}s after its timeout — cycles are overlapping (handler does not observe the abort signal/deadline).`,
				);
			}
		}

		const timeoutMs = this.effectiveTimeoutMs;
		const controller = new AbortController();
		let timeoutTimer: NodeJS.Timeout | null = null;

		const timeoutPromise =
			timeoutMs > 0
				? new Promise<never>((_, reject) => {
						timeoutTimer = setTimeout(() => {
							const timeoutErr = new Error(
								`Worker '${this.config.worker}' execution timed out after ${timeoutMs}ms (schedule=${JSON.stringify(this.schedule)})`,
							);
							timedOut = true;
							this.orphanedHandlerDetectedAt = Date.now();
							controller.abort(timeoutErr);
							reject(timeoutErr);
						}, timeoutMs);
					})
				: null;

		// Unique per cycle for tracing; the queued executor derives the
		// deduped BullMQ job ID (`scheduled:<worker>`) from the worker name,
		// not from this correlation ID. Hoisted so the failure path below
		// can tag its Sentry capture with it.
		const correlationId = `scheduled:${this.config.worker}-${Date.now()}-${this.executionCounter++}`;

		try {
			const executionRequest: JobExecutionRequest = {
				worker: this.config.worker,
				correlationId,
				scheduledAt: Date.now(),
				signal: controller.signal,
				// The live signal cannot cross Redis to the worker, so the
				// same budget is also forwarded as an absolute deadline; the
				// worker arms its own AbortController from it (see
				// runQueuedJobHandler). The race below stays as the backstop for
				// a worker that ignores its signal or never picks the job up.
				...(timeoutMs > 0 ? { deadlineAt: startTime + timeoutMs } : {}),
			};
			// Attach job/correlationId to every log line this cycle emits
			// scheduler-side (the worker attaches the same pair there).
			const handlerPromise = runWithLogContext(
				{ job: this.config.worker, correlationId },
				() => this.executor.execute(executionRequest),
			);
			const result = timeoutPromise
				? await Promise.race([handlerPromise, timeoutPromise])
				: await handlerPromise;

			if (typeof result === "number") {
				customNextRunMs = result;
			}
			this.consecutiveFailures = 0;
			this.lastError = null;
			this.lastSuccessAt = Date.now();
		} catch (err) {
			// The failure log/capture below run outside the executor's
			// runWithLogContext above, so re-attach this cycle's context
			// explicitly — otherwise scheduler-side failures carry no
			// job/correlationId (Sentry was compensated by explicit tags).
			runWithLogContext({ job: this.config.worker, correlationId }, () =>
				this.logger.error(
					`Worker execution failed (failure #${this.consecutiveFailures + 1}):`,
					err,
				),
			);
			executionFailed = true;
			this.consecutiveFailures++;
			this.lastError = err instanceof Error ? err.message : String(err);
			// Report runner failures with the worker/job name as tags —
			// except the two expected outcomes the retry/backoff below
			// already handles: this runner's own timeout (`timedOut`),
			// and `JobResultError`, where the worker reported `ok: false`
			// for a handler it already reported itself (or an expected
			// deadline timeout it deliberately did not). Re-reporting
			// either would flood/duplicate error events; genuine
			// scheduler-side failures (enqueue errors, a job finishing
			// without a result, a local executor throwing) land here.
			// Inert when SENTRY_DSN is unset (see @sentinel/sentry).
			if (!timedOut && !(err instanceof JobResultError)) {
				captureException(err, {
					service: "scheduler",
					tags: {
						job: this.config.worker,
						job_name: this.config.worker,
						worker: this.config.worker,
						correlation_id: correlationId,
					},
				});
			}
		} finally {
			if (timeoutTimer) {
				clearTimeout(timeoutTimer);
			}
			this.isExecuting = false;
			this.lastRunAt = startTime;
			this.lastDurationMs = Date.now() - startTime;
			this.cycleCount += 1;
			if (executionFailed) this.cycleFailureCount += 1;
			if (timedOut) this.cycleTimeoutCount += 1;
			this.cycleTotalDurationMs += this.lastDurationMs;

			if (!this.isStopped) {
				let nextRunTimeMs: number;

				if (customNextRunMs !== undefined) {
					nextRunTimeMs = customNextRunMs;
				} else if (executionFailed) {
					// Exponential backoff calculation. The attempt count is
					// deliberately NOT capped at maxRetries: previously
					// `attempt = min(failures, maxRetries)` froze the
					// post-exhaustion delay at the attempt-3 level forever
					// (and, combined with the interval branch's cadence cap
					// below, meant sub-10s-cadence workers retried at their
					// own cadence with no backoff at all). Growth is bounded
					// only by maxBackoffMs.
					const attempt = this.consecutiveFailures;
					const backoffMs = Math.min(
						this.retryPolicy.initialBackoffMs * 2 ** (attempt - 1),
						this.retryPolicy.maxBackoffMs,
					);

					if (this.schedule.type === "cron") {
						const standardNext = this.getNextScheduledTimeMs();
						// Run at backoff time or next scheduled cron tick, whichever is sooner
						nextRunTimeMs = Math.min(Date.now() + backoffMs, standardNext);
						this.logger.warn(
							`Scheduling retry #${this.consecutiveFailures} in ${Math.round(backoffMs / 1000)}s (target: ${new Date(nextRunTimeMs).toISOString()})`,
						);
					} else {
						// True exponential backoff, not capped by the cadence:
						// the previous `min(standardCadenceMs, backoffMs)` retry
						// delay meant 1s/5s-cadence workers (contract, retal,
						// hit-counter's 60s retry window aside) retried at full
						// cadence rate during the retry window — no dynamic
						// backoff where it matters most. A timed-out cycle is
						// the one case where the handler may still be running
						// (it did not observe the abort signal), so the retry is
						// additionally held for at least the execution budget
						// to avoid piling up overlapping cycles.
						const minRetryDelayMs = timedOut && timeoutMs > 0 ? timeoutMs : 0;
						const retryDelayMs = Math.max(backoffMs, minRetryDelayMs);
						nextRunTimeMs = Date.now() + retryDelayMs;
						if (this.consecutiveFailures <= this.retryPolicy.maxRetries) {
							this.logger.warn(
								`Scheduling retry #${this.consecutiveFailures} in ${Math.round(retryDelayMs / 1000)}s (target: ${new Date(nextRunTimeMs).toISOString()})`,
							);
						} else {
							this.logger.warn(
								`Backing off interval worker (failure #${this.consecutiveFailures}): next run in ${Math.round(retryDelayMs / 1000)}s`,
							);
						}
					}
				} else {
					nextRunTimeMs = this.getNextScheduledTimeMs();
				}

				// A force-run arrived while this cycle was executing: re-run
				// immediately instead of waiting out the full cadence.
				if (this.forceRunQueued) {
					this.forceRunQueued = false;
					nextRunTimeMs = Date.now();
					this.logger.info(
						"Force-run was queued during execution; re-running immediately.",
					);
				}

				this.nextRunAt = nextRunTimeMs;

				const isCron = this.schedule.type === "cron";
				const shouldPersist =
					isCron ||
					executionFailed ||
					!this.lastPersistedAt ||
					startTime - this.lastPersistedAt >= 60000;

				if (shouldPersist) {
					this.lastPersistedAt = startTime;
					try {
						await db
							.insert(workerSchedules)
							.values({
								id: this.config.worker,
								cadenceSeconds: this.effectiveCadenceSeconds,
								lastRunAt: new Date(startTime),
								nextRunAt: new Date(nextRunTimeMs),
								forceRun: false,
								createdAt: new Date(),
								updatedAt: new Date(),
							})
							.onConflictDoUpdate({
								target: workerSchedules.id,
								set: {
									cadenceSeconds: this.effectiveCadenceSeconds,
									lastRunAt: new Date(startTime),
									nextRunAt: new Date(nextRunTimeMs),
									forceRun: false,
									updatedAt: new Date(),
								},
							});
					} catch (dbErr) {
						this.logger.error("Failed to persist schedule to database:", dbErr);
					}
				}

				const nextDelayMs = Math.max(0, nextRunTimeMs - Date.now());

				// A handler that returns a count/small number instead of an epoch-ms
				// timestamp makes the runner reschedule immediately and spin. That is
				// silent by construction, so report it once per runner for any worker
				// whose configured cadence is comfortably longer than instant.
				if (
					!this.hasWarnedAboutImmediateReschedule &&
					customNextRunMs !== undefined &&
					nextDelayMs < 100 &&
					this.configuredCadenceSeconds >= 15
				) {
					this.hasWarnedAboutImmediateReschedule = true;
					this.logger.error(
						`Handler returned ${customNextRunMs} as the next-run time, which is ${nextDelayMs}ms away while the configured cadence is ${this.configuredCadenceSeconds}s. A numeric handler result must be an absolute epoch-ms timestamp, not a count — this worker is spinning.`,
					);
				}

				this.scheduleNext(nextDelayMs);
			}
		}
	}

	/**
	 * Immediately triggers execution of the worker handler, clearing any pending schedule timer.
	 * If a cycle is already executing, the trigger is queued and consumed right
	 * after the in-flight cycle finishes instead of being silently dropped
	 * (which previously also cancelled the pending schedule timer).
	 */
	triggerNow(): void {
		if (this.isExecuting) {
			this.forceRunQueued = true;
			return;
		}
		this.scheduleNext(0);
	}

	/**
	 * Flushes current in-memory schedule and execution timestamps to PostgreSQL.
	 */
	async flushPersistence(): Promise<void> {
		if (!this.lastRunAt && !this.nextRunAt) return;
		try {
			await db
				.insert(workerSchedules)
				.values({
					id: this.config.worker,
					cadenceSeconds: this.effectiveCadenceSeconds,
					lastRunAt: this.lastRunAt ? new Date(this.lastRunAt) : new Date(),
					nextRunAt: this.nextRunAt ? new Date(this.nextRunAt) : new Date(),
					forceRun: false,
					createdAt: new Date(),
					updatedAt: new Date(),
				})
				.onConflictDoUpdate({
					target: workerSchedules.id,
					set: {
						cadenceSeconds: this.effectiveCadenceSeconds,
						lastRunAt: this.lastRunAt ? new Date(this.lastRunAt) : undefined,
						nextRunAt: this.nextRunAt ? new Date(this.nextRunAt) : undefined,
						forceRun: false,
						updatedAt: new Date(),
					},
				});
		} catch (dbErr) {
			this.logger.error("Failed to flush worker schedule to database:", dbErr);
		}
	}

	/**
	 * Returns current execution telemetry and health status of this runner.
	 */
	getStatus(): RunnerStatus {
		return {
			worker: this.config.worker,
			schedule: this.schedule,
			isExecuting: this.isExecuting,
			isStopped: this.isStopped,
			consecutiveFailures: this.consecutiveFailures,
			lastError: this.lastError,
			lastRunAt: this.lastRunAt,
			lastSuccessAt: this.lastSuccessAt,
			lastDurationMs: this.lastDurationMs,
			nextRunAt: this.nextRunAt,
			cycleCount: this.cycleCount,
			cycleFailures: this.cycleFailureCount,
			cycleTimeouts: this.cycleTimeoutCount,
			avgDurationMs:
				this.cycleCount > 0
					? Math.round(this.cycleTotalDurationMs / this.cycleCount)
					: null,
		};
	}

	/**
	 * Stops the scheduled runner and clears pending timers.
	 */
	stop(): void {
		this.isStopped = true;
		if (this.activeTimer) {
			clearTimeout(this.activeTimer);
			this.activeTimer = null;
		}
		activeRunners.delete(this.config.worker);
	}
}

const activeRunners = new Map<string, ScheduledRunner>();

/**
 * Helper function to instantiate and start a scheduled runner.
 *
 * Idempotent per worker id: starting a worker that is already running stops the
 * existing runner first. Without this, a second start (e.g. a repeated
 * "start workers" scheduler-event) overwrote the registry entry while leaving the
 * original timer live, permanently doubling that worker's cycle rate and
 * orphaning a runner that could no longer be stopped by name.
 */
export function startEventDrivenRunner(
	config: EventRunnerConfig,
): ScheduledRunner {
	const existing = activeRunners.get(config.worker);
	if (existing) {
		existing.stop();
	}

	const runner = new ScheduledRunner(config);
	activeRunners.set(config.worker, runner);
	runner.start();
	return runner;
}

/**
 * Immediately triggers an active in-memory worker runner by its worker name.
 */
export function triggerWorkerByName(workerName: string): boolean {
	const runner = activeRunners.get(workerName);
	if (runner) {
		runner.triggerNow();
		return true;
	}
	return false;
}

/**
 * Stops and unregisters an active in-memory worker runner by its worker name.
 */
export function stopWorkerByName(workerName: string): boolean {
	const runner = activeRunners.get(workerName);
	if (runner) {
		runner.stop();
		return true;
	}
	return false;
}

/**
 * Stops all active runners and flushes their persistent schedule states.
 */
export async function stopAllRunners(): Promise<void> {
	const runners = Array.from(activeRunners.values());
	const promises: Promise<void>[] = [];
	for (const runner of runners) {
		runner.stop();
		promises.push(runner.flushPersistence());
	}
	await Promise.allSettled(promises);
	activeRunners.clear();
}

/**
 * Returns telemetry and status for all active in-memory runners.
 */
export function getAllRunnerStatuses(): RunnerStatus[] {
	return Array.from(activeRunners.values()).map((runner) => runner.getStatus());
}

/** Aggregate cycle counters across active runners (health export). */
export type RunnerCycleCounters = {
	cycles: number;
	failures: number;
	timeouts: number;
	avgDurationMs: number | null;
};

export function getRunnerCycleCounters(): RunnerCycleCounters {
	const statuses = getAllRunnerStatuses();
	let cycles = 0;
	let failures = 0;
	let timeouts = 0;
	let weightedDurationMs = 0;
	for (const status of statuses) {
		cycles += status.cycleCount;
		failures += status.cycleFailures;
		timeouts += status.cycleTimeouts;
		if (status.avgDurationMs !== null) {
			weightedDurationMs += status.avgDurationMs * status.cycleCount;
		}
	}
	return {
		cycles,
		failures,
		timeouts,
		avgDurationMs: cycles > 0 ? Math.round(weightedDurationMs / cycles) : null,
	};
}
