import { afterEach, describe, expect, test } from "bun:test";

import {
	type HealthchecksHeartbeat,
	startHealthchecksHeartbeat,
} from "../src/lib/healthchecks-heartbeat";

/**
 * The dead-man heartbeat is the external half of scheduler health: it
 * must ping on cadence while healthy, stay silent while degraded (so
 * Healthchecks goes down after its grace window), never throw into
 * the scheduler, and be fully inert without a configured URL.
 */

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

function track(heartbeat: HealthchecksHeartbeat | null): HealthchecksHeartbeat {
	if (heartbeat) cleanups.push(() => heartbeat.stop());
	return heartbeat as HealthchecksHeartbeat;
}

async function waitFor(
	condition: () => boolean,
	timeoutMs = 2_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return;
		await Bun.sleep(5);
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

type FakeResponse = { ok: boolean; status: number };

function fakeFetch(handler: () => FakeResponse | Promise<FakeResponse>) {
	const calls: string[] = [];
	const fetchImpl = (async (input: string) => {
		calls.push(input);
		return handler();
	}) as unknown as typeof fetch;
	return { calls, fetchImpl };
}

const PING_URL = "https://hc-ping.com/00000000-0000-0000-0000-000000000000";

describe("startHealthchecksHeartbeat", () => {
	test("is inert without a ping URL", async () => {
		const { calls, fetchImpl } = fakeFetch(() => ({ ok: true, status: 200 }));

		expect(
			startHealthchecksHeartbeat({
				pingUrl: undefined,
				isDegraded: () => false,
				fetchImpl,
			}),
		).toBeNull();
		expect(
			startHealthchecksHeartbeat({
				pingUrl: "   ",
				isDegraded: () => false,
				fetchImpl,
			}),
		).toBeNull();

		await Bun.sleep(30);
		expect(calls).toHaveLength(0);
	});

	test("disables itself on an invalid ping URL instead of throwing", async () => {
		const { calls, fetchImpl } = fakeFetch(() => ({ ok: true, status: 200 }));

		expect(
			startHealthchecksHeartbeat({
				pingUrl: "not-a-url",
				isDegraded: () => false,
				fetchImpl,
			}),
		).toBeNull();
		expect(
			startHealthchecksHeartbeat({
				pingUrl: "ftp://hc-ping.com/nope",
				isDegraded: () => false,
				fetchImpl,
			}),
		).toBeNull();

		await Bun.sleep(30);
		expect(calls).toHaveLength(0);
	});

	test("pings immediately and on interval while healthy, then stops", async () => {
		const { calls, fetchImpl } = fakeFetch(() => ({ ok: true, status: 200 }));
		const heartbeat = track(
			startHealthchecksHeartbeat({
				pingUrl: PING_URL,
				isDegraded: () => false,
				intervalMs: 15,
				fetchImpl,
			}),
		);

		await waitFor(() => calls.length >= 3);
		expect(calls[0]).toBe(PING_URL);

		heartbeat.stop();
		const settled = calls.length;
		await Bun.sleep(60);
		expect(calls.length).toBe(settled);
		expect(await heartbeat.pingNow()).toBe(false);
	});

	test("stays silent while degraded and resumes when healthy again", async () => {
		const { calls, fetchImpl } = fakeFetch(() => ({ ok: true, status: 200 }));
		let degraded = true;
		const heartbeat = track(
			startHealthchecksHeartbeat({
				pingUrl: PING_URL,
				isDegraded: () => degraded,
				intervalMs: 15,
				fetchImpl,
			}),
		);

		await Bun.sleep(70);
		expect(calls).toHaveLength(0);
		expect(await heartbeat.pingNow()).toBe(false);
		expect(calls).toHaveLength(0);

		degraded = false;
		await waitFor(() => calls.length >= 1);
		expect(await heartbeat.pingNow()).toBe(true);
	});

	test("a rejected or non-OK ping resolves false and the next interval retries", async () => {
		let attempt = 0;
		const { calls, fetchImpl } = fakeFetch(() => {
			attempt++;
			if (attempt === 1) throw new Error("network down");
			if (attempt === 2) return { ok: false, status: 503 };
			return { ok: true, status: 200 };
		});
		const heartbeat = track(
			startHealthchecksHeartbeat({
				pingUrl: PING_URL,
				isDegraded: () => false,
				intervalMs: 15,
				fetchImpl,
			}),
		);

		// Immediate ping hits the rejection; pingNow reports it, never throws.
		expect(await heartbeat.pingNow()).toBe(false);
		await waitFor(() => calls.length >= 3);
	});
});
