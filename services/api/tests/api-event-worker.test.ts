import { describe, expect, test } from "bun:test";

import {
	applySubversiveHitCountsUpdated,
	applySubversiveWarUpdated,
} from "../src/lib/api-event-worker";
import { subversiveTargetCache } from "../src/lib/subversive-target-cache";

const WAR = {
	state: "active",
	warId: 9001,
	start: 1,
	target: 100,
	winner: null,
	opponent: null,
	subversive: null,
	lastUpdated: 1_800_000_000_000,
};

describe("api-event-worker payload validation", () => {
	test("applies a valid war update and ignores a malformed one", () => {
		applySubversiveWarUpdated({
			wars: { "2013": { war: WAR, opponents: [] } },
		});
		expect(subversiveTargetCache.getWarState(2013).warId).toBe(9001);

		applySubversiveWarUpdated({
			wars: { "2013": { war: { bogus: true }, opponents: "nope" } },
		} as never);
		expect(subversiveTargetCache.getWarState(2013).warId).toBe(9001);
	});

	test("ignores hit-count updates with non-numeric counts", () => {
		applySubversiveHitCountsUpdated({
			factionId: 2013,
			warId: 9001,
			counts: { "7": 3 },
		});
		expect(subversiveTargetCache.getUserHitCount(7, 2013)).toBe(3);

		applySubversiveHitCountsUpdated({
			factionId: 2013,
			warId: 9001,
			counts: { "7": "three" },
		} as never);
		expect(subversiveTargetCache.getUserHitCount(7, 2013)).toBe(3);
	});
});
