import { describe, expect, test } from "bun:test";

import { CAPITAL_ALERT_KINDS, CAPITAL_BOOKS } from "../src/capital";
import { DIBS_STATUSES } from "../src/dibs";
import { VERIFICATION_TRIGGERS } from "../src/events";
import {
	MERC_TARGET_ALERT_MODES,
	MERC_TARGET_ALERT_STRICKEN_MODES,
} from "../src/merc";
import {
	capitalAlertPayloadSchema,
	isBulkVerificationJobPayload,
	isBulkVerificationProgressEvent,
	isCapitalAlertPayload,
	isCapitalPaperAlertPayload,
	isDibsRecord,
	isDibsRequest,
	isGuildMemberVerificationInputs,
	isMercClaimTargetPayload,
	isMercReleaseTargetPayload,
	isMercTargetMessageRecordedPayload,
	isPostMercTargetAlertPayload,
	isRwDisplaysUpdate,
	isStockAlertEvent,
	isSubversiveChainAlertPayload,
	isSubversiveStockAlertsPayload,
	isSubversiveWarUpdatedPayload,
	isUpdateMercRevivablesListPayload,
	isUpdateMercTargetAlertPayload,
	isVerificationRequest,
	isVerificationResponse,
} from "../src/validate";

const capitalAlert = {
	kind: "recommendation",
	book: "paper",
	title: "Buy",
	body: "Body",
	fields: [{ name: "Mode", value: "SIMULATION", inline: true }],
};

const stockAlert = {
	type: "change",
	alertKey: "change:30",
	stockId: 1,
	name: "Example",
	acronym: "EX",
	price: 100,
	windowLabel: "30 minutes",
	range: "1h",
	context: { ranges: [{ range: "1h", label: "1 hour", high: 110, low: 90 }] },
};

describe("queue payload guards", () => {
	test("capital alert payload: valid passes, bad kind/book/title fails", () => {
		expect(isCapitalAlertPayload(capitalAlert)).toBe(true);
		expect(isCapitalAlertPayload({ ...capitalAlert, kind: "bogus" })).toBe(
			false,
		);
		expect(isCapitalAlertPayload({ ...capitalAlert, book: "test" })).toBe(
			false,
		);
		expect(isCapitalAlertPayload({ ...capitalAlert, title: 42 })).toBe(false);
		expect(isCapitalAlertPayload({ ...capitalAlert, fields: [{}] })).toBe(
			false,
		);
		expect(isCapitalAlertPayload(null)).toBe(false);
		expect(isCapitalAlertPayload("nope")).toBe(false);
	});

	test("capital paper alert payload requires a boolean success", () => {
		const base = {
			reportId: "r1",
			title: "t",
			summary: "s",
			success: true,
			link: "https://example.test",
		};
		expect(isCapitalPaperAlertPayload(base)).toBe(true);
		expect(isCapitalPaperAlertPayload({ ...base, success: "yes" })).toBe(false);
	});

	test("stock alert event + batch payload", () => {
		expect(isStockAlertEvent(stockAlert)).toBe(true);
		expect(isStockAlertEvent({ ...stockAlert, range: {} })).toBe(false);
		expect(isStockAlertEvent({ ...stockAlert, type: "bogus" })).toBe(false);
		expect(isStockAlertEvent({ ...stockAlert, price: "100" })).toBe(false);
		expect(
			isSubversiveStockAlertsPayload({
				notificationChannelId: "123",
				alerts: [stockAlert],
			}),
		).toBe(true);
		expect(
			isSubversiveStockAlertsPayload({
				notificationChannelId: "123",
				alerts: [{ nope: true }],
			}),
		).toBe(false);
	});

	test("chain alert payload validates targets", () => {
		const base = {
			factionId: 2013,
			factionName: "Subversive",
			channelId: "999",
			warningRoleId: null,
			chainCurrent: 50,
			chainMax: 100,
			timeoutSeconds: 30,
			modifier: 1.2,
			warningNumber: 1,
			targets: [{ id: 1, name: "A", level: 80, estimatedBs: 1000 }],
		};
		expect(isSubversiveChainAlertPayload(base)).toBe(true);
		expect(
			isSubversiveChainAlertPayload({ ...base, targets: [{ id: 1 }] }),
		).toBe(false);
	});

	test("verification request/response shapes", () => {
		const req = {
			guildId: "g1",
			channelId: "c1",
			discordId: "u1",
			currentRoleIds: ["r1"],
			currentNickname: null,
		};
		expect(isVerificationRequest(req)).toBe(true);
		expect(isVerificationRequest({ ...req, currentRoleIds: "r1" })).toBe(false);
		expect(isVerificationRequest({ ...req, triggeredBy: "bogus" })).toBe(false);

		expect(
			isVerificationResponse({
				guildId: "g1",
				channelId: "c1",
				discordId: "u1",
				rolesToAdd: ["r1"],
				rolesToRemove: null,
				newNickname: "Tag",
			}),
		).toBe(true);
		expect(
			isVerificationResponse({
				guildId: "g1",
				channelId: "c1",
				discordId: "u1",
				error: { message: "nope" },
			}),
		).toBe(true);
		expect(
			isVerificationResponse({
				guildId: "g1",
				channelId: "c1",
				discordId: "u1",
				rolesToAdd: "r1",
				rolesToRemove: null,
				newNickname: null,
			}),
		).toBe(false);
	});

	test("guild member inputs + bulk progress event", () => {
		expect(
			isGuildMemberVerificationInputs([
				{ discordId: "1", currentRoleIds: [], currentNickname: "N" },
			]),
		).toBe(true);
		expect(isGuildMemberVerificationInputs([{ discordId: 1 }])).toBe(false);
		expect(
			isBulkVerificationProgressEvent({
				requestId: "req-1",
				guildId: "g1",
				processed: 1,
				total: 2,
				updated: 0,
				errors: 0,
				status: "running",
			}),
		).toBe(true);
		expect(
			isBulkVerificationProgressEvent({
				guildId: "g1",
				processed: 1,
				total: 2,
				updated: 0,
				errors: 0,
				status: "running",
			}),
		).toBe(false);
	});

	test("dibs record/request required fields", () => {
		const record = {
			targetId: 7,
			targetName: "Target",
			targetLevel: 80,
			estimatedBs: 1000,
			fairFight: 3,
			hospitalUntil: 1_800_000_000,
			status: "open",
			createdAt: 1_800_000_000_000,
		};
		expect(isDibsRecord(record)).toBe(true);
		expect(isDibsRecord({ ...record, status: "nope" })).toBe(false);
		expect(isDibsRecord({ ...record, targetId: "7" })).toBe(false);

		const request = {
			factionId: 2013,
			tornId: 7,
			tornName: "Target",
			platform: "discord",
			minFF: 2,
			maxFF: 4,
			requestedAt: 1_800_000_000_000,
		};
		expect(isDibsRequest(request)).toBe(true);
		expect(isDibsRequest({ ...request, platform: "api" })).toBe(false);
	});

	test("rw displays update requires bucket arrays", () => {
		const base = {
			factionId: 2013,
			opponentFactionId: 1,
			opponentFactionName: "Opp",
			warId: null,
			warState: "no_war",
			channelId: null,
			buckets: { hospital: [], offlineOkay: [], onlineOkay: [], revivable: [] },
			updatedAt: 1_800_000_000_000,
		};
		expect(isRwDisplaysUpdate(base)).toBe(true);
		expect(isRwDisplaysUpdate({ ...base, buckets: {} })).toBe(false);
		expect(isRwDisplaysUpdate({ ...base, warState: "bogus" })).toBe(false);
	});

	test("drift: schemas accept exactly the single-sourced vocabularies", () => {
		// The picklists are the same const arrays the exported types derive
		// from, checked both structurally (schema options) and behaviorally.
		expect(capitalAlertPayloadSchema.entries.kind.options).toEqual([
			...CAPITAL_ALERT_KINDS,
		]);
		expect(capitalAlertPayloadSchema.entries.book.options).toEqual([
			...CAPITAL_BOOKS,
		]);
		for (const kind of CAPITAL_ALERT_KINDS) {
			expect(isCapitalAlertPayload({ ...capitalAlert, kind })).toBe(true);
		}
		for (const book of CAPITAL_BOOKS) {
			expect(isCapitalAlertPayload({ ...capitalAlert, book })).toBe(true);
		}

		const req = {
			guildId: "g1",
			channelId: "c1",
			discordId: "u1",
			currentRoleIds: [],
			currentNickname: null,
		};
		for (const triggeredBy of VERIFICATION_TRIGGERS) {
			expect(isVerificationRequest({ ...req, triggeredBy })).toBe(true);
		}
		expect(isVerificationRequest({ ...req, triggeredBy: "bogus" })).toBe(false);

		const dibs = {
			targetId: 7,
			targetName: "Target",
			targetLevel: 80,
			estimatedBs: 1000,
			fairFight: 3,
			hospitalUntil: 1_800_000_000,
			createdAt: 1_800_000_000_000,
		};
		for (const status of DIBS_STATUSES) {
			expect(isDibsRecord({ ...dibs, status })).toBe(true);
		}

		const target = {
			targetId: 7,
			targetName: "Target",
			targetLevel: 80,
			estimatedBs: 1000,
			hospitalUntil: null,
			status: "open",
		};
		const updateBase = {
			guildId: "g1",
			channelName: "targets",
			messageId: "m1",
			contractId: "c1",
		};
		for (const mode of MERC_TARGET_ALERT_MODES) {
			expect(
				isUpdateMercTargetAlertPayload({
					...updateBase,
					target: { ...target, mode },
				}),
			).toBe(true);
		}
		for (const strickenMode of MERC_TARGET_ALERT_STRICKEN_MODES) {
			expect(
				isUpdateMercTargetAlertPayload({
					...updateBase,
					target: { ...target, strickenMode },
				}),
			).toBe(true);
		}
		expect(
			isUpdateMercTargetAlertPayload({
				...updateBase,
				target: { ...target, mode: "bogus" },
			}),
		).toBe(false);
	});

	test("merc claim/release/message-recorded guards mirror the inline probes", () => {
		const claimant = {
			discordId: "u1",
			discordTag: "User#1",
			tornId: 42,
			tornName: "User",
		};
		expect(
			isMercClaimTargetPayload({
				contractId: "c1",
				targetId: 7,
				claimant,
			}),
		).toBe(true);
		expect(
			isMercClaimTargetPayload({
				contractId: "c1",
				targetId: 7,
				claimant: { ...claimant, tornId: null },
			}),
		).toBe(false);
		expect(
			isMercClaimTargetPayload({
				contractId: "c1",
				targetId: 7,
				claimant: { discordId: "u1" },
			}),
		).toBe(false);

		expect(isMercReleaseTargetPayload({ contractId: "c1", targetId: 7 })).toBe(
			true,
		);
		expect(
			isMercReleaseTargetPayload({
				contractId: "c1",
				targetId: 7,
				discordUserId: 42,
			}),
		).toBe(false);

		expect(
			isMercTargetMessageRecordedPayload({
				contractId: "c1",
				targetId: 7,
				messageId: "m1",
				channelName: "targets",
			}),
		).toBe(true);
		expect(
			isMercTargetMessageRecordedPayload({
				contractId: "c1",
				targetId: 7,
				messageId: "",
				channelName: "targets",
			}),
		).toBe(false);
	});

	test("merc target alert + revivables payloads validate nested shapes", () => {
		const target = {
			targetId: 7,
			targetName: "Target",
			targetLevel: 80,
			estimatedBs: 1000,
			hospitalUntil: 1_800_000_000,
			status: "open",
			strickenMode: "only",
			mode: "assist",
			hitPrice: 5,
			strickenHitPrice: null,
			ruleId: null,
			ruleName: "Base rule",
			rwCooldownUntil: null,
		};
		expect(
			isPostMercTargetAlertPayload({
				guildId: "g1",
				channelName: "targets",
				contractId: "c1",
				mercRoleId: null,
				target,
			}),
		).toBe(true);
		// Only targetId was checked before the cast; the full snapshot is now.
		expect(
			isPostMercTargetAlertPayload({
				guildId: "g1",
				channelName: "targets",
				contractId: "c1",
				target: { targetId: 7 },
			}),
		).toBe(false);
		// The legacy "allowed" stricken value is normalized away by the
		// producer; the schema rejects it rather than guessing.
		expect(
			isPostMercTargetAlertPayload({
				guildId: "g1",
				channelName: "targets",
				contractId: "c1",
				target: { ...target, strickenMode: "allowed" },
			}),
		).toBe(false);

		const revivables = {
			guildId: "g1",
			contractId: "c1",
			channelName: "revivables",
			factionName: "Subversive",
			factionId: 2013,
			members: [
				{
					id: 1,
					name: "A",
					level: 80,
					statusState: "Hospital",
					statusDescription: "In hospital",
					statusUntil: null,
					lastActionRelative: null,
				},
			],
		};
		expect(isUpdateMercRevivablesListPayload(revivables)).toBe(true);
		// Members were only checked to be objects before the cast.
		expect(
			isUpdateMercRevivablesListPayload({
				...revivables,
				members: [{ id: 1 }],
			}),
		).toBe(false);
	});

	test("bulk verification job payload validates requestId when present", () => {
		expect(
			isBulkVerificationJobPayload({ requestId: "r1", guildId: "g1" }),
		).toBe(true);
		expect(isBulkVerificationJobPayload({ guildId: "g1" })).toBe(true);
		// The old cast let a numeric requestId through unchecked.
		expect(isBulkVerificationJobPayload({ requestId: 42, guildId: "g1" })).toBe(
			false,
		);
		// Bulk triggers are the admin/cron/user subset, not every trigger.
		expect(
			isBulkVerificationJobPayload({ guildId: "g1", triggeredBy: "join" }),
		).toBe(false);
		expect(
			isBulkVerificationJobPayload({
				guildId: "g1",
				members: [{ discordId: 42 }],
			}),
		).toBe(false);
	});

	test("war updated payload validates nested snapshots", () => {
		const war = {
			state: "active",
			warId: 9001,
			start: 1,
			target: 100,
			winner: null,
			opponent: null,
			subversive: null,
			lastUpdated: 1_800_000_000_000,
		};
		expect(
			isSubversiveWarUpdatedPayload({
				wars: { "2013": { war, opponents: [] } },
			}),
		).toBe(true);
		expect(
			isSubversiveWarUpdatedPayload({
				wars: { "2013": { war, opponents: [{ id: "x" }] } },
			}),
		).toBe(false);
		expect(isSubversiveWarUpdatedPayload({ wars: "nope" })).toBe(false);
	});
});
