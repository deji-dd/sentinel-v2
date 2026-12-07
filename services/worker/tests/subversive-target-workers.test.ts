import { describe, expect, it, spyOn } from "bun:test";

import * as databaseModule from "@sentinel/database";
import * as tornApiModule from "@sentinel/torn-api";
import * as keyPoolModule from "@sentinel/torn-api";
import { computeScoreFromEstimate } from "@sentinel/utils";

import { crawlFFScouterTargets } from "../src/handlers/subversive/ffscouter-crawler.handler";
import { runSnapshotIngestionCycle } from "../src/handlers/subversive/snapshot-ingestion.handler";
import { runTargetFinderCycle } from "../src/handlers/subversive/target-finder.handler";

describe("Subversive Target Finder Workers & Key Pool", () => {
	it("computeScoreFromEstimate correctly calculates score with distribution and fallback", () => {
		// Default 50/50 balanced fallback: 2 * sqrt(10000) = 200
		const defaultScore = computeScoreFromEstimate(10000, null);
		expect(defaultScore).toBe(200);

		// With distribution: 25% str, 25% spd, 25% def, 25% dex = 4 * sqrt(2500) = 4 * 50 = 200
		const distScore = computeScoreFromEstimate(10000, {
			stats_percentage: {
				strength: 25,
				speed: 25,
				defense: 25,
				dexterity: 25,
			},
		});
		expect(distScore).toBe(200);

		// Zero or negative returns 0
		expect(computeScoreFromEstimate(0, null)).toBe(0);
		expect(computeScoreFromEstimate(-100, null)).toBe(0);
		expect(computeScoreFromEstimate(null, null)).toBe(0);
	});

	it("SubversiveKeyPool stays dormant when no active user keys are enrolled", async () => {
		const keySpy = spyOn(
			keyPoolModule,
			"hasActiveSubversiveKeys",
		).mockImplementation(async () => false);

		try {
			// Workers dependent on user keys should immediately return 0 and not throw
			await runSnapshotIngestionCycle();

			// Cycle should return cleanly without making API calls
			await runTargetFinderCycle();
		} finally {
			keySpy.mockRestore();
		}
	});

	it("crawlFFScouterTargets operates with FF_SCOUTER_KEY independent of user key pool", async () => {
		const origKey = process.env.FF_SCOUTER_KEY;
		process.env.FF_SCOUTER_KEY = "test_key_123456";

		const ffSpy = spyOn(
			tornApiModule,
			"getFFScouterTargets",
		).mockImplementation(async () => [
			{
				player_id: 999111,
				name: "ScoutedTarget",
				level: 50,
				bs_estimate: 250000,
				fair_fight: 2.1,
				faction_id: 1234,
				faction_name: "Some Faction",
				last_action: new Date(Date.now() - 30 * 86400000).toISOString(),
			},
		]);

		try {
			const count = await crawlFFScouterTargets();
			expect(count).toBe(1);

			const [saved] = await databaseModule.db
				.select()
				.from(databaseModule.subversiveTargetFinderTargets)
				.where(
					databaseModule.eq(
						databaseModule.subversiveTargetFinderTargets.targetId,
						999111,
					),
				);

			expect(saved).toBeDefined();
			expect(saved?.name).toBe("ScoutedTarget");
			expect(saved?.level).toBe(50);
			expect(saved?.estimatedScore).toBeGreaterThan(0);
			expect(saved?.inHospital).toBe(false);
		} finally {
			process.env.FF_SCOUTER_KEY = origKey;
			ffSpy.mockRestore();
			// Cleanup test row
			await databaseModule.db
				.delete(databaseModule.subversiveTargetFinderTargets)
				.where(
					databaseModule.eq(
						databaseModule.subversiveTargetFinderTargets.targetId,
						999111,
					),
				);
		}
	});

	it("expires real hospital stays but never promotes a target that is away", async () => {
		const keySpy = spyOn(
			keyPoolModule,
			"hasActiveSubversiveKeys",
		).mockImplementation(async () => false);

		const hospitalId = 999_401;
		const awayId = 999_402;
		const now = new Date();
		const past = new Date(now.getTime() - 60_000);
		const stale = new Date(now.getTime() - 60 * 60 * 1000);

		try {
			await databaseModule.db
				.insert(databaseModule.subversiveTargetFinderTargets)
				.values([
					{
						targetId: hospitalId,
						name: "ExpiredHospitalTarget",
						level: 20,
						inHospital: true,
						hospitalUntil: past,
						status: "hospital",
						estimatedBs: 1_000_000,
						estimatedScore: 2_000,
						updatedAt: stale,
					},
					{
						// A target that is away carries no hospital timer at all: nothing
						// about it expires on its own, so the maintenance sweep must leave it
						// out of the pool instead of declaring it attackable again.
						targetId: awayId,
						name: "AwayTarget",
						level: 20,
						inHospital: true,
						hospitalUntil: null,
						status: "traveling",
						estimatedBs: 1_000_000,
						estimatedScore: 2_000,
						updatedAt: stale,
					},
				])
				.onConflictDoUpdate({
					target: databaseModule.subversiveTargetFinderTargets.targetId,
					set: {
						inHospital: databaseModule.sql`excluded.in_hospital`,
						hospitalUntil: databaseModule.sql`excluded.hospital_until`,
						status: databaseModule.sql`excluded.status`,
						updatedAt: databaseModule.sql`excluded.updated_at`,
					},
				});

			await runTargetFinderCycle();

			const rows = await databaseModule.db
				.select()
				.from(databaseModule.subversiveTargetFinderTargets)
				.where(
					databaseModule.inArray(
						databaseModule.subversiveTargetFinderTargets.targetId,
						[hospitalId, awayId],
					),
				);
			const hospitalRow = rows.find((r) => r.targetId === hospitalId);
			const awayRow = rows.find((r) => r.targetId === awayId);

			// The hospital stay ran out, so the target is back in the ready pool.
			expect(hospitalRow?.inHospital).toBe(false);
			expect(hospitalRow?.status).toBe("okay");
			expect(hospitalRow?.hospitalUntil).toBeNull();

			// The away target is untouched and still unavailable.
			expect(awayRow?.inHospital).toBe(true);
			expect(awayRow?.status).toBe("traveling");
			expect(awayRow?.hospitalUntil).toBeNull();
		} finally {
			keySpy.mockRestore();
			// Cleanup test rows
			await databaseModule.db
				.delete(databaseModule.subversiveTargetFinderTargets)
				.where(
					databaseModule.inArray(
						databaseModule.subversiveTargetFinderTargets.targetId,
						[hospitalId, awayId],
					),
				);
		}
	});

	it("SubversiveKeyPool falls back to load balance with system keys when only 1 user key is available", async () => {
		const userKeysSpy = spyOn(
			keyPoolModule,
			"getSubversiveUserKeys",
		).mockImplementation(async () => [
			{ apiKey: "1111222233334444", userId: 12345, keyType: "custom" },
		]);

		const systemKeysSpy = spyOn(
			tornApiModule,
			"getActiveSystemKeyPool",
		).mockImplementation(async () => [
			{ apiKey: "9999888877776666", userId: 99999, keyType: "system" },
		]);

		try {
			// First call gets user key
			const key1 = await keyPoolModule.getNextSubversiveUserKey();
			expect(key1).not.toBeNull();

			// Second call gets system key (round-robin load balanced across user + system)
			const key2 = await keyPoolModule.getNextSubversiveUserKey();
			expect(key2).not.toBeNull();

			const keys = [key1?.apiKey, key2?.apiKey];
			expect(keys).toContain("1111222233334444");
			expect(keys).toContain("9999888877776666");
		} finally {
			userKeysSpy.mockRestore();
			systemKeysSpy.mockRestore();
		}
	});

	it("SubversiveKeyPool suppresses temporarily disabled keys in-memory", async () => {
		// Two healthy keys alongside the disabled one: with only one
		// healthy user key left, getNextSubversiveUserKey merges the
		// system pool for load balancing and the pick depends on global
		// round-robin parity (and on whatever system keys other suites
		// seeded into the shared test DB/cache) — keep >1 healthy so the
		// selection under test is purely the temp-disable filter.
		const userKeysSpy = spyOn(
			keyPoolModule,
			"getSubversiveUserKeys",
		).mockImplementation(async () => [
			{ apiKey: "disabled_key_1111", userId: 12345, keyType: "custom" },
			{ apiKey: "healthy_key_2222", userId: 67890, keyType: "custom" },
			{ apiKey: "healthy_key_3333", userId: 67891, keyType: "custom" },
		]);

		try {
			// Mark first key as disabled
			keyPoolModule.markSubversiveKeyDisabled("disabled_key_1111", 13);
			expect(
				keyPoolModule.subversiveKeyHealthManager.isKeyTemporarilyDisabled(
					"disabled_key_1111",
				),
			).toBe(true);

			// getNextSubversiveUserKey should skip the disabled key and
			// return one of the healthy keys (round-robin order varies).
			const selected = await keyPoolModule.getNextSubversiveUserKey();
			expect(selected).not.toBeNull();
			expect(["healthy_key_2222", "healthy_key_3333"]).toContain(
				selected?.apiKey ?? "",
			);
		} finally {
			userKeysSpy.mockRestore();
		}
	});
});
