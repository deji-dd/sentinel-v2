import { type Client, DiscordAPIError, TextChannel } from "discord.js";

/**
 * The outcome of resolving a configured ranked-war display channel.
 *
 * Only `missing` (Discord says the channel does not exist) and `not-text` are
 * definitive reasons to drop the saved selection. Every other failure — the
 * bot starting up before its Discord client is logged in, a Discord 5xx, a
 * rate limit, missing permissions — must leave the configured channel alone so
 * a transient outage cannot erase it.
 */
export type RwDisplayChannelLookup =
	| { status: "ok"; channel: TextChannel }
	| { status: "missing" }
	| { status: "not-text" }
	| { status: "error"; error: unknown };

/** Discord's "Unknown Channel" JSON error code. */
const UNKNOWN_CHANNEL_CODE = 10003;

/**
 * Resolves one configured display channel from Discord.
 *
 * A rejected fetch is deliberately not collapsed into `missing`: the bot used
 * to `.catch(() => null)` and treat any error as "the channel was deleted",
 * which let a restart (queue events consumed before `client.login`) null every
 * saved channel selection for the faction whose displays were broadcasting.
 */
export async function resolveRwDisplayChannel(
	client: Client,
	channelId: string,
): Promise<RwDisplayChannelLookup> {
	let fetched: unknown;
	try {
		fetched = await client.channels.fetch(channelId);
	} catch (error) {
		if (
			error instanceof DiscordAPIError &&
			Number(error.code) === UNKNOWN_CHANNEL_CODE
		) {
			return { status: "missing" };
		}
		return { status: "error", error };
	}

	if (!fetched) return { status: "missing" };
	if (!(fetched instanceof TextChannel)) return { status: "not-text" };
	return { status: "ok", channel: fetched };
}
