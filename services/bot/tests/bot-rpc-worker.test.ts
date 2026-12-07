import { describe, expect, test } from "bun:test";

import { type Client, Collection } from "discord.js";

import { handleBotRpcJob } from "../src/lib/bot-rpc-worker";

function fakeClient(): Client {
	const guild = {
		members: {
			fetch: async () =>
				new Collection([
					[
						"user-1",
						{
							id: "user-1",
							user: { bot: false },
							roles: { cache: new Collection([["role-1", {}]]) },
							nickname: "Nick",
						},
					],
				]),
		},
	};
	return {
		guilds: {
			cache: new Collection([["guild-1", guild]]),
			fetch: async () => null,
		},
	} as unknown as Client;
}

describe("handleBotRpcJob payload validation", () => {
	test("rejects a guild_members_request without a guildId", async () => {
		const result = await handleBotRpcJob(fakeClient(), {
			name: "guild_members_request",
			data: { payload: {} },
		});
		expect(result.ok).toBe(false);
	});

	test("answers a valid guild_members_request with the roster", async () => {
		const result = await handleBotRpcJob(fakeClient(), {
			name: "guild_members_request",
			data: { payload: { guildId: "guild-1" } },
		});
		expect(result).toEqual({
			ok: true,
			data: {
				members: [
					{
						discordId: "user-1",
						currentRoleIds: ["role-1"],
						currentNickname: "Nick",
					},
				],
			},
		});
	});
});
