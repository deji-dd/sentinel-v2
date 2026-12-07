import { describe, expect, test } from "bun:test";

import {
	enqueueSchedulerEvent,
	type JobEnvelope,
	SCHEDULER_EVENT_QUEUE_NAME,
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

describe("enqueueSchedulerEvent", () => {
	test("enqueues the data as the envelope payload under the action name", async () => {
		const fake = createFakeQueue();

		await enqueueSchedulerEvent(
			"force_run_worker",
			{ workerName: "stocks:engine" },
			undefined,
			{ createQueue: () => fake.queue },
		);

		expect(fake.addCalls).toHaveLength(1);
		const call = fake.addCalls[0];
		expect(call?.name).toBe("force_run_worker");
		expect(call?.envelope.name).toBe("force_run_worker");
		expect(call?.envelope.payload).toEqual({ workerName: "stocks:engine" });
		expect(call?.envelope.enqueuedAt).toBeGreaterThan(0);
	});

	test("uses the correlation ID as the job ID with one attempt and removal on completion/failure", async () => {
		const fake = createFakeQueue();

		await enqueueSchedulerEvent(
			"force_run_worker",
			{ workerName: "stocks:engine" },
			"force-run-1",
			{ createQueue: () => fake.queue },
		);

		expect(fake.addCalls).toHaveLength(1);
		const call = fake.addCalls[0];
		expect(call?.envelope.correlationId).toBe("force-run-1");
		expect(call?.options).toEqual({
			jobId: "force-run-1",
			attempts: 1,
			removeOnComplete: true,
			removeOnFail: true,
		});
	});

	test("targets the scheduler-events queue", () => {
		expect(SCHEDULER_EVENT_QUEUE_NAME).toBe("scheduler-events");
	});
});
