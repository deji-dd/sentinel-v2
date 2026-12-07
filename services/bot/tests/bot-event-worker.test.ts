import { afterEach, describe, expect, spyOn, test } from "bun:test";

import type { Client } from "discord.js";

import { handleBotEventJob } from "../src/lib/bot-event-worker";
import * as capitalDistributor from "../src/lib/capital-alert-distributor";
import * as dibsDistributor from "../src/lib/dibs-alert-distributor";
import * as mercDistributor from "../src/lib/merc-alert-distributor";
import * as mercRevivables from "../src/lib/merc-revivables";
import * as deployCommands from "../src/scripts/deploy-commands";

const client = {} as Client;

const validCapitalAlert = {
	kind: "recommendation",
	book: "paper",
	title: "Buy 10 shares",
	body: "Because reasons",
};

const validDibs = {
	targetId: 7,
	targetName: "Target",
	targetLevel: 80,
	estimatedBs: 1000,
	fairFight: 3,
	hospitalUntil: 1_800_000_000,
	status: "open",
	createdAt: 1_800_000_000_000,
};

describe("handleBotEventJob payload validation", () => {
	let spies: Array<ReturnType<typeof spyOn>> = [];

	afterEach(() => {
		for (const spy of spies) spy.mockRestore();
		spies = [];
	});

	test("valid capital_alert payload reaches the distributor", async () => {
		const spy = spyOn(
			capitalDistributor,
			"handleCapitalAlert",
		).mockImplementation(async () => {});
		spies.push(spy);

		const result = await handleBotEventJob(client, {
			name: "capital_alert",
			data: { payload: validCapitalAlert },
		});

		expect(result).toEqual({ ok: true });
		expect(spy).toHaveBeenCalledTimes(1);
	});

	test("malformed capital_alert payload throws instead of dispatching", async () => {
		const spy = spyOn(
			capitalDistributor,
			"handleCapitalAlert",
		).mockImplementation(async () => {});
		spies.push(spy);

		await expect(
			handleBotEventJob(client, {
				name: "capital_alert",
				data: { payload: { ...validCapitalAlert, kind: "bogus" } },
			}),
		).rejects.toThrow("Invalid capital_alert payload");
		expect(spy).not.toHaveBeenCalled();
	});

	test("post_dibs_alert validates the dibs record", async () => {
		const spy = spyOn(dibsDistributor, "postDibsAlert").mockImplementation(
			async () => {},
		);
		spies.push(spy);

		await expect(
			handleBotEventJob(client, {
				name: "post_dibs_alert",
				data: { payload: { channelId: "c1", dibs: { targetId: "7" } } },
			}),
		).rejects.toThrow("Invalid post_dibs_alert payload");
		expect(spy).not.toHaveBeenCalledTimes(1);

		const result = await handleBotEventJob(client, {
			name: "post_dibs_alert",
			data: { payload: { channelId: "c1", dibs: validDibs } },
		});
		expect(result).toEqual({ ok: true });
		expect(spy).toHaveBeenCalledTimes(1);
	});

	test("update_merc_revivables_list validates member shapes", async () => {
		const spy = spyOn(
			mercRevivables,
			"updateMercRevivablesList",
		).mockImplementation(async () => {});
		spies.push(spy);

		await expect(
			handleBotEventJob(client, {
				name: "update_merc_revivables_list",
				data: {
					payload: {
						guildId: "g1",
						contractId: "c1",
						channelName: "revivables",
						factionName: "Subversive",
						factionId: 2013,
						members: [{ id: 1 }],
					},
				},
			}),
		).rejects.toThrow("Invalid update_merc_revivables_list payload");
		expect(spy).not.toHaveBeenCalled();

		const result = await handleBotEventJob(client, {
			name: "update_merc_revivables_list",
			data: {
				payload: {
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
				},
			},
		});
		expect(result).toEqual({ ok: true });
		expect(spy).toHaveBeenCalledTimes(1);
	});

	test("post_merc_target_alert validates the full target snapshot", async () => {
		const spy = spyOn(
			mercDistributor,
			"postMercTargetAlert",
		).mockImplementation(async () => null);
		spies.push(spy);

		await expect(
			handleBotEventJob(client, {
				name: "post_merc_target_alert",
				data: {
					payload: {
						guildId: "g1",
						channelName: "targets",
						contractId: "c1",
						target: { targetId: 7 },
					},
				},
			}),
		).rejects.toThrow("Invalid post_merc_target_alert payload");
		expect(spy).not.toHaveBeenCalled();
	});

	test("sync_guild_commands requires a guildId", async () => {
		const spy = spyOn(deployCommands, "deployGuildCommands").mockImplementation(
			async () => {},
		);
		spies.push(spy);

		await expect(
			handleBotEventJob(client, {
				name: "sync_guild_commands",
				data: { payload: {} },
			}),
		).rejects.toThrow("guildId must be a non-empty string");
		expect(spy).not.toHaveBeenCalled();
	});
});
