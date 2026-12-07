import { afterEach, describe, expect, test } from "bun:test";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

import {
	flushSentry,
	initSentry,
	isSentryEnabled,
	resetSentryForTests,
} from "@sentinel/sentry";

import { runQueuedJobHandler } from "../src/job-processor";

/**
 * Acceptance: a thrown worker-handler error reaches a (fake/local)
 * Sentry-protocol DSN — the shape a self-hosted GlitchTip exposes —
 * tagged with the job name; and with `SENTRY_DSN` unset the processor
 * behaves exactly as before (inert, `ok: false` results unchanged).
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

const originalDsn = process.env.SENTRY_DSN;

afterEach(() => {
	resetSentryForTests();
	if (originalDsn === undefined) {
		delete process.env.SENTRY_DSN;
	} else {
		process.env.SENTRY_DSN = originalDsn;
	}
});

describe("runQueuedJobHandler error reporting", () => {
	test("a thrown handler error reaches the fake DSN tagged with the job name", async () => {
		const fake = startFakeDsn();
		try {
			process.env.SENTRY_DSN = fake.dsn;
			resetSentryForTests();
			// Mirrors the worker entrypoint init.
			expect(initSentry("worker")).toBe(true);

			const result = await runQueuedJobHandler({
				name: "test:sentry-handler",
				deadlineAt: Date.now() + 60_000,
				handler: async () => {
					throw new Error("worker handler exploded (sentry acceptance)");
				},
			});

			// Behaviour is unchanged: failure is still an ok:false result.
			expect(result.ok).toBe(false);
			expect(result.error).toBe("worker handler exploded (sentry acceptance)");

			expect(await flushSentry(5_000)).toBe(true);
			const events = await waitForEvents(fake.bodies);
			expect(events).toHaveLength(1);
			expect(events[0]?.exception?.values?.[0]?.value).toContain(
				"worker handler exploded (sentry acceptance)",
			);
			const tags = eventTags(events[0] ?? {});
			expect(tags.job).toBe("test:sentry-handler");
			expect(tags.job_name).toBe("test:sentry-handler");
			expect(tags.service).toBe("worker");
		} finally {
			resetSentryForTests();
			fake.server.stop(true);
		}
	});

	test("an already-passed deadline reports nothing", async () => {
		const fake = startFakeDsn();
		try {
			process.env.SENTRY_DSN = fake.dsn;
			resetSentryForTests();
			expect(initSentry("worker")).toBe(true);

			const result = await runQueuedJobHandler({
				name: "test:sentry-stale",
				deadlineAt: Date.now() - 1_000,
				handler: async () => {
					throw new Error("must not run");
				},
			});

			expect(result.ok).toBe(false);
			expect(result.error).toContain("exceeded its deadline");
			await flushSentry(5_000);
			await Bun.sleep(150);
			expect(parseEvents(fake.bodies)).toHaveLength(0);
		} finally {
			resetSentryForTests();
			fake.server.stop(true);
		}
	});

	test("a handler throwing the deadline abort reason reports nothing", async () => {
		const fake = startFakeDsn();
		try {
			process.env.SENTRY_DSN = fake.dsn;
			resetSentryForTests();
			expect(initSentry("worker")).toBe(true);

			const result = await runQueuedJobHandler({
				name: "test:sentry-aborted",
				deadlineAt: Date.now() + 20,
				handler: async (signal) => {
					await new Promise<void>((resolve) => {
						signal?.addEventListener("abort", () => resolve());
						setTimeout(resolve, 1_000);
					});
					throw signal?.reason;
				},
			});

			expect(result.ok).toBe(false);
			expect(result.error).toContain("exceeded its deadline");
			await flushSentry(5_000);
			await Bun.sleep(150);
			expect(parseEvents(fake.bodies)).toHaveLength(0);
		} finally {
			resetSentryForTests();
			fake.server.stop(true);
		}
	});

	test("unset DSN: thrown handler errors stay ok:false and nothing is initialised", async () => {
		delete process.env.SENTRY_DSN;
		resetSentryForTests();

		const errors: unknown[] = [];
		const result = await runQueuedJobHandler({
			name: "test:sentry-unset",
			deadlineAt: Date.now() + 60_000,
			handler: async () => {
				throw new Error("handler exploded with no DSN");
			},
			onError: (error) => errors.push(error),
		});

		expect(result.ok).toBe(false);
		expect(result.error).toBe("handler exploded with no DSN");
		expect(errors).toHaveLength(1);
		expect(isSentryEnabled()).toBe(false);
	});
});
