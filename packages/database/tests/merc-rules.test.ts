import { describe, expect, it } from "bun:test";

import { resolveMercHitPayout } from "../src/lib/merc-hit-policy";
import {
	createDefaultMercRule,
	describeMercContractMode,
	describeMercRequiredResult,
	doesMercRuleMatchTarget,
	doMercRulesClash,
	isMercResultCreditableForRules,
	normalizeMercRules,
	resolveMercHitRule,
	synthesizeMercRuleFromLegacy,
} from "../src/lib/merc-rules";

describe("merc contract rule sets", () => {
	it("uses the first matching rule in list order", () => {
		const broad = createDefaultMercRule({
			id: "broad",
			statuses: { online: true, idle: false, offline: false },
			levelRange: [1, 100],
			mode: "hospitalize",
			hitPrice: 1_000_000,
		});
		const narrow = createDefaultMercRule({
			id: "narrow",
			statuses: { online: true, idle: false, offline: false },
			levelRange: [50, 60],
			mode: "mug",
			hitPrice: 2_000_000,
		});
		const target = { level: 55, status: "Online" };

		expect(
			[broad, narrow].find((rule) => doesMercRuleMatchTarget(rule, target))?.id,
		).toBe("broad");
		expect(
			[narrow, broad].find((rule) => doesMercRuleMatchTarget(rule, target))?.id,
		).toBe("narrow");
	});

	it("trusts the rule carried on the target alert when it still exists", () => {
		const rule = createDefaultMercRule({
			id: "mug-rule",
			mode: "mug",
			hitPrice: 5_000_000,
			strickenHitPrice: 7_000_000,
			strickenMode: "preferred",
		});

		const resolved = resolveMercHitRule({
			rules: [
				rule,
				createDefaultMercRule({ id: "other", mode: "hospitalize" }),
			],
			result: "Mugged",
			ruleId: "mug-rule",
			fallback: {
				mode: "hospitalize",
				hitPrice: 1,
				strickenHitPrice: null,
				strickenMode: "none",
			},
		});

		expect(resolved.mode).toBe("mug");
		expect(resolved.hitPrice).toBe(5_000_000);
	});

	it("detects overlapping rules so the operator can reorder them", () => {
		const a = createDefaultMercRule({
			statuses: { online: true, idle: false, offline: false },
			levelRange: [1, 60],
		});
		const b = createDefaultMercRule({
			statuses: { online: true, idle: false, offline: false },
			levelRange: [50, 100],
		});
		const separate = createDefaultMercRule({
			statuses: { online: false, idle: true, offline: false },
			levelRange: [50, 100],
		});

		expect(doMercRulesClash(a, b)).toBe(true);
		expect(doMercRulesClash(a, separate)).toBe(false);
	});

	it("matches offline targets only once the status is established", () => {
		const rule = createDefaultMercRule({
			statuses: { online: false, idle: false, offline: true },
			offlineDurationMinutes: 10,
		});

		expect(
			doesMercRuleMatchTarget(rule, {
				level: 50,
				status: "Offline",
				offlineMinutes: 15,
				offlineEstablished: true,
			}),
		).toBe(true);
		expect(
			doesMercRuleMatchTarget(rule, {
				level: 50,
				status: "Offline",
				offlineMinutes: 15,
				offlineEstablished: false,
			}),
		).toBe(false);
		expect(
			doesMercRuleMatchTarget(rule, {
				level: 50,
				status: "Offline",
				offlineMinutes: 5,
				offlineEstablished: true,
			}),
		).toBe(false);
	});

	it("pays mug results only in mug mode", () => {
		const base = {
			isStricken: false,
			hitPrice: 3_000_000,
			strickenHitPrice: null,
		};

		expect(
			resolveMercHitPayout({ ...base, mode: "mug", result: "Mugged" }),
		).toBe(3_000_000);
		expect(
			resolveMercHitPayout({
				...base,
				mode: "mug",
				result: "Hospitalized",
			}),
		).toBe(0);
		expect(
			resolveMercHitPayout({
				...base,
				mode: "hospitalize",
				result: "Mugged",
			}),
		).toBe(0);
	});

	it("stricken only pays nothing for a standard finishing hit", () => {
		const base = {
			mode: "mug" as const,
			hitPrice: 3_000_000,
			strickenHitPrice: 4_000_000,
		};

		expect(
			resolveMercHitPayout({
				...base,
				result: "Mugged",
				isStricken: false,
				strickenMode: "only",
			}),
		).toBe(0);
		expect(
			resolveMercHitPayout({
				...base,
				result: "Mugged",
				isStricken: true,
				strickenMode: "only",
			}),
		).toBe(4_000_000);
	});

	it("records landed-but-unpaid results, including mugs, on the receipt", () => {
		const rules = [createDefaultMercRule({ mode: "mug" })];
		expect(isMercResultCreditableForRules(rules, "mug", "Attacked")).toBe(true);
		expect(isMercResultCreditableForRules(rules, "mug", "Mugged")).toBe(true);
		expect(isMercResultCreditableForRules(rules, "mug", "Lost")).toBe(false);
	});

	it("normalizes stored rules without widening what they pay", () => {
		const normalized = normalizeMercRules([
			{
				id: "r1",
				statuses: { online: true, idle: false, offline: false },
				levelRange: [10, 20],
				mode: "mug",
				hitPrice: 100,
				strickenMode: "preferred",
			},
		]);

		expect(normalized).toHaveLength(1);
		expect(normalized[0]!.mode).toBe("mug");
		expect(normalized[0]!.levelRange).toEqual([10, 20]);
		expect(normalizeMercRules([null, 1, "nope"])).toEqual([]);
	});

	it("synthesizes the legacy single-term contract as one rule", () => {
		const rule = synthesizeMercRuleFromLegacy({
			terms: {
				statuses: { online: true, idle: false, offline: false },
				idleDurationMinutes: null,
				offlineDurationMinutes: null,
				strickenMode: "preferred",
				levelRange: [20, 40],
			},
			mode: "assist",
			hitPrice: 1_000_000,
			strickenHitPrice: null,
		});

		expect(rule.id).toBe("legacy");
		expect(rule.mode).toBe("assist");
		// Assist is never a finishing hit, so stricken terms are meaningless.
		expect(rule.strickenMode).toBe("none");
		expect(rule.levelRange).toEqual([20, 40]);
	});

	it("labels the required result for each mode", () => {
		expect(describeMercContractMode("mug")).toBe("Mug");
		expect(describeMercRequiredResult("mug")).toBe("Mugged");
		expect(describeMercRequiredResult("assist")).toBe("Assist");
		expect(describeMercRequiredResult("hospitalize")).toBe("Hospitalized");
	});
});
