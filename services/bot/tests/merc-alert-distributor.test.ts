import { describe, expect, it, mock, spyOn } from "bun:test";

import * as database from "@sentinel/database";
import type { Client } from "discord.js";

import {
	parseToEpochSeconds,
	postMercContractAnnouncement,
	postMercHitLog,
} from "../src/lib/merc-alert-distributor";

describe("Merc Alert Distributor Timestamps & Formatting", () => {
	describe("parseToEpochSeconds", () => {
		it("correctly parses numeric epoch seconds", () => {
			const epochSec = 1727889600;
			expect(parseToEpochSeconds(epochSec)).toBe(1727889600);
		});

		it("correctly parses numeric epoch milliseconds", () => {
			const epochMs = 1727889600000;
			expect(parseToEpochSeconds(epochMs)).toBe(1727889600);
		});

		it("correctly parses string epoch seconds", () => {
			expect(parseToEpochSeconds("1727889600")).toBe(1727889600);
		});

		it("correctly parses string epoch milliseconds", () => {
			expect(parseToEpochSeconds("1727889600000")).toBe(1727889600);
		});

		it("correctly parses Date objects", () => {
			const date = new Date("2026-10-02T17:20:00.000Z");
			expect(parseToEpochSeconds(date)).toBe(Math.floor(date.getTime() / 1000));
		});

		it("correctly parses ISO strings", () => {
			const iso = "2026-10-02T17:20:00.000Z";
			const expected = Math.floor(new Date(iso).getTime() / 1000);
			expect(parseToEpochSeconds(iso)).toBe(expected);
		});
	});

	describe("postMercHitLog", () => {
		it("formats hit time in TCT and sends embed with zero emojis", async () => {
			let sentPayload: { embeds?: unknown[] } = {};
			const mockChannel = {
				name: "merc-logs",
				isTextBased: () => true,
				send: mock(async (payload: { embeds?: unknown[] }) => {
					sentPayload = payload;
					return {};
				}),
			};

			const mockGuild = {
				id: "guild-test",
				name: "Test Guild",
				channels: {
					cache: new Map([["merc-logs", mockChannel]]),
					fetch: mock(async () => new Map([["merc-logs", mockChannel]])),
				},
			};

			const mockClient = {
				guilds: {
					cache: new Map([[mockGuild.id, mockGuild]]),
					fetch: mock(async () => mockGuild),
				},
			} as unknown as Client;

			await postMercHitLog(mockClient, mockGuild.id, "merc-logs", {
				attackerName: "MercenaryOne",
				attackerId: 101,
				defenderName: "TargetEnemy",
				defenderId: 202,
				result: "Hospitalized",
				isStricken: false,
				payoutValue: 3000000,
				attackId: 999001,
				attackCode: "code123",
				timestamp: 1727889600, // 2024-10-02 17:20:00 UTC
			});

			expect(mockChannel.send).toHaveBeenCalled();
			expect(sentPayload.embeds).toBeDefined();
			const embed = (
				sentPayload.embeds as Array<{
					data: {
						fields: Array<{ name: string; value: string; inline?: boolean }>;
					};
				}>
			)[0];
			expect(embed).toBeDefined();
			const timeField = embed?.data.fields.find((f) => f.name === "Time");
			expect(timeField).toBeDefined();
			expect(timeField?.value).toContain("TCT");
			expect(timeField?.value).toContain("<t:1727889600:R>");
		});
	});

	describe("postMercContractAnnouncement", () => {
		const makeHarness = () => {
			let sentPayload: { embeds?: unknown[] } = {};
			const mockChannel = {
				id: "chan-upcoming",
				name: "upcoming-contracts",
				isTextBased: () => true,
				send: mock(async (payload: { embeds?: unknown[] }) => {
					sentPayload = payload;
					return { id: "msg-rules" };
				}),
			};
			const mockGuild = {
				id: "guild-rules",
				name: "Test Guild",
				channels: {
					cache: new Map([["upcoming-contracts", mockChannel]]),
					fetch: mock(
						async () => new Map([["upcoming-contracts", mockChannel]]),
					),
				},
			};
			const mockClient = {
				guilds: {
					cache: new Map([[mockGuild.id, mockGuild]]),
					fetch: mock(async () => mockGuild),
				},
			} as unknown as Client;

			spyOn(database, "getMercChannelConfig").mockResolvedValue({
				contractCreation: null,
				pastContracts: null,
				upcomingContracts: "upcoming-contracts",
				targets: null,
				mercLog: null,
				clientCategory: null,
				archiveCategory: null,
			});

			return {
				client: mockClient,
				guildId: mockGuild.id,
				getPayload: () => sentPayload,
			};
		};

		const ruleContract = (
			rules: database.MercContractRule[],
		): database.MercContract => ({
			id: "contract-with-rules",
			guildId: "guild-rules",
			factionId: 5555,
			factionName: "TargetFaction",
			warStatusAtCreation: "upcoming",
			startTime: "2026-10-05T18:00:00.000Z",
			endTime: "2026-10-07T18:00:00.000Z",
			endOnWarEnd: false,
			terms: {
				statuses: { online: true, idle: true, offline: false },
				idleDurationMinutes: 15,
				offlineDurationMinutes: null,
				strickenMode: "none",
				levelRange: [1, 100],
			},
			hitPrice: 3_000_000,
			mode: "hospitalize",
			rules,
			autoStopPrice: 50_000_000,
			status: "upcoming",
			createdAt: new Date().toISOString(),
		});

		const testRule: database.MercContractRule = {
			id: "rule-idle-vips",
			name: "Idle VIPs",
			statuses: { online: false, idle: true, offline: false },
			idleDurationMinutes: 30,
			offlineDurationMinutes: null,
			strickenMode: "only",
			levelRange: [50, 100],
			mode: "mug",
			hitPrice: 5_000_000,
			strickenHitPrice: 7_000_000,
			startMinutesBeforeWar: 10,
			excludedMembers: [123],
		};

		it("formats start and end times in TCT", async () => {
			let sentPayload: { embeds?: unknown[] } = {};
			const mockChannel = {
				id: "chan-upcoming",
				name: "upcoming-contracts",
				isTextBased: () => true,
				send: mock(async (payload: { embeds?: unknown[] }) => {
					sentPayload = payload;
					return { id: "msg-123" };
				}),
			};

			const mockGuild = {
				id: "guild-test",
				name: "Test Guild",
				channels: {
					cache: new Map([["upcoming-contracts", mockChannel]]),
					fetch: mock(
						async () => new Map([["upcoming-contracts", mockChannel]]),
					),
				},
			};

			const mockClient = {
				guilds: {
					cache: new Map([[mockGuild.id, mockGuild]]),
					fetch: mock(async () => mockGuild),
				},
			} as unknown as Client;

			spyOn(database, "getMercChannelConfig").mockResolvedValue({
				contractCreation: null,
				pastContracts: null,
				upcomingContracts: "upcoming-contracts",
				targets: null,
				mercLog: null,
				clientCategory: null,
				archiveCategory: null,
			});

			const contract: database.MercContract = {
				id: "contract-announcement-test",
				guildId: mockGuild.id,
				factionId: 5555,
				factionName: "TargetFaction",
				warStatusAtCreation: "upcoming",
				startTime: "2026-10-05T18:00:00.000Z",
				endTime: "2026-10-07T18:00:00.000Z",
				endOnWarEnd: false,
				terms: {
					statuses: { online: true, idle: true, offline: false },
					idleDurationMinutes: 15,
					offlineDurationMinutes: null,
					strickenMode: "none",
					levelRange: [1, 100],
				},
				hitPrice: 3000000,
				mode: "hospitalize",
				rules: [],
				status: "upcoming",
				createdAt: new Date().toISOString(),
			};

			await postMercContractAnnouncement(
				mockClient,
				mockGuild.id,
				"upcoming-contracts",
				contract,
			);

			expect(mockChannel.send).toHaveBeenCalled();
			const embed = (
				sentPayload.embeds as Array<{
					data: {
						fields: Array<{ name: string; value: string; inline?: boolean }>;
					};
				}>
			)[0];
			expect(embed).toBeDefined();
			const startField = embed?.data.fields.find(
				(f) => f.name === "Start Time",
			);
			const endField = embed?.data.fields.find((f) => f.name === "End Time");

			expect(startField?.value).toContain("TCT");
			expect(endField?.value).toContain("TCT");
		});

		it("shows a minimum offline duration only when the contract sets one", async () => {
			const sentPayloads: Array<{ embeds?: unknown[] }> = [];
			const mockChannel = {
				id: "chan-upcoming",
				name: "upcoming-contracts",
				isTextBased: () => true,
				send: mock(async (payload: { embeds?: unknown[] }) => {
					sentPayloads.push(payload);
					return { id: `msg-${sentPayloads.length}` };
				}),
			};

			const mockGuild = {
				id: "guild-offline-term",
				name: "Test Guild",
				channels: {
					cache: new Map([["upcoming-contracts", mockChannel]]),
					fetch: mock(
						async () => new Map([["upcoming-contracts", mockChannel]]),
					),
				},
			};

			const mockClient = {
				guilds: {
					cache: new Map([[mockGuild.id, mockGuild]]),
					fetch: mock(async () => mockGuild),
				},
			} as unknown as Client;

			spyOn(database, "getMercChannelConfig").mockResolvedValue({
				contractCreation: null,
				pastContracts: null,
				upcomingContracts: "upcoming-contracts",
				targets: null,
				mercLog: null,
				clientCategory: null,
				archiveCategory: null,
			});

			const baseContract: database.MercContract = {
				id: "contract-offline-term-test",
				guildId: mockGuild.id,
				factionId: 5555,
				factionName: "TargetFaction",
				warStatusAtCreation: "upcoming",
				startTime: "2026-10-05T18:00:00.000Z",
				endTime: "2026-10-07T18:00:00.000Z",
				endOnWarEnd: false,
				terms: {
					statuses: { online: true, idle: true, offline: true },
					idleDurationMinutes: 15,
					offlineDurationMinutes: null,
					strickenMode: "none",
					levelRange: [1, 100],
				},
				hitPrice: 3000000,
				mode: "hospitalize",
				rules: [],
				status: "upcoming",
				createdAt: new Date().toISOString(),
			};

			await postMercContractAnnouncement(
				mockClient,
				mockGuild.id,
				"upcoming-contracts",
				baseContract,
			);
			await postMercContractAnnouncement(
				mockClient,
				mockGuild.id,
				"upcoming-contracts",
				{
					...baseContract,
					terms: {
						...baseContract.terms,
						offlineDurationMinutes: 45,
					},
				},
			);

			const statusValues = sentPayloads.map((payload) => {
				const embed = (
					payload.embeds as Array<{
						data: {
							fields: Array<{ name: string; value: string }>;
						};
					}>
				)[0];
				return embed?.data.fields.find((f) => f.name === "Target Statuses")
					?.value;
			});

			// Unset minimum: the status is listed without inventing a duration.
			expect(statusValues[0]).toBe("Online, Idle (15m min), Offline");
			expect(statusValues[1]).toBe("Online, Idle (15m min), Offline (45m min)");
		});

		it("announces a preferred stricken mode without implying standard hits are invalid", async () => {
			let sentPayload: { embeds?: unknown[] } = {};
			const mockChannel = {
				id: "chan-upcoming",
				name: "upcoming-contracts",
				isTextBased: () => true,
				send: mock(async (payload: { embeds?: unknown[] }) => {
					sentPayload = payload;
					return { id: "msg-preferred" };
				}),
			};

			const mockGuild = {
				id: "guild-preferred",
				name: "Test Guild",
				channels: {
					cache: new Map([["upcoming-contracts", mockChannel]]),
					fetch: mock(
						async () => new Map([["upcoming-contracts", mockChannel]]),
					),
				},
			};

			const mockClient = {
				guilds: {
					cache: new Map([[mockGuild.id, mockGuild]]),
					fetch: mock(async () => mockGuild),
				},
			} as unknown as Client;

			spyOn(database, "getMercChannelConfig").mockResolvedValue({
				contractCreation: null,
				pastContracts: null,
				upcomingContracts: "upcoming-contracts",
				targets: null,
				mercLog: null,
				clientCategory: null,
				archiveCategory: null,
			});

			const contract: database.MercContract = {
				id: "contract-preferred",
				guildId: mockGuild.id,
				factionId: 5555,
				factionName: "TargetFaction",
				warStatusAtCreation: "upcoming",
				startTime: "2026-10-05T18:00:00.000Z",
				endTime: "2026-10-07T18:00:00.000Z",
				endOnWarEnd: false,
				terms: {
					statuses: { online: true, idle: true, offline: false },
					idleDurationMinutes: 15,
					offlineDurationMinutes: null,
					strickenMode: "preferred",
					levelRange: [1, 100],
				},
				hitPrice: 3000000,
				strickenHitPrice: 4000000,
				mode: "hospitalize",
				rules: [],
				status: "upcoming",
				createdAt: new Date().toISOString(),
			};

			await postMercContractAnnouncement(
				mockClient,
				mockGuild.id,
				"upcoming-contracts",
				contract,
			);

			const embed = (
				sentPayload.embeds as Array<{
					data: {
						description?: string;
						fields: Array<{ name: string; value: string }>;
					};
				}>
			)[0];
			expect(embed?.data.description).toContain("STRICKEN HITS PREFERRED");
			expect(
				embed?.data.fields.find((f) => f.name === "Stricken Hits")?.value,
			).toBe("Needed - normal hits still paid");
			expect(
				embed?.data.fields.find((f) => f.name === "Stricken Hit Value")?.value,
			).toBe("$4,000,000");
		});

		it("keeps all base contract details and adds rule overrides on top", async () => {
			const harness = makeHarness();
			await postMercContractAnnouncement(
				harness.client,
				harness.guildId,
				"upcoming-contracts",
				ruleContract([testRule]),
			);

			const embed = (
				harness.getPayload().embeds as Array<{
					data: {
						description?: string;
						fields: Array<{ name: string; value: string }>;
					};
				}>
			)[0];
			const fields = embed?.data.fields ?? [];
			const names = fields.map((field) => field.name);

			// The whole original template is still present.
			for (const name of [
				"Status",
				"Start Time",
				"End Time",
				"Standard Hit Value",
				"Contract Mode",
				"Stricken Hits",
				"Stricken Hit Value",
				"Target Statuses",
				"Level Range",
				"Auto-Stop Budget",
			]) {
				expect(names).toContain(name);
			}
			expect(fields.find((f) => f.name === "Standard Hit Value")?.value).toBe(
				"$3,000,000",
			);
			expect(fields.find((f) => f.name === "Level Range")?.value).toBe(
				"Level 1 - 100",
			);
			// The top-level notice describes defaults, not the strictest rule.
			expect(embed?.data.description).not.toContain("STRICKEN ONLY");

			// Rule details are additive.
			expect(names).toContain("Rules (first match wins)");
			const ruleField = fields.find((f) => f.name.startsWith("Rule 1"));
			expect(ruleField?.name).toContain("Idle VIPs");
			expect(ruleField?.value).toContain("Starts 10m before war");
			expect(ruleField?.value).toContain("$5,000,000");
			expect(ruleField?.value).toContain("Stricken required");
			expect(ruleField?.value).toContain("$7,000,000");
			expect(fields.length).toBeLessThanOrEqual(25);
		});

		it("caps rule fields so base details survive large rule sets", async () => {
			const harness = makeHarness();
			const rules = Array.from({ length: 30 }, (_, index) => ({
				...testRule,
				id: `rule-${index}`,
				name: `Rule ${index}`,
			}));
			await postMercContractAnnouncement(
				harness.client,
				harness.guildId,
				"upcoming-contracts",
				ruleContract(rules),
			);

			const embed = (
				harness.getPayload().embeds as Array<{
					data: { fields: Array<{ name: string; value: string }> };
				}>
			)[0];
			const fields = embed?.data.fields ?? [];
			const names = fields.map((field) => field.name);

			expect(fields.length).toBeLessThanOrEqual(25);
			expect(names).toContain("Auto-Stop Budget");
			expect(names).toContain("Additional Rules");
		});
	});
});
