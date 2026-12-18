import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";

import {
	db,
	eq,
	subversiveRwChannelConfigs,
	subversiveRwDisplayMessages,
} from "@sentinel/database";
import {
	emptyRwDisplayBuckets,
	RW_DISPLAY_CATEGORIES,
	type RwDisplaysUpdate,
} from "@sentinel/schemas";
import { type Client, TextChannel } from "discord.js";

import {
	resetRwPrimaryDisplaysState,
	updateRwPrimaryDisplays,
} from "../src/lib/rw-primary-displays";

const FACTION_ID = 999_100;
const CHANNEL_ID = "channel-1";

async function clear(): Promise<void> {
	await db
		.delete(subversiveRwDisplayMessages)
		.where(eq(subversiveRwDisplayMessages.factionId, FACTION_ID));
	await db
		.delete(subversiveRwChannelConfigs)
		.where(eq(subversiveRwChannelConfigs.factionId, FACTION_ID));
}

function updatePayload(): RwDisplaysUpdate {
	const buckets = emptyRwDisplayBuckets();
	buckets.onlineOkay = [
		{
			id: 1,
			name: "PlayerOne",
			estimatedBs: 1_000_000,
			lastSeenAt: 1_800_000_000,
			hospitalUntil: null,
		},
	];
	return {
		factionId: FACTION_ID,
		opponentFactionId: 42,
		opponentFactionName: "Opponents",
		warId: 7,
		warState: "active",
		channelId: CHANNEL_ID,
		buckets,
		updatedAt: 1_800_000_000_000,
	};
}

describe("primary display category diffing", () => {
	beforeEach(clear);
	afterEach(clear);

	it("skips unchanged category edits and refreshes everything periodically", async () => {
		await db
			.insert(subversiveRwChannelConfigs)
			.values({ factionId: FACTION_ID, primaryDisplaysChannelId: CHANNEL_ID })
			.onConflictDoNothing();
		for (const category of RW_DISPLAY_CATEGORIES) {
			await db.insert(subversiveRwDisplayMessages).values({
				factionId: FACTION_ID,
				category,
				messageId: `primary-${category}`,
			});
		}

		const editCalls: string[] = [];
		const fakeChannel = {
			id: CHANNEL_ID,
			name: "ranked-war",
			messages: {
				edit: async (id: string) => {
					editCalls.push(id);
					return { id };
				},
				fetch: async () => new Map(),
			},
			send: async () => {
				throw new Error("unexpected send");
			},
		} as unknown as TextChannel;
		Object.setPrototypeOf(fakeChannel, TextChannel.prototype);

		const fakeClient = {
			channels: { fetch: async () => fakeChannel },
		} as unknown as Client;

		let now = 1_800_000_000_000;
		const dateNow = spyOn(Date, "now").mockImplementation(() => now);
		resetRwPrimaryDisplaysState();

		try {
			await updateRwPrimaryDisplays(fakeClient, updatePayload());
			expect(editCalls).toHaveLength(4);

			now += 6_000;
			await updateRwPrimaryDisplays(fakeClient, updatePayload());
			expect(editCalls).toHaveLength(4);

			const oneCategoryChanged = updatePayload();
			oneCategoryChanged.buckets.onlineOkay = [
				...oneCategoryChanged.buckets.onlineOkay,
				{
					id: 2,
					name: "PlayerTwo",
					estimatedBs: 2_000_000,
					lastSeenAt: 1_800_000_000,
					hospitalUntil: null,
				},
			];
			now += 6_000;
			await updateRwPrimaryDisplays(fakeClient, oneCategoryChanged);
			expect(editCalls).toHaveLength(5);
			expect(editCalls[4]).toBe("primary-onlineOkay");

			now += 6_000;
			await updateRwPrimaryDisplays(fakeClient, oneCategoryChanged);
			expect(editCalls).toHaveLength(5);

			now += 16 * 60_000;
			await updateRwPrimaryDisplays(fakeClient, oneCategoryChanged);
			expect(editCalls).toHaveLength(9);
		} finally {
			dateNow.mockRestore();
			resetRwPrimaryDisplaysState();
		}
	});
});
