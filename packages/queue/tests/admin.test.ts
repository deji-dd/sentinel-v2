import { describe, expect, test } from "bun:test";

import {
	ADMIN_QUEUE_NAMES,
	getQueueJobState,
	inspectQueueJob,
	isAdminQueueName,
	listFailedJobs,
	retryFailedJob,
	type SentinelQueue,
} from "../index";

interface FakeJobOptions {
	id: string;
	name?: string;
	state: string;
	failedReason?: string;
	data?: unknown;
}

function fakeJob(options: FakeJobOptions) {
	const job = {
		id: options.id,
		name: options.name ?? "some_action",
		state: options.state,
		data: options.data ?? { payload: 1 },
		failedReason: options.failedReason,
		attemptsMade: 1,
		timestamp: 1_700_000_000_000,
		processedOn: 1_700_000_001_000,
		finishedOn: 1_700_000_002_000,
		stacktrace: options.failedReason ? [`Error: ${options.failedReason}`] : [],
		retryCalls: [] as string[],
		async getState() {
			return job.state;
		},
		async retry(state?: string) {
			job.retryCalls.push(state ?? "");
			job.state = "waiting";
		},
		async remove() {},
	};
	return job;
}

type FakeJob = ReturnType<typeof fakeJob>;

function fakeQueue(jobs: FakeJob[]) {
	const queue = {
		async getJobs(statuses: string[], start: number, end: number) {
			return jobs
				.filter((job) => statuses.includes(job.state))
				.slice(start, end + 1);
		},
		async getJob(jobId: string) {
			return jobs.find((job) => job.id === jobId);
		},
	} as unknown as SentinelQueue;
	return queue;
}

describe("ADMIN_QUEUE_NAMES registry", () => {
	test("covers all ten queues, including bot-rpc", () => {
		const expected: string[] = [
			"api-events",
			"bot-background-events",
			"bot-events",
			"bot-rpc",
			"scheduler-events",
			"sentinel-fast",
			"sentinel-slow",
			"sentinel-standard",
			"worker-events",
			"worker-rpc",
		];
		expect([...ADMIN_QUEUE_NAMES].sort() as string[]).toEqual(expected.sort());
	});

	test("isAdminQueueName accepts registered names only", () => {
		expect(isAdminQueueName("bot-events")).toBe(true);
		expect(isAdminQueueName("worker-rpc")).toBe(true);
		expect(isAdminQueueName("not-a-queue")).toBe(false);
		expect(isAdminQueueName("")).toBe(false);
		expect(isAdminQueueName("bot-events:extra")).toBe(false);
	});
});

describe("listFailedJobs", () => {
	test("maps retained failed jobs to summaries with a clamped limit", async () => {
		const failed = fakeJob({
			id: "job-1",
			state: "failed",
			failedReason: "boom",
			data: { action: "x" },
		});
		const waiting = fakeJob({ id: "job-2", state: "waiting" });
		const queue = fakeQueue([failed, waiting]);

		const jobs = await listFailedJobs(queue, 10);
		expect(jobs).toEqual([
			{
				id: "job-1",
				name: "some_action",
				failedReason: "boom",
				attemptsMade: 1,
				timestamp: 1_700_000_000_000,
				finishedOn: 1_700_000_002_000,
				data: { action: "x" },
			},
		]);

		// Limit is forwarded as an inclusive BullMQ range.
		const many = Array.from({ length: 5 }, (_, i) =>
			fakeJob({ id: `f-${i}`, state: "failed", failedReason: "x" }),
		);
		expect(await listFailedJobs(fakeQueue(many), 2)).toHaveLength(2);
		expect(await listFailedJobs(fakeQueue(many), 0)).toHaveLength(5);
	});
});

describe("inspectQueueJob / getQueueJobState", () => {
	test("returns the full inspection record for an existing job", async () => {
		const job = fakeJob({
			id: "job-9",
			state: "failed",
			failedReason: "nope",
		});
		const queue = fakeQueue([job]);

		const inspection = await inspectQueueJob(queue, "job-9");
		expect(inspection?.state).toBe("failed");
		expect(inspection?.failedReason).toBe("nope");
		expect(inspection?.stacktrace).toEqual(["Error: nope"]);
		await expect(getQueueJobState(queue, "job-9")).resolves.toEqual({
			jobId: "job-9",
			state: "failed",
		});
	});

	test("returns null for a missing job", async () => {
		const queue = fakeQueue([]);
		await expect(inspectQueueJob(queue, "missing")).resolves.toBeNull();
		await expect(getQueueJobState(queue, "missing")).resolves.toBeNull();
	});
});

describe("retryFailedJob", () => {
	test("retries a failed job exactly once, in the failed state", async () => {
		const job = fakeJob({ id: "job-1", state: "failed" });
		const result = await retryFailedJob(fakeQueue([job]), "job-1");
		expect(result).toEqual({ status: "retried", jobId: "job-1" });
		expect(job.retryCalls).toEqual(["failed"]);
	});

	test("refuses to retry completed, waiting or active jobs", async () => {
		for (const state of ["completed", "waiting", "active", "delayed"]) {
			const job = fakeJob({ id: "job-1", state });
			const result = await retryFailedJob(fakeQueue([job]), "job-1");
			expect(result).toEqual({ status: "not-failed", jobId: "job-1", state });
			expect(job.retryCalls).toEqual([]);
		}
	});

	test("reports a missing job without mutating anything", async () => {
		const result = await retryFailedJob(fakeQueue([]), "ghost");
		expect(result).toEqual({ status: "not-found", jobId: "ghost" });
	});
});
