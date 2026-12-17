import { describe, expect, test } from "bun:test";

import { decideEdgeAlert } from "../src/handlers/stocks/alerts.handler";

const NOW = 1_000_000_000_000;
const COOLDOWN_MS = 60 * 60_000;

function decide(
	overrides: Partial<Parameters<typeof decideEdgeAlert>[0]> = {},
) {
	return decideEdgeAlert({
		previous: undefined,
		holds: false,
		reset: false,
		firedAt: undefined,
		now: NOW,
		cooldownMs: COOLDOWN_MS,
		...overrides,
	});
}

describe("capital alert edge gate", () => {
	test("seeds an already-true condition without alerting on boot", () => {
		const decision = decide({ previous: undefined, holds: true });
		expect(decision.fire).toBe(false);
		expect(decision.wasTrue).toBe(true);
		expect(decision.firedAt).toBeUndefined();
	});

	test("fires on a rising edge then stays quiet while it holds", () => {
		const rising = decide({ previous: false, holds: true });
		expect(rising.fire).toBe(true);
		expect(rising.firedAt).toBe(NOW);
		const sustained = decide({
			previous: true,
			holds: true,
			firedAt: NOW,
			now: NOW + 10 * 60_000,
		});
		expect(sustained.fire).toBe(false);
		expect(sustained.wasTrue).toBe(true);
	});

	test("does not re-arm inside the hysteresis band", () => {
		const decision = decide({ previous: true, holds: false, reset: false });
		expect(decision.fire).toBe(false);
		expect(decision.wasTrue).toBe(true);
	});

	test("cooldown suppresses a quick re-cross but still arms it", () => {
		const rearmed = decide({ previous: true, holds: false, reset: true });
		expect(rearmed.wasTrue).toBe(false);
		const recross = decide({
			previous: false,
			holds: true,
			firedAt: NOW,
			now: NOW + 30 * 60_000,
		});
		expect(recross.fire).toBe(false);
		expect(recross.wasTrue).toBe(true);
	});

	test("fires again only after a reset and an elapsed cooldown", () => {
		const reset = decide({ previous: true, holds: false, reset: true });
		const recross = decide({
			previous: reset.wasTrue,
			holds: true,
			firedAt: NOW,
			now: NOW + COOLDOWN_MS + 1_000,
		});
		expect(recross.fire).toBe(true);
		expect(recross.firedAt).toBe(NOW + COOLDOWN_MS + 1_000);
	});

	test("keeps state untouched when there is no signal to judge", () => {
		const decision = decide({ previous: false, holds: false, reset: false });
		expect(decision.fire).toBe(false);
		expect(decision.wasTrue).toBe(false);
		expect(decision.firedAt).toBeUndefined();
	});
});
