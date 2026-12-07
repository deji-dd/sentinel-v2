import { afterEach, describe, expect, test } from "bun:test";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

import {
	captureException,
	captureJobError,
	flushSentry,
	initSentry,
	isExpectedSentryError,
	isSentryEnabled,
	resetSentryForTests,
	resolveTracesSampleRate,
} from "../index";

/**
 * A fake Sentry-protocol (GlitchTip-compatible) DSN endpoint: records
 * every envelope POST so tests can assert what would have been reported.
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
	const paths: string[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			paths.push(new URL(req.url).pathname);
			bodies.push(await decodeBody(req));
			return Response.json({ id: "fake-event-id" });
		},
	});
	return {
		server,
		bodies,
		paths,
		dsn: `http://publickey@127.0.0.1:${server.port}/1`,
	};
}

type FakeEvent = {
	message?: string;
	exception?: { values?: { value?: string }[] };
	tags?: Record<string, string> | [string, string][];
};

/** Extracts every `event` item payload from captured envelope bodies. */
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
	if (Array.isArray(event.tags)) {
		return Object.fromEntries(event.tags);
	}
	return event.tags ?? {};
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

afterEach(async () => {
	resetSentryForTests();
	if (originalDsn === undefined) {
		delete process.env.SENTRY_DSN;
	} else {
		process.env.SENTRY_DSN = originalDsn;
	}
});

describe("resolveTracesSampleRate", () => {
	test("defaults to errors-only (0) and clamps env input to [0, 1]", () => {
		expect(resolveTracesSampleRate(undefined)).toBe(0);
		expect(resolveTracesSampleRate("")).toBe(0);
		expect(resolveTracesSampleRate("not-a-number")).toBe(0);
		expect(resolveTracesSampleRate("-0.5")).toBe(0);
		expect(resolveTracesSampleRate("2")).toBe(0);
		expect(resolveTracesSampleRate("0")).toBe(0);
		expect(resolveTracesSampleRate("0.25")).toBe(0.25);
		expect(resolveTracesSampleRate("1")).toBe(1);
	});
});

describe("SENTRY_DSN gating", () => {
	test("unset DSN is completely inert", async () => {
		delete process.env.SENTRY_DSN;
		resetSentryForTests();

		expect(initSentry("test-service")).toBe(false);
		expect(isSentryEnabled()).toBe(false);
		expect(() =>
			captureException(new Error("should go nowhere")),
		).not.toThrow();
		expect(() =>
			captureJobError(new Error("also nowhere"), "test:job"),
		).not.toThrow();
		expect(isSentryEnabled()).toBe(false);
		expect(await flushSentry()).toBe(true);
	});

	test("blank DSN is inert too", () => {
		process.env.SENTRY_DSN = "   ";
		resetSentryForTests();

		expect(initSentry("test-service")).toBe(false);
		expect(isSentryEnabled()).toBe(false);
	});

	test("expected RPC/deadline timeouts are recognised as unreportable", () => {
		expect(
			isExpectedSentryError(
				new Error('Bot RPC "guild_members" timed out after 10000ms'),
			),
		).toBe(true);
		expect(
			isExpectedSentryError(
				new Error(
					'Job "torn:x" exceeded its deadline (2026-01-01T00:00:00.000Z)',
				),
			),
		).toBe(true);
		expect(
			isExpectedSentryError(
				new Error("Worker 'torn:x' execution timed out after 5000ms"),
			),
		).toBe(true);
		const abort = new Error("aborted");
		abort.name = "AbortError";
		expect(isExpectedSentryError(abort)).toBe(true);
		expect(isExpectedSentryError(new Error("handler exploded"))).toBe(false);
	});

	test("a captured error reaches the (fake) DSN with its tags", async () => {
		const fake = startFakeDsn();
		try {
			process.env.SENTRY_DSN = fake.dsn;
			resetSentryForTests();

			expect(initSentry("test-service")).toBe(true);
			captureException(new Error("fake-dsn probe failure"), {
				tags: { job: "test:probe", job_name: "test:probe" },
			});
			await flushSentry(5_000);

			const events = await waitForEvents(fake.bodies);
			expect(events).toHaveLength(1);
			const event = events[0];
			expect(event?.exception?.values?.[0]?.value).toContain(
				"fake-dsn probe failure",
			);
			const tags = eventTags(event ?? {});
			expect(tags.job).toBe("test:probe");
			expect(tags.job_name).toBe("test:probe");
			expect(tags.service).toBe("test-service");
			expect(fake.paths.some((p) => p.includes("/envelope"))).toBe(true);
		} finally {
			resetSentryForTests();
			fake.server.stop(true);
		}
	});

	test("capture auto-initialises from SENTRY_DSN without an entrypoint init", async () => {
		const fake = startFakeDsn();
		try {
			process.env.SENTRY_DSN = fake.dsn;
			resetSentryForTests();

			captureJobError(
				new Error("auto-init probe failure"),
				"test:auto-init",
				"scheduled:test:auto-init-123-0",
			);
			await flushSentry(5_000);

			const events = await waitForEvents(fake.bodies);
			const tags = eventTags(events[0] ?? {});
			expect(tags.job_name).toBe("test:auto-init");
			expect(tags.correlation_id).toBe("scheduled:test:auto-init-123-0");
			expect(events[0]?.exception?.values?.[0]?.value).toContain(
				"auto-init probe failure",
			);
		} finally {
			resetSentryForTests();
			fake.server.stop(true);
		}
	});

	test("expected timeouts are not reported even when enabled", async () => {
		const fake = startFakeDsn();
		try {
			process.env.SENTRY_DSN = fake.dsn;
			resetSentryForTests();
			expect(initSentry("test-service")).toBe(true);

			captureException(new Error('Worker RPC "claim" timed out after 10000ms'));
			captureJobError(
				new Error(
					'Job "test:x" exceeded its deadline (2026-01-01T00:00:00.000Z)',
				),
				"test:x",
			);
			await flushSentry(5_000);
			// Give any (unexpected) transport a moment to land before
			// asserting nothing arrived.
			await Bun.sleep(150);

			expect(parseEvents(fake.bodies)).toHaveLength(0);
			expect(fake.bodies.join("\n")).not.toContain("timed out after");
		} finally {
			resetSentryForTests();
			fake.server.stop(true);
		}
	});
});
