import { describe, expect, test } from "bun:test";

import {
	enqueueWorkerEvent,
	type JobEnvelope,
	type SentinelQueue,
	WORKER_EVENT_QUEUE_NAME,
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

const bountyDefeated = { targetId: 12345, outcome: "Hospitalized" };

describe("enqueueWorkerEvent", () => {
	test("enqueues the data as the envelope payload under the action name", async () => {
		const fake = createFakeQueue();

		await enqueueWorkerEvent(
			"personal_bounty_defeated",
			bountyDefeated,
			"personal_bounty_defeated:12345",
			{ createQueue: () => fake.queue },
		);

		expect(fake.addCalls).toHaveLength(1);
		const call = fake.addCalls[0];
		expect(call?.name).toBe("personal_bounty_defeated");
		expect(call?.envelope.name).toBe("personal_bounty_defeated");
		expect(call?.envelope.correlationId).toBe("personal_bounty_defeated:12345");
		expect(call?.envelope.payload).toEqual(bountyDefeated);
		expect(call?.envelope.enqueuedAt).toBeGreaterThan(0);
	});

	test("uses the correlation ID as the job ID with one attempt and removal on completion/failure", async () => {
		const fake = createFakeQueue();
		const correlationId = "reset_subversive_recruitment:abc";

		await enqueueWorkerEvent(
			"reset_subversive_recruitment",
			{},
			correlationId,
			{
				createQueue: () => fake.queue,
			},
		);

		expect(fake.addCalls).toHaveLength(1);
		const call = fake.addCalls[0];
		expect(call?.name).toBe("reset_subversive_recruitment");
		expect(call?.envelope.payload).toEqual({});
		expect(call?.options.jobId).toBe(correlationId);
		expect(call?.options.attempts).toBe(1);
		expect(call?.options.removeOnComplete).toBe(true);
		expect(call?.options.removeOnFail).toBe(true);
	});

	test("generates a correlation ID when none is supplied", async () => {
		const fake = createFakeQueue();

		await enqueueWorkerEvent(
			"personal_bounty_defeated",
			bountyDefeated,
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

	test("targets the worker-events queue", () => {
		expect(WORKER_EVENT_QUEUE_NAME).toBe("worker-events");
	});
});
