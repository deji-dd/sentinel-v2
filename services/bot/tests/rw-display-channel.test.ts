import { describe, expect, it } from "bun:test";

import { type Client, DiscordAPIError, TextChannel } from "discord.js";

import { resolveRwDisplayChannel } from "../src/lib/rw-display-channel";

/**
 * The bot used to turn every failed `channels.fetch` into "the channel was
 * deleted" and null the saved selection. A bot restart did exactly that: its
 * event worker started consuming queued ranked-war updates before
 * `client.login()` had given it a Discord REST token. These tests pin the
 * distinction between a definitely-missing channel and a transient failure.
 */

function fakeClient(fetch: () => Promise<unknown>): Client {
	return { channels: { fetch } } as unknown as Client;
}

function discordApiError(code: number, status = 404): DiscordAPIError {
	return new DiscordAPIError(
		{ code, message: "Unknown Channel" },
		code,
		status,
		"GET",
		"/channels/1200484799169712249",
		{ body: null, files: null } as never,
	);
}

describe("resolveRwDisplayChannel", () => {
	it("reports a channel Discord says no longer exists as missing", async () => {
		const client = fakeClient(async () => {
			throw discordApiError(10003);
		});

		await expect(
			resolveRwDisplayChannel(client, "1200484799169712249"),
		).resolves.toEqual({ status: "missing" });
	});

	it("keeps the selection when the fetch fails for a transient reason", async () => {
		// e.g. the client was not logged in yet, a Discord 5xx, rate limit,
		// network failure or a missing Discord token.
		const error = new Error("The token is not set");
		const client = fakeClient(async () => {
			throw error;
		});

		await expect(
			resolveRwDisplayChannel(client, "1200484799169712249"),
		).resolves.toEqual({ status: "error", error });
	});

	it("keeps the selection when the bot loses access to the channel", async () => {
		const client = fakeClient(async () => {
			throw discordApiError(50001, 403);
		});

		const lookup = await resolveRwDisplayChannel(client, "1200484799169712249");

		expect(lookup.status).toBe("error");
	});

	it("reports a non-text channel as not-text rather than a failed fetch", async () => {
		const client = fakeClient(async () => ({ type: 2 }));

		await expect(
			resolveRwDisplayChannel(client, "1200484799169712249"),
		).resolves.toEqual({ status: "not-text" });
	});

	it("returns the text channel when it resolves", async () => {
		const channel = Object.create(TextChannel.prototype) as TextChannel;
		const client = fakeClient(async () => channel);

		await expect(
			resolveRwDisplayChannel(client, "1200484799169712249"),
		).resolves.toEqual({ status: "ok", channel });
	});

	it("reports a missing fetch result as missing", async () => {
		const client = fakeClient(async () => null);

		await expect(
			resolveRwDisplayChannel(client, "1200484799169712249"),
		).resolves.toEqual({ status: "missing" });
	});
});
