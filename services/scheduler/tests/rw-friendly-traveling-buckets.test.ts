import { describe, expect, it } from "bun:test";

import {
	buildFriendlyTravelingSignature,
	classifyFriendlyTraveling,
	type TravelRosterMember,
} from "../src/lib/rw-traveling-buckets";

function member(
	overrides: Partial<TravelRosterMember> & { id: number; name: string },
): TravelRosterMember {
	return {
		lastAction: { timestamp: 1_800_000_000 },
		status: { state: "Okay", description: "", until: null },
		...overrides,
	};
}

const flyingTo = (id: number, name: string, destination: string) =>
	member({
		id,
		name,
		status: {
			state: "Traveling",
			description: `Traveling from Torn to ${destination}`,
			until: null,
		},
	});

const abroadIn = (id: number, name: string, country: string) =>
	member({
		id,
		name,
		status: { state: "Abroad", description: `In ${country}`, until: null },
	});

const hospitalAbroad = (id: number, name: string, nationality: string) =>
	member({
		id,
		name,
		status: {
			state: "Hospital",
			description: `In a ${nationality} hospital for 10 mins`,
			until: 1_800_060_000,
		},
	});

describe("classifyFriendlyTraveling", () => {
	it("buckets our own members by destination across all three away states", () => {
		const buckets = classifyFriendlyTraveling([
			flyingTo(1, "Alpha", "Japan"),
			abroadIn(2, "Bravo", "Japan"),
			hospitalAbroad(3, "Charlie", "Japanese"),
			abroadIn(4, "Delta", "Mexico"),
		]);

		expect(buckets.map(({ destination }) => destination)).toEqual([
			"Japan",
			"Mexico",
		]);
		expect(buckets[0]?.players.map(({ id, kind }) => ({ id, kind }))).toEqual([
			{ id: 1, kind: "traveling" },
			{ id: 2, kind: "abroad" },
			{ id: 3, kind: "hospitalAbroad" },
		]);
	});

	it("projects last-seen and only clocks a hospital abroad", () => {
		const [bucket] = classifyFriendlyTraveling([
			flyingTo(1, "Alpha", "Japan"),
			hospitalAbroad(2, "Bravo", "Japanese"),
		]);

		expect(bucket?.players[0]).toEqual({
			id: 1,
			name: "Alpha",
			lastSeenAt: 1_800_000_000,
			hospitalUntil: null,
			kind: "traveling",
		});
		expect(bucket?.players[1]?.hospitalUntil).toBe(1_800_060_000);
	});

	it("excludes members who are down inside Torn or whose location is unparseable", () => {
		const buckets = classifyFriendlyTraveling([
			member({
				id: 1,
				name: "Home Hospital",
				status: {
					state: "Hospital",
					description: "In hospital for 25 mins",
					until: 1_800_060_000,
				},
			}),
			member({
				id: 2,
				name: "Unknown",
				status: {
					state: "Traveling",
					description: "Traveling somewhere interesting",
					until: null,
				},
			}),
			flyingTo(3, "Real", "Canada"),
		]);

		expect(buckets).toHaveLength(1);
		expect(buckets[0]?.players.map((p) => p.id)).toEqual([3]);
	});

	it("orders destinations by size then name, and players by name", () => {
		const buckets = classifyFriendlyTraveling([
			flyingTo(1, "Zulu", "Japan"),
			flyingTo(2, "Alpha", "Japan"),
			flyingTo(3, "Solo", "Canada"),
			flyingTo(4, "One", "Mexico"),
			flyingTo(5, "Two", "Mexico"),
		]);

		expect(buckets.map((b) => b.destination)).toEqual([
			"Japan",
			"Mexico",
			"Canada",
		]);
		expect(buckets[0]?.players.map((p) => p.name)).toEqual(["Alpha", "Zulu"]);
	});
});

describe("buildFriendlyTravelingSignature", () => {
	it("changes when a rendered field changes, and is stable otherwise", () => {
		const roster = [flyingTo(1, "Alpha", "Japan")];
		const baseline = buildFriendlyTravelingSignature(
			classifyFriendlyTraveling(roster),
		);

		expect(
			buildFriendlyTravelingSignature(classifyFriendlyTraveling(roster)),
		).toBe(baseline);
		expect(
			buildFriendlyTravelingSignature(
				classifyFriendlyTraveling([
					member({
						...roster[0]!,
						lastAction: { timestamp: 1_800_000_001 },
					}),
				]),
			),
		).not.toBe(baseline);
		expect(
			buildFriendlyTravelingSignature(
				classifyFriendlyTraveling([
					member({
						...hospitalAbroad(1, "Alpha", "Japanese"),
						status: {
							state: "Hospital",
							description: "In a Japanese hospital for 10 mins",
							until: 1_800_070_000,
						},
					}),
				]),
			),
		).not.toBe(baseline);
	});
});
