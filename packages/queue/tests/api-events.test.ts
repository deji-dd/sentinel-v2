import { describe, expect, test } from "bun:test";

import {
	API_EVENT_QUEUE_NAME,
	enqueueApiEvent,
	type JobEnvelope,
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

const hitCountsUpdate = {
	factionId: 2013,
	warId: 123,
	counts: { "555": 7 },
	updatedAt: 1_800_000_000_000,
};

describe("enqueueApiEvent", () => {
	test("enqueues the data as the envelope payload under the action name", async () => {
		const fake = createFakeQueue();

		await enqueueApiEvent(
			"subversive_hit_counts_updated",
			hitCountsUpdate,
			"subversive_hit_counts_updated:2013:123",
			{ createQueue: () => fake.queue },
		);

		expect(fake.addCalls).toHaveLength(1);
		const call = fake.addCalls[0];
		expect(call?.name).toBe("subversive_hit_counts_updated");
		expect(call?.envelope.name).toBe("subversive_hit_counts_updated");
		expect(call?.envelope.correlationId).toBe(
			"subversive_hit_counts_updated:2013:123",
		);
		expect(call?.envelope.payload).toEqual(hitCountsUpdate);
		expect(call?.envelope.enqueuedAt).toBeGreaterThan(0);
	});

	test("uses the correlation ID as the job ID with one attempt and removal on completion/failure", async () => {
		const fake = createFakeQueue();
		const correlationId = "subversive_hit_counts_updated:2013:123";

		await enqueueApiEvent(
			"subversive_hit_counts_updated",
			hitCountsUpdate,
			correlationId,
			{
				createQueue: () => fake.queue,
			},
		);

		expect(fake.addCalls).toHaveLength(1);
		const call = fake.addCalls[0];
		expect(call?.options.jobId).toBe(correlationId);
		expect(call?.options.attempts).toBe(1);
		expect(call?.options.removeOnComplete).toBe(true);
		expect(call?.options.removeOnFail).toBe(true);
	});

	test("generates a correlation ID when none is supplied", async () => {
		const fake = createFakeQueue();

		await enqueueApiEvent(
			"subversive_hit_counts_updated",
			hitCountsUpdate,
			undefined,
			{
				createQueue: () => fake.queue,
			},
		);

		expect(fake.addCalls).toHaveLength(1);
		const call = fake.addCalls[0];
		expect(call?.envelope.correlationId).toBeTruthy();
		expect(call?.options.jobId).toBe(call?.envelope.correlationId);
		expect(call?.options.attempts).toBe(1);
		expect(call?.options.removeOnComplete).toBe(true);
		expect(call?.options.removeOnFail).toBe(true);
	});

	test("targets the api-events queue", () => {
		expect(API_EVENT_QUEUE_NAME).toBe("api-events");
	});
});
