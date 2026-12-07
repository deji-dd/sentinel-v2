import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";

import type { QueueEvents } from "bullmq";

import {
	type JobEnvelope,
	type JobExecutionRequest,
	type JobLane,
	type JobResult,
	JobResultError,
	QueuedExecutor,
	scheduledJobId,
	type SentinelQueue,
} from "../index";

type AddCall = {
	name: string;
	envelope: JobEnvelope;
	options: {
		jobId: string;
		attempts: number;
		removeOnComplete?: boolean;
		removeOnFail?: boolean;
	};
};

/**
 * Fake queue whose job mirrors BullMQ's `waitUntilFinished`: it registers
 * `completed:<jobId>`/`failed:<jobId>` listeners on the events emitter,
 * arms the ttl timer when a truthy ttl is passed, settles immediately
 * with `result` unless `result` is `"hang"` (only the ttl can settle
 * it), and removes its listeners on every settle — so a TTL expiry that
 * leaves listeners behind shows up in `listenerCount`.
 */
function createFakeQueue(result: JobResult | undefined | "hang") {
	const addCalls: AddCall[] = [];
	const waitCalls: QueueEvents[] = [];
	const waitTtls: Array<number | undefined> = [];
	const queueEventsEmitter = new EventEmitter();
	const queueEvents = queueEventsEmitter as unknown as QueueEvents;
	const queue = {
		async add(
			name: string,
			envelope: JobEnvelope,
			options: AddCall["options"],
		) {
			addCalls.push({ name, envelope, options });
			const jobId = options.jobId;
			return {
				async waitUntilFinished(events: QueueEvents, ttl?: number) {
					waitCalls.push(events);
					waitTtls.push(ttl);
					const emitter = events as unknown as EventEmitter;
					return await new Promise<JobResult>((resolve, reject) => {
						let timer: ReturnType<typeof setTimeout> | undefined;
						function removeListeners() {
							if (timer) clearTimeout(timer);
							emitter.removeListener(`completed:${jobId}`, onCompleted);
							emitter.removeListener(`failed:${jobId}`, onFailed);
						}
						function onCompleted() {
							removeListeners();
							resolve(result as JobResult);
						}
						function onFailed(error: Error) {
							removeListeners();
							reject(error);
						}
						emitter.on(`completed:${jobId}`, onCompleted);
						emitter.on(`failed:${jobId}`, onFailed);
						if (ttl) {
							timer = setTimeout(
								() =>
									onFailed(
										new Error(
											`Job wait timed out before finishing, no finish notification arrived after ${ttl}ms (id=${jobId})`,
										),
									),
								ttl,
							);
						}
						// Immediate results settle at once (BullMQ polls a
						// finished job the same way); a hanging job is only
						// settled by the ttl timer above.
						if (result === "hang") return;
						onCompleted();
					});
				},
			};
		},
	} as unknown as SentinelQueue;

	return {
		queue,
		queueEvents,
		queueEventsEmitter,
		addCalls,
		waitCalls,
		waitTtls,
	};
}

const request: JobExecutionRequest = {
	worker: "torn:abroad_stocks",
	correlationId: "scheduled:torn:abroad_stocks-1000-0",
	scheduledAt: 1000,
};

describe("QueuedExecutor", () => {
	test("enqueues the cycle under the per-worker scheduled job ID with one attempt", async () => {
		const fake = createFakeQueue({ ok: true, data: 3 });
		const executor = new QueuedExecutor({
			createQueue: () => fake.queue,
			createQueueEvents: () => fake.queueEvents,
		});

		await executor.execute(request);

		expect(fake.addCalls).toHaveLength(1);
		const call = fake.addCalls[0];
		expect(call?.name).toBe(request.worker);
		expect(call?.envelope.name).toBe(request.worker);
		expect(call?.envelope.correlationId).toBe(request.correlationId);
		expect(call?.envelope.enqueuedAt).toBeGreaterThan(0);
		// Per-worker dedupe: the job ID is stable per worker (not per cycle),
		// and the job removes itself on finish so the ID frees for the next
		// tick while duplicate enqueues of the current tick collapse.
		expect(call?.options.jobId).toBe(scheduledJobId(request.worker));
		expect(call?.options.jobId).toBe("scheduled-torn-abroad_stocks");
		// attempts:1/removeOnFail:true is intentional for runner-origin
		// jobs (runner owns retry; a retained failed job would swallow
		// the next tick under this dedupe id) — BullMQ attempts/backoff
		// belong to the future WP3 templates, not this path.
		expect(call?.options.attempts).toBe(1);
		expect(call?.options.removeOnComplete).toBe(true);
		expect(call?.options.removeOnFail).toBe(true);
		expect(fake.waitCalls[0]).toBe(fake.queueEvents);
	});

	// Regression: BullMQ rejects custom job IDs containing ":" unless
	// they split into exactly 3 parts. `scheduled:stocks:ml:train`
	// (4 parts) threw "Custom Id cannot contain :" on every enqueue —
	// that worker never ran and the scheduler health stayed degraded.
	test("scheduledJobId never contains a colon (two-colon worker ids included)", () => {
		expect(scheduledJobId("stocks:ml:train")).toBe("scheduled-stocks-ml-train");
		expect(scheduledJobId("stocks:ml:train")).not.toContain(":");
		expect(scheduledJobId("subversive:contract")).toBe(
			"scheduled-subversive-contract",
		);
	});

	test("isSchedulerOriginJob accepts both the new and legacy scheduled prefixes", async () => {
		const { isSchedulerOriginJob } = await import("../src/timeouts");
		expect(isSchedulerOriginJob({ id: "scheduled-stocks-ml-train" })).toBe(
			true,
		);
		expect(isSchedulerOriginJob({ id: "scheduled:subversive:contract" })).toBe(
			true,
		);
		expect(isSchedulerOriginJob({ id: "oneoff-request-1" })).toBe(false);
		expect(
			isSchedulerOriginJob({
				id: "repeat:stocks-ml-health:1796651021844",
				repeatJobKey: "repeat:stocks-ml-health",
			}),
		).toBe(true);
	});

	// Regression: a fast job can finish (and be removed by
	// removeOnComplete/removeOnFail) before BullMQ's `waitUntilFinished`
	// registers its listeners and polls `isFinished`, which then throws
	// "Missing key for job … isFinished" instead of settling with the
	// real outcome. The executor's pre-add completed/failed listeners
	// must recover the true outcome. Observed in prod at boot on
	// retal_tracker / hit_counter / attack_validator.
	function createMissingKeyFake(
		outcome:
			| { type: "completed"; returnvalue: JobResult }
			| { type: "failed"; failedReason: string },
		emitDelayMs = 0,
	) {
		const emitter = new EventEmitter();
		const queueEvents = emitter as unknown as QueueEvents;
		const queue = {
			async add(
				_name: string,
				_envelope: JobEnvelope,
				options: { jobId: string },
			) {
				const jobId = options.jobId;
				const emit = () => {
					if (outcome.type === "completed") {
						emitter.emit(`completed:${jobId}`, {
							jobId,
							returnvalue: outcome.returnvalue,
						});
					} else {
						emitter.emit(`failed:${jobId}`, {
							jobId,
							failedReason: outcome.failedReason,
						});
					}
				};
				if (emitDelayMs > 0) setTimeout(emit, emitDelayMs);
				else queueMicrotask(emit);
				return {
					async waitUntilFinished() {
						throw new Error(
							`Missing key for job bull:sentinel-fast:${jobId}. isFinished`,
						);
					},
				};
			},
		} as unknown as SentinelQueue;
		return { queue, queueEvents, emitter };
	}

	test("recovers the completed result when waitUntilFinished dies with Missing key isFinished", async () => {
		const fake = createMissingKeyFake({
			type: "completed",
			returnvalue: { ok: true, data: 3 },
		});
		const executor = new QueuedExecutor({
			createQueue: () => fake.queue,
			createQueueEvents: () => fake.queueEvents,
		});

		await expect(executor.execute(request)).resolves.toBe(3);
		expect(
			fake.emitter.listenerCount("completed:scheduled-torn-abroad_stocks"),
		).toBe(0);
		expect(
			fake.emitter.listenerCount("failed:scheduled-torn-abroad_stocks"),
		).toBe(0);
	});

	test("recovers a completion delivered after the Missing-key rejection (stream lag grace)", async () => {
		// Prod-shaped lag (retal_tracker): BullMQ's poll throws before
		// the QueueEvents stream delivers the completed event; the
		// executor must wait briefly for delivery instead of failing
		// the cycle spuriously.
		const fake = createMissingKeyFake(
			{ type: "completed", returnvalue: { ok: true, data: 7 } },
			40,
		);
		const executor = new QueuedExecutor({
			createQueue: () => fake.queue,
			createQueueEvents: () => fake.queueEvents,
		});

		await expect(executor.execute(request)).resolves.toBe(7);
	});

	test("recovers the worker failure reason when waitUntilFinished dies with Missing key isFinished", async () => {
		const fake = createMissingKeyFake({
			type: "failed",
			failedReason: "handler exploded",
		});
		const executor = new QueuedExecutor({
			createQueue: () => fake.queue,
			createQueueEvents: () => fake.queueEvents,
		});

		await expect(executor.execute(request)).rejects.toThrow(JobResultError);
		await expect(executor.execute(request)).rejects.toThrow("handler exploded");
	});

	test("dedupes repeat enqueues of the same worker onto one scheduled job ID", async () => {
		const fake = createFakeQueue({ ok: true, data: 3 });
		const executor = new QueuedExecutor({
			createQueue: () => fake.queue,
			createQueueEvents: () => fake.queueEvents,
		});

		await executor.execute(request);
		await executor.execute({
			...request,
			correlationId: "scheduled:torn:abroad_stocks-2000-1",
		});

		expect(fake.addCalls).toHaveLength(2);
		expect(fake.addCalls[0]?.options.jobId).toBe(
			"scheduled-torn-abroad_stocks",
		);
		expect(fake.addCalls[1]?.options.jobId).toBe(
			"scheduled-torn-abroad_stocks",
		);
		// Correlation IDs remain per-cycle for tracing.
		expect(fake.addCalls[0]?.envelope.correlationId).toBe(
			request.correlationId,
		);
		expect(fake.addCalls[1]?.envelope.correlationId).toBe(
			"scheduled:torn:abroad_stocks-2000-1",
		);
	});

	test("routes queue and queue-events creation through the executor's lane", async () => {
		const fake = createFakeQueue({ ok: true, data: 3 });
		const queueLanes: JobLane[] = [];
		const eventsLanes: JobLane[] = [];
		const slow = new QueuedExecutor({
			lane: "slow",
			createQueue: (lane) => {
				queueLanes.push(lane);
				return fake.queue;
			},
			createQueueEvents: (lane) => {
				eventsLanes.push(lane);
				return fake.queueEvents;
			},
		});
		expect(slow.lane).toBe("slow");

		await slow.execute(request);

		expect(queueLanes).toEqual(["slow"]);
		expect(eventsLanes).toEqual(["slow"]);

		const standard = new QueuedExecutor({
			createQueue: (lane) => {
				queueLanes.push(lane);
				return fake.queue;
			},
			createQueueEvents: () => fake.queueEvents,
		});
		expect(standard.lane).toBe("standard");
		await standard.execute(request);
		expect(queueLanes).toEqual(["slow", "standard"]);
	});

	test("forwards the request deadline into the envelope for the worker", async () => {
		const fake = createFakeQueue({ ok: true, data: 3 });
		const executor = new QueuedExecutor({
			createQueue: () => fake.queue,
			createQueueEvents: () => fake.queueEvents,
		});

		await executor.execute({ ...request, deadlineAt: 123_456 });

		expect(fake.addCalls[0]?.envelope.deadlineAt).toBe(123_456);
	});

	test("omits the deadline from the envelope when the request has none", async () => {
		const fake = createFakeQueue({ ok: true, data: 3 });
		const executor = new QueuedExecutor({
			createQueue: () => fake.queue,
			createQueueEvents: () => fake.queueEvents,
		});

		await executor.execute(request);

		expect(fake.addCalls[0]?.envelope.deadlineAt).toBeUndefined();
		expect("deadlineAt" in (fake.addCalls[0]?.envelope ?? {})).toBe(false);
	});

	test("derives the waitUntilFinished TTL from deadlineAt", async () => {
		const fake = createFakeQueue({ ok: true, data: 3 });
		const executor = new QueuedExecutor({
			createQueue: () => fake.queue,
			createQueueEvents: () => fake.queueEvents,
		});

		// Future deadline: ttl is the remaining budget at wait time.
		await executor.execute({ ...request, deadlineAt: Date.now() + 60_000 });
		const futureTtl = fake.waitTtls[0];
		expect(futureTtl).toBeGreaterThan(59_000);
		expect(futureTtl).toBeLessThanOrEqual(60_000);

		// No deadline: no ttl, the wait is unbounded as before.
		await executor.execute(request);
		expect(fake.waitTtls[1]).toBeUndefined();

		// Already-past deadline: clamped to 1ms (BullMQ only arms its
		// timer for a truthy ttl, so 0 would never expire).
		await executor.execute({ ...request, deadlineAt: Date.now() - 1_000 });
		expect(fake.waitTtls[2]).toBe(1);
	});

	test("does not leak QueueEvents listeners after the TTL expires", async () => {
		const fake = createFakeQueue("hang");
		const executor = new QueuedExecutor({
			createQueue: () => fake.queue,
			createQueueEvents: () => fake.queueEvents,
		});
		const jobId = scheduledJobId(request.worker);

		const pending = executor.execute({
			...request,
			deadlineAt: Date.now() + 25,
		});
		// Let the (fake) enqueue resolve and BullMQ register its listeners.
		// Two listeners per event: BullMQ's wait listener plus the
		// executor's pre-add outcome listeners (failed attribution +
		// completed capture for the Missing-key isFinished race).
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(fake.queueEventsEmitter.listenerCount(`completed:${jobId}`)).toBe(2);
		expect(fake.queueEventsEmitter.listenerCount(`failed:${jobId}`)).toBe(2);
		expect(fake.waitTtls[0]).toBeGreaterThan(0);
		expect(fake.waitTtls[0]).toBeLessThanOrEqual(25);

		await expect(pending).rejects.toThrow("timed out");

		// The ttl settle must have removed the listeners BullMQ registered
		// on the shared event stream, not left them behind per cycle.
		expect(fake.queueEventsEmitter.listenerCount(`completed:${jobId}`)).toBe(0);
		expect(fake.queueEventsEmitter.listenerCount(`failed:${jobId}`)).toBe(0);
	});

	test("unwraps a successful JobResult", async () => {
		const fake = createFakeQueue({ ok: true, data: 42, durationMs: 5 });
		const executor = new QueuedExecutor({
			createQueue: () => fake.queue,
			createQueueEvents: () => fake.queueEvents,
		});

		const result = await executor.execute(request);

		expect(result).toBe(42);
	});

	test("throws the JobResult error when the worker reports ok:false", async () => {
		const fake = createFakeQueue({
			ok: false,
			error: "handler exploded",
			durationMs: 2,
		});
		const executor = new QueuedExecutor({
			createQueue: () => fake.queue,
			createQueueEvents: () => fake.queueEvents,
		});

		await expect(executor.execute(request)).rejects.toThrow("handler exploded");
	});

	test("marks ok:false failures as JobResultError, but not a missing result", async () => {
		// Callers (the scheduler runner) use the marker to avoid
		// re-reporting failures the worker already reported itself.
		const reportedFake = createFakeQueue({
			ok: false,
			error: "handler exploded",
			durationMs: 2,
		});
		const reportedExecutor = new QueuedExecutor({
			createQueue: () => reportedFake.queue,
			createQueueEvents: () => reportedFake.queueEvents,
		});
		let reportedError: unknown;
		try {
			await reportedExecutor.execute(request);
		} catch (err) {
			reportedError = err;
		}
		expect(reportedError).toBeInstanceOf(JobResultError);
		expect((reportedError as JobResultError).jobName).toBe(request.worker);

		const missingFake = createFakeQueue(undefined);
		const missingExecutor = new QueuedExecutor({
			createQueue: () => missingFake.queue,
			createQueueEvents: () => missingFake.queueEvents,
		});
		let missingError: unknown;
		try {
			await missingExecutor.execute(request);
		} catch (err) {
			missingError = err;
		}
		expect(missingError).toBeInstanceOf(Error);
		expect(missingError).not.toBeInstanceOf(JobResultError);
	});

	test("throws when a worker returns no JobResult", async () => {
		const fake = createFakeQueue(undefined);
		const executor = new QueuedExecutor({
			createQueue: () => fake.queue,
			createQueueEvents: () => fake.queueEvents,
		});

		await expect(executor.execute(request)).rejects.toThrow(
			"finished without a result",
		);
	});

	// WP1/gate G1: scheduler-origin failures are thrown by the worker
	// processor, so BullMQ records a failed job and `waitUntilFinished`
	// rejects with the failedReason message. The executor maps that
	// rejection back to JobResultError (worker already reported it).
	test("maps a failed-job rejection back to JobResultError", async () => {
		const fake = createFakeQueue("hang");
		// Replace the fake job's wait with BullMQ's failed-job shape: a
		// rejection carrying only the thrown error's message.
		const rejectingQueue = {
			async add() {
				return {
					async waitUntilFinished() {
						throw new Error("handler exploded downstream");
					},
				};
			},
		} as unknown as SentinelQueue;
		const executor = new QueuedExecutor({
			createQueue: () => rejectingQueue,
			createQueueEvents: () => fake.queueEvents,
		});

		let caught: unknown;
		try {
			await executor.execute(request);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(JobResultError);
		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).message).toBe("handler exploded downstream");
		expect((caught as JobResultError).jobName).toBe(request.worker);
	});

	// The wait's own TTL expiry is this executor's timeout, not a
	// worker-reported failure: it must stay a plain Error (and is already
	// suppressed scheduler-side via the runner's timedOut path).
	// M1 regression: infrastructure rejections from the wait (Redis /
	// queue stream failures) were previously mapped to JobResultError
	// like every other rejection, silencing them scheduler-side.
	test("keeps Redis/queue infra rejections as plain errors, not JobResultError", async () => {
		const fake = createFakeQueue("hang");
		const infraQueue = {
			async add() {
				return {
					async waitUntilFinished() {
						throw new Error("Connection is closed.");
					},
				};
			},
		} as unknown as SentinelQueue;
		const executor = new QueuedExecutor({
			createQueue: () => infraQueue,
			createQueueEvents: () => fake.queueEvents,
		});

		let caught: unknown;
		try {
			await executor.execute(request);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(Error);
		expect(caught).not.toBeInstanceOf(JobResultError);
		expect((caught as Error).message).toBe("Connection is closed.");
		// The attribution listener must not leak on this path either.
		expect(
			fake.queueEventsEmitter.listenerCount(
				`failed:${scheduledJobId(request.worker)}`,
			),
		).toBe(0);
	});

	// The `failed:<jobId>` event is authoritative worker-reported
	// evidence: it wins even when the failedReason mentions Redis.
	test("maps rejections preceded by a failed event to JobResultError even for infra-shaped messages", async () => {
		const fake = createFakeQueue("hang");
		const jobId = scheduledJobId(request.worker);
		const failedEventQueue = {
			async add() {
				return {
					async waitUntilFinished(events: QueueEvents) {
						(events as unknown as EventEmitter).emit(`failed:${jobId}`, {
							failedReason: "Redis connection lost in handler",
						});
						throw new Error("Redis connection lost in handler");
					},
				};
			},
		} as unknown as SentinelQueue;
		const executor = new QueuedExecutor({
			createQueue: () => failedEventQueue,
			createQueueEvents: () => fake.queueEvents,
		});

		let caught: unknown;
		try {
			await executor.execute(request);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(JobResultError);
		expect((caught as Error).message).toBe("Redis connection lost in handler");
	});

	// A rejection while the job is still active is not a worker-reported
	// failure (e.g. the event stream dropped): keep it plain.
	test("keeps rejections for still-active jobs as plain errors", async () => {
		const fake = createFakeQueue("hang");
		const activeQueue = {
			async add() {
				return {
					async waitUntilFinished() {
						throw new Error("stream reset");
					},
					async getState() {
						return "active";
					},
				};
			},
		} as unknown as SentinelQueue;
		const executor = new QueuedExecutor({
			createQueue: () => activeQueue,
			createQueueEvents: () => fake.queueEvents,
		});

		let caught: unknown;
		try {
			await executor.execute(request);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(Error);
		expect(caught).not.toBeInstanceOf(JobResultError);
	});

	// A5 regression: the attribution listener is registered before
	// `queue.add`, so a job that fails fast enough to emit its `failed`
	// event during enqueue is still attributed as worker-reported even
	// when its message is infra-shaped.
	test("attributes a fast-failing job whose failed event fires during add", async () => {
		const fake = createFakeQueue("hang");
		const jobId = scheduledJobId(request.worker);
		const fastFailQueue = {
			async add() {
				(fake.queueEvents as unknown as EventEmitter).emit(
					`failed:${jobId}`,
					new Error("Redis connection lost in handler"),
				);
				return {
					async waitUntilFinished() {
						throw new Error("Redis connection lost in handler");
					},
				};
			},
		} as unknown as SentinelQueue;
		const executor = new QueuedExecutor({
			createQueue: () => fastFailQueue,
			createQueueEvents: () => fake.queueEvents,
		});

		await expect(executor.execute(request)).rejects.toBeInstanceOf(
			JobResultError,
		);
		expect(fake.queueEventsEmitter.listenerCount(`failed:${jobId}`)).toBe(0);
	});

	// A5 regression: a handler error that merely mentions "redis" (bare,
	// no connection failure) with no failed event is worker-reported,
	// not infra — the bare `/redis/` alternative was dropped.
	test("maps handler errors merely mentioning redis to JobResultError", async () => {
		const fake = createFakeQueue("hang");
		const mentionQueue = {
			async add() {
				return {
					async waitUntilFinished() {
						throw new Error("handler failed reading redis cache key");
					},
				};
			},
		} as unknown as SentinelQueue;
		const executor = new QueuedExecutor({
			createQueue: () => mentionQueue,
			createQueueEvents: () => fake.queueEvents,
		});

		let caught: unknown;
		try {
			await executor.execute(request);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(JobResultError);
		expect((caught as Error).message).toBe(
			"handler failed reading redis cache key",
		);
	});

	// Unknown-state corner: no failed event, the job is gone
	// (`removeOnFail`), and the message is a generic Redis failure that
	// the narrow infra regex does not match. The wider unknown-state
	// net must keep this plain (reported), not worker-reported
	// (Sentry-suppressed) — a duplicate report beats a silenced outage.
	test("keeps generic Redis rejections for unknown-state jobs as plain errors", async () => {
		const fake = createFakeQueue("hang");
		const unknownStateQueue = {
			async add() {
				return {
					async waitUntilFinished() {
						throw new Error("failed talking to redis");
					},
					async getState() {
						return "unknown";
					},
				};
			},
		} as unknown as SentinelQueue;
		const executor = new QueuedExecutor({
			createQueue: () => unknownStateQueue,
			createQueueEvents: () => fake.queueEvents,
		});

		let caught: unknown;
		try {
			await executor.execute(request);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(Error);
		expect(caught).not.toBeInstanceOf(JobResultError);
		expect((caught as Error).message).toBe("failed talking to redis");
	});

	// The wider net is unknown-state-only: an unknown-state rejection
	// whose message never mentions Redis stays worker-reported, and a
	// positively `failed` job state stays worker-reported even when
	// the message mentions Redis generically.
	test("unknown-state widening does not swallow non-Redis or failed-state rejections", async () => {
		const fake = createFakeQueue("hang");
		const makeExecutor = (message: string, state: string) =>
			new QueuedExecutor({
				createQueue: () =>
					({
						async add() {
							return {
								async waitUntilFinished() {
									throw new Error(message);
								},
								async getState() {
									return state;
								},
							};
						},
					}) as unknown as SentinelQueue,
				createQueueEvents: () => fake.queueEvents,
			});

		let unknownCaught: unknown;
		try {
			await makeExecutor("handler exploded downstream", "unknown").execute(
				request,
			);
		} catch (err) {
			unknownCaught = err;
		}
		expect(unknownCaught).toBeInstanceOf(JobResultError);

		let failedCaught: unknown;
		try {
			await makeExecutor("failed talking to redis", "failed").execute(request);
		} catch (err) {
			failedCaught = err;
		}
		expect(failedCaught).toBeInstanceOf(JobResultError);
	});

	test("keeps wait TTL expiries as plain errors, not JobResultError", async () => {
		const fake = createFakeQueue("hang");
		const executor = new QueuedExecutor({
			createQueue: () => fake.queue,
			createQueueEvents: () => fake.queueEvents,
		});

		let caught: unknown;
		try {
			await executor.execute({
				...request,
				deadlineAt: Date.now() + 10,
			});
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(Error);
		expect(caught).not.toBeInstanceOf(JobResultError);
		expect((caught as Error).message).toContain("timed out");
	});
});
