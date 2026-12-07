import { afterEach, describe, expect, spyOn, test } from "bun:test";

import * as queueModule from "../index";
import {
	enqueueOneOffJob,
	type JobEnvelope,
	type JobLane,
	oneOffJobId,
	type SentinelQueue,
} from "../index";

type AddCall = {
	name: string;
	envelope: JobEnvelope;
	options: {
		jobId: string;
		attempts: number;
		removeOnComplete: boolean;
		removeOnFail: boolean;
		delay?: number;
	};
};

function createFakeQueue() {
	const addCalls: AddCall[] = [];
	const queue = {
		async add(
			name: string,
			envelope: JobEnvelope,
			options: AddCall["options"],
		) {
			addCalls.push({ name, envelope, options });
			return { id: options.jobId };
		},
	} as unknown as SentinelQueue;

	return { queue, addCalls };
}

describe("enqueueOneOffJob", () => {
	let spies: Array<ReturnType<typeof spyOn>> = [];

	afterEach(() => {
		for (const spy of spies) spy.mockRestore();
		spies = [];
	});

	test("enqueues the payload as a named envelope with one attempt and removal on completion/failure", async () => {
		const fake = createFakeQueue();

		await enqueueOneOffJob(
			"slow",
			"reinitialize_crime_ledger",
			{},
			{
				dedupeId: "reinitialize_crime_ledger",
				createQueue: () => fake.queue,
			},
		);

		expect(fake.addCalls).toHaveLength(1);
		const call = fake.addCalls[0];
		expect(call?.name).toBe("reinitialize_crime_ledger");
		expect(call?.envelope.name).toBe("reinitialize_crime_ledger");
		expect(call?.envelope.payload).toEqual({});
		expect(typeof call?.envelope.correlationId).toBe("string");
		expect(call?.envelope.correlationId.length).toBeGreaterThan(0);
		expect(call?.envelope.enqueuedAt).toBeGreaterThan(0);
		expect(call?.options).toEqual({
			jobId: "oneoff-reinitialize_crime_ledger",
			attempts: 1,
			removeOnComplete: true,
			removeOnFail: true,
		});
	});

	test("defaults the dedupe key to the job name when dedupeId is omitted", async () => {
		const fake = createFakeQueue();

		await enqueueOneOffJob(
			"slow",
			"bulk_verification_request",
			{},
			{
				createQueue: () => fake.queue,
			},
		);

		expect(fake.addCalls[0]?.options.jobId).toBe(
			"oneoff-bulk_verification_request",
		);
	});

	test("derives the job ID from dedupeId, collapsing repeat enqueues onto one ID", async () => {
		const fake = createFakeQueue();
		const options = {
			dedupeId: "request-1",
			createQueue: () => fake.queue,
		};

		await enqueueOneOffJob("slow", "bulk_verification_request", {}, options);
		await enqueueOneOffJob("slow", "bulk_verification_request", {}, options);
		await enqueueOneOffJob(
			"slow",
			"bulk_verification_request",
			{},
			{ dedupeId: "request-2", createQueue: () => fake.queue },
		);

		// Same dedupe key -> same job ID (BullMQ returns the waiting/active
		// job instead of duplicating it); a different key -> a fresh job.
		// Removal on completion/failure (asserted above) frees the ID once
		// the job finishes, so a later enqueue publishes again.
		expect(fake.addCalls.map((call) => call.options.jobId)).toEqual([
			oneOffJobId("request-1"),
			oneOffJobId("request-1"),
			oneOffJobId("request-2"),
		]);
		expect(oneOffJobId("request-1")).toBe("oneoff-request-1");
		// BullMQ rejects custom IDs containing ":" (unless exactly 3
		// colon-separated parts): any colon in the dedupe key must be
		// encoded away, or every enqueue throws.
		expect(oneOffJobId("a:b:c")).toBe("oneoff-a-b-c");
		expect(oneOffJobId("a:b:c")).not.toContain(":");
		for (const call of fake.addCalls) {
			expect(call.options.removeOnComplete).toBe(true);
			expect(call.options.removeOnFail).toBe(true);
			expect(call.options.attempts).toBe(1);
		}
	});

	test("stamps a caller-supplied correlationId on the envelope", async () => {
		const fake = createFakeQueue();

		await enqueueOneOffJob(
			"slow",
			"bulk_verification_request",
			{ requestId: "request-1" },
			{
				dedupeId: "request-1",
				correlationId: "request-1",
				createQueue: () => fake.queue,
			},
		);

		expect(fake.addCalls[0]?.envelope.correlationId).toBe("request-1");
		expect(fake.addCalls[0]?.options.jobId).toBe("oneoff-request-1");
	});

	test("passes delayMs through as BullMQ delay (bootRun bootstrap)", async () => {
		const fake = createFakeQueue();

		await enqueueOneOffJob(
			"slow",
			"stocks:history",
			{},
			{
				dedupeId: "scheduled-stocks-history",
				delayMs: 15_000,
				createQueue: () => fake.queue,
			},
		);

		expect(fake.addCalls[0]?.options.delay).toBe(15_000);
		expect(fake.addCalls[0]?.options.jobId).toBe(
			"oneoff-scheduled-stocks-history",
		);
	});

	test("routes the enqueue to the requested lane's queue factory", async () => {
		const fake = createFakeQueue();
		const lanes: JobLane[] = [];

		await enqueueOneOffJob(
			"slow",
			"some_job",
			{},
			{
				createQueue: (lane) => {
					lanes.push(lane);
					return fake.queue;
				},
			},
		);
		await enqueueOneOffJob(
			"fast",
			"other_job",
			{},
			{
				createQueue: (lane) => {
					lanes.push(lane);
					return fake.queue;
				},
			},
		);

		expect(lanes).toEqual(["slow", "fast"]);
	});

	test("defaults to the lane's shared producer queue", async () => {
		const fake = createFakeQueue();
		const lanes: JobLane[] = [];
		spies.push(
			spyOn(queueModule, "getLaneQueue").mockImplementation((lane) => {
				lanes.push(lane);
				return fake.queue;
			}),
		);

		await enqueueOneOffJob("slow", "some_job", {});

		expect(lanes).toEqual(["slow"]);
		expect(fake.addCalls).toHaveLength(1);
		expect(fake.addCalls[0]?.name).toBe("some_job");
	});

	test("propagates queue failures to the caller", async () => {
		const failingQueue = {
			async add() {
				throw new Error("redis down");
			},
		} as unknown as SentinelQueue;

		await expect(
			enqueueOneOffJob(
				"slow",
				"some_job",
				{},
				{
					createQueue: () => failingQueue,
				},
			),
		).rejects.toThrow("redis down");
	});
});
