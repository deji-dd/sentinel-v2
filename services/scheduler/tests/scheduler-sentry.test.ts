import { afterEach, describe, expect, test } from "bun:test";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

import { type JobExecutor, JobResultError } from "@sentinel/queue";
import { flushSentry, initSentry, resetSentryForTests } from "@sentinel/sentry";

import { ScheduledRunner } from "../src/lib/scheduler";

/**
 * Scheduler-runner reporting: genuine runner failures reach the fake DSN
 * tagged with the worker/job name, while `ok: false` JobResults already
 * reported by the worker (`JobResultError`) and runner timeouts do not.
 */
/** Sentry envelopes may arrive gzip/deflate/brotli-compressed. */
async function decodeBody(req: Request): Promise<string> {
	const buffer = new Uint8Array(await req.arrayBuffer());
	const encoding = req.headers.get("content-encoding") ?? "";
	if (encoding.includes("gzip") || (buffer[0] === 0x1f && buffer[1] === 0x8b)) {
		return gunzipSync(buffer).toString("utf8");
	}
	if (encoding.includes("deflate")) {
		return inflateSync(buffer).toString("utf8");
	}
	if (encoding.includes("br")) {
		return brotliDecompressSync(buffer).toString("utf8");
	}
	return new TextDecoder().decode(buffer);
}

function startFakeDsn() {
	const bodies: string[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			bodies.push(await decodeBody(req));
			return Response.json({ id: "fake-event-id" });
		},
	});
	return {
		server,
		bodies,
		dsn: `http://publickey@127.0.0.1:${server.port}/1`,
	};
}

type FakeEvent = {
	exception?: { values?: { value?: string }[] };
	tags?: Record<string, string> | [string, string][];
};

function parseEvents(bodies: string[]): FakeEvent[] {
	const events: FakeEvent[] = [];
	for (const body of bodies) {
		const lines = body.split("\n");
		for (let i = 0; i + 1 < lines.length; i++) {
			try {
				const header = JSON.parse(lines[i] ?? "") as { type?: string };
				if (header.type === "event") {
					events.push(JSON.parse(lines[i + 1] ?? "") as FakeEvent);
				}
			} catch {
				// Not an envelope header line; keep scanning.
			}
		}
	}
	return events;
}

function eventTags(event: FakeEvent): Record<string, string> {
	return Array.isArray(event.tags)
		? Object.fromEntries(event.tags)
		: (event.tags ?? {});
}

async function waitForEvents(
	bodies: string[],
	timeoutMs = 5_000,
): Promise<FakeEvent[]> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const events = parseEvents(bodies);
		if (events.length > 0) {
			return events;
		}
		await Bun.sleep(25);
	}
	throw new Error(
		`Timed out waiting for a Sentry envelope; captured ${bodies.length} bodies`,
	);
}

async function waitForFailureCount(
	runner: ScheduledRunner,
	count: number,
	timeoutMs = 5_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (runner.getStatus().consecutiveFailures >= count) {
			return;
		}
		await Bun.sleep(10);
	}
	throw new Error(
		`Timed out waiting for runner failure #${count}; status=${JSON.stringify(runner.getStatus())}`,
	);
}

const originalDsn = process.env.SENTRY_DSN;

afterEach(() => {
	resetSentryForTests();
	if (originalDsn === undefined) {
		delete process.env.SENTRY_DSN;
	} else {
		process.env.SENTRY_DSN = originalDsn;
	}
});

describe("ScheduledRunner error reporting", () => {
	test("a genuine executor failure reaches the fake DSN tagged with the job name", async () => {
		const fake = startFakeDsn();
		const worker = "test:sentry-runner";
		const executor: JobExecutor = {
			execute: async () => {
				throw new Error("scheduler runner exploded (sentry)");
			},
		};
		const runner = new ScheduledRunner({
			worker,
			schedule: { type: "interval", seconds: 3600 },
			executor,
		});
		try {
			process.env.SENTRY_DSN = fake.dsn;
			resetSentryForTests();
			expect(initSentry("scheduler")).toBe(true);

			runner.triggerNow();
			await waitForFailureCount(runner, 1);
			expect(await flushSentry(5_000)).toBe(true);

			const events = await waitForEvents(fake.bodies);
			expect(events).toHaveLength(1);
			expect(events[0]?.exception?.values?.[0]?.value).toContain(
				"scheduler runner exploded (sentry)",
			);
			const tags = eventTags(events[0] ?? {});
			expect(tags.job).toBe(worker);
			expect(tags.job_name).toBe(worker);
			expect(tags.worker).toBe(worker);
			expect(tags.service).toBe("scheduler");
		} finally {
			runner.stop();
			resetSentryForTests();
			fake.server.stop(true);
		}
	});

	test("an ok:false JobResultError is not re-reported by the scheduler", async () => {
		const fake = startFakeDsn();
		const worker = "test:sentry-jobresult";
		const executor: JobExecutor = {
			execute: async () => {
				// As QueuedExecutor produces for a worker-reported
				// ok:false: the worker already reported the original
				// handler error, so the scheduler must stay silent.
				throw new JobResultError("handler exploded downstream", worker);
			},
		};
		const runner = new ScheduledRunner({
			worker,
			schedule: { type: "interval", seconds: 3600 },
			executor,
		});
		try {
			process.env.SENTRY_DSN = fake.dsn;
			resetSentryForTests();
			expect(initSentry("scheduler")).toBe(true);

			runner.triggerNow();
			await waitForFailureCount(runner, 1);
			expect(runner.getStatus().lastError).toBe("handler exploded downstream");
			await flushSentry(5_000);
			await Bun.sleep(150);

			expect(parseEvents(fake.bodies)).toHaveLength(0);
			expect(fake.bodies.join("\n")).not.toContain(
				"handler exploded downstream",
			);
		} finally {
			runner.stop();
			resetSentryForTests();
			fake.server.stop(true);
		}
	});

	test("a runner timeout is not reported", async () => {
		const fake = startFakeDsn();
		const worker = "test:sentry-timeout";
		const executor: JobExecutor = {
			execute: async () => {
				await new Promise(() => {});
			},
		};
		const runner = new ScheduledRunner({
			worker,
			schedule: { type: "interval", seconds: 3600 },
			timeoutMs: 50,
			executor,
		});
		try {
			process.env.SENTRY_DSN = fake.dsn;
			resetSentryForTests();
			expect(initSentry("scheduler")).toBe(true);

			runner.triggerNow();
			await waitForFailureCount(runner, 1);
			expect(runner.getStatus().lastError).toContain("timed out after 50ms");
			await flushSentry(5_000);
			await Bun.sleep(150);

			expect(parseEvents(fake.bodies)).toHaveLength(0);
		} finally {
			runner.stop();
			resetSentryForTests();
			fake.server.stop(true);
		}
	});
});
