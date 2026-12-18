import {
	API_EVENT_QUEUE_NAME,
	BOT_BACKGROUND_EVENT_QUEUE_NAME,
	BOT_EVENT_QUEUE_NAME,
	buildQueueHealthPayload,
	FAST_QUEUE_NAME,
	getApiEventQueue,
	getBotBackgroundEventQueue,
	getBotEventQueue,
	getFastQueue,
	getQueueHealthCounts,
	getSchedulerEventQueue,
	getSlowQueue,
	getStandardQueue,
	getWorkerEventQueue,
	getWorkerRpcQueue,
	SCHEDULER_EVENT_QUEUE_NAME,
	SLOW_QUEUE_NAME,
	STANDARD_QUEUE_NAME,
	WORKER_EVENT_QUEUE_NAME,
	WORKER_RPC_QUEUE_NAME,
} from "@sentinel/queue";
import { tornApi } from "@sentinel/torn-api";
import { Elysia, t } from "elysia";

/**
 * Builds the health payload shared by `/health` and `/api/health`.
 *
 * Alongside the static liveness fields it surfaces per-queue job counts
 * for every queue this process consumes or produces to — including each
 * queue's retained `failed` count (bot-events failures are kept, last
 * 100, instead of vanishing). Liveness and attention are split: queues
 * whose counts cannot be fetched (Redis unreachable) or that have recent
 * failures degrade the service and answer HTTP 503 (the Docker
 * healthcheck is `curl -f`, which cannot fail on a 200 body however
 * worrying its contents are), while retained older failures only set
 * `attentionNeeded: true` on a 200 body so one stale failure cannot
 * mark a live API unhealthy forever.
 */
async function healthResponse(set: { status?: number | string }) {
	const queues = await getQueueHealthCounts({
		[API_EVENT_QUEUE_NAME]: getApiEventQueue(),
		[BOT_EVENT_QUEUE_NAME]: getBotEventQueue(),
		[BOT_BACKGROUND_EVENT_QUEUE_NAME]: getBotBackgroundEventQueue(),
		[WORKER_EVENT_QUEUE_NAME]: getWorkerEventQueue(),
		[WORKER_RPC_QUEUE_NAME]: getWorkerRpcQueue(),
		[SCHEDULER_EVENT_QUEUE_NAME]: getSchedulerEventQueue(),
		[FAST_QUEUE_NAME]: getFastQueue(),
		[STANDARD_QUEUE_NAME]: getStandardQueue(),
		[SLOW_QUEUE_NAME]: getSlowQueue(),
	});
	// Shared payload half of `createHealthServer` (the standalone
	// scheduler/bot/worker healthchecks use the same builder): status,
	// queues and attentionNeeded come from there; the fields below are
	// this route's per-service extras.
	//
	// This endpoint is unauthenticated on the service's one published
	// port, so it is stripped to liveness essentials: no
	// environment/platform/arch/Bun-version fingerprinting, and the
	// limiter snapshot is aggregates-only (no pid/hostname/startedAt
	// and no per-user counters — the internal bot/worker healthchecks
	// keep the full, masked snapshot for operators). Queue counts stay:
	// they are the payload the degraded/attention verdict is computed
	// from, and what an external uptime check needs to distinguish
	// "down" from "up but backlogged".
	const rateLimitStats = tornApi.getRateLimitStats();
	const payload = buildQueueHealthPayload(queues, {
		payload: {
			timestamp: new Date().toISOString(),
			// Per-process Torn limiter instrumentation (waits/breaches); the
			// worker and bot `/health` endpoints expose their own snapshots.
			tornRateLimit: {
				label: rateLimitStats.label,
				maxRequestsPerWindow: rateLimitStats.maxRequestsPerWindow,
				windowMs: rateLimitStats.windowMs,
				totals: rateLimitStats.totals,
			},
		},
	});
	if (payload.status === "degraded") {
		set.status = 503;
	}
	return payload;
}

const healthResponseSchema = t.Object({
	status: t.String(),
	timestamp: t.String(),
	uptime: t.Number(),
	queues: t.Record(
		t.String(),
		t.Union([t.Record(t.String(), t.Number()), t.Null()]),
	),
	attentionNeeded: t.Boolean(),
	// Aggregates only: pid/hostname/startedAt and per-user counters from
	// the full limiter snapshot are intentionally not published here.
	tornRateLimit: t.Object({
		label: t.Union([t.String(), t.Null()]),
		maxRequestsPerWindow: t.Number(),
		windowMs: t.Number(),
		totals: t.Object({
			requests: t.Number(),
			waits: t.Number(),
			totalWaitMs: t.Number(),
			maxWaitMs: t.Number(),
			breaches: t.Number(),
		}),
	}),
});

const healthDetail = {
	summary: "Health Check",
	description:
		"Verifies the operational status of the Sentinel V2 API service.",
};

export const healthRoutes = new Elysia()
	.get("/health", ({ set }) => healthResponse(set), {
		response: healthResponseSchema,
		detail: healthDetail,
	})
	.get("/api/health", ({ set }) => healthResponse(set), {
		response: healthResponseSchema,
		detail: healthDetail,
	});
