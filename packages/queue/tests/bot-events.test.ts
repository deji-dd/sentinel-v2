import { describe, expect, test } from "bun:test";

import {
	BOT_BACKGROUND_EVENT_QUEUE_NAME,
	BOT_EVENT_QUEUE_NAME,
	enqueueBotBackgroundEvent,
	enqueueBotEvent,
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
		removeOnFail: boolean | { count: number };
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

describe("enqueueBotEvent", () => {
	test("enqueues the data as the envelope payload under the action name", async () => {
		const fake = createFakeQueue();

		await enqueueBotEvent("capital_alert", { kind: "test" }, undefined, {
			createQueue: () => fake.queue,
		});

		expect(fake.addCalls).toHaveLength(1);
		const call = fake.addCalls[0];
		expect(call?.name).toBe("capital_alert");
		expect(call?.envelope.name).toBe("capital_alert");
		expect(call?.envelope.payload).toEqual({ kind: "test" });
		expect(call?.envelope.enqueuedAt).toBeGreaterThan(0);
	});

	test("retains the last 100 failed jobs instead of deleting them unseen", async () => {
		const fake = createFakeQueue();

		await enqueueBotEvent("capital_alert", { kind: "test" }, "evt-1", {
			createQueue: () => fake.queue,
		});

		expect(fake.addCalls).toHaveLength(1);
		const call = fake.addCalls[0];
		// No automatic retries (a retry could duplicate a Discord post)…
		expect(call?.options.attempts).toBe(1);
		// …successful deliveries are removed…
		expect(call?.options.removeOnComplete).toBe(true);
		// …but failures are retained for inspection/manual retry and are
		// counted in the bot's /health failed counts.
		expect(call?.options.removeOnFail).toEqual({ count: 100 });
		expect(call?.options.jobId).toBe("evt-1");
	});

	test("targets the bot-events queue", () => {
		expect(BOT_EVENT_QUEUE_NAME).toBe("bot-events");
	});
});

describe("enqueueBotBackgroundEvent", () => {
	test("targets the bot-background-events queue and retains failures", async () => {
		const fake = createFakeQueue();

		await enqueueBotBackgroundEvent(
			"subversive_rw_displays_update",
			{ factionId: 1 },
			"rw-displays:1:war-1",
			{ createQueue: () => fake.queue },
		);

		expect(BOT_BACKGROUND_EVENT_QUEUE_NAME).toBe("bot-background-events");
		expect(fake.addCalls).toHaveLength(1);
		const call = fake.addCalls[0];
		expect(call?.name).toBe("subversive_rw_displays_update");
		expect(call?.options.jobId).toBe("rw-displays:1:war-1");
		expect(call?.options.attempts).toBe(1);
		expect(call?.options.removeOnComplete).toBe(true);
		expect(call?.options.removeOnFail).toEqual({ count: 100 });
	});
});
