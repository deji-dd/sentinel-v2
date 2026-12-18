import {
	and,
	db,
	eq,
	subversiveRwChannelConfigs,
	subversiveRwDisplayMessages,
} from "@sentinel/database";
import {
	hasLanded,
	RW_FRIENDLY_TRAVELING_CATEGORY,
	RW_TRAVELING_CATEGORY,
	type RwFriendlyTravelingBuckets,
	type RwFriendlyTravelLine,
	type RwTravelingBuckets,
	type RwTravelingDestination,
	type RwTravelingUpdate,
	type RwTravelLine,
	TRAVEL_DESTINATION_LABELS,
	type TravelDestination,
} from "@sentinel/schemas";
import { formatNumber } from "@sentinel/utils";
import {
	ActionRowBuilder,
	type Client,
	MessageFlags,
	StringSelectMenuBuilder as SelectMenu,
	type StringSelectMenuBuilder,
	type StringSelectMenuInteraction,
	TextChannel,
} from "discord.js";

import { createBaseEmbed, EMBED_COLORS } from "./embeds";
import { logger } from "./logger";
import { resolveRwDisplayChannel } from "./rw-display-channel";

/**
 * Renders the secondary ranked-war displays: where each side of the war is
 * outside Torn — flying to a country, or already sitting in one.
 *
 * Like the primary displays, the bot is a pure renderer — the scheduler groups
 * both away rosters and pushes them over the bot-events queue. Nothing here reads Torn.
 *
 * The secondary channel carries two persistent embeds: the opponent board and
 * our own faction's board. Each has one bold field per active destination plus
 * a select menu that expands a destination into an ephemeral player list. The
 * two boards share the render lifecycle but own separate message rows so one
 * can never be edited into the other.
 */

/**
 * Shortest gap between two repaints of the same faction.
 *
 * The scheduler pushes on a one-second war cadence and each repaint edits one
 * message. Five seconds leaves room to spare against Discord's per-channel
 * edit budget while still feeling live.
 */
const MIN_RENDER_INTERVAL_MS = 5_000;

/** How long a destination roster stays usable for a select-menu press. */
const ROSTER_CACHE_TTL_MS = 120_000;

const OPPONENT_SELECT_PREFIX = "rw_traveling_select:";
const FRIENDLY_SELECT_PREFIX = "rw_friendly_traveling_select:";

const PROFILE_URL = (id: number) =>
	`https://www.torn.com/profiles.php?XID=${id}`;

/** The fields the two travel boards share, regardless of which roster they show. */
interface TravelLineLike {
	id: number;
	hospitalUntil: number | null;
	kind: RwTravelLine["kind"];
}

const opponentRow = (line: RwTravelLine) => {
	const name = `[${line.name} [${line.id}]](${PROFILE_URL(line.id)}) • ${formatNumber(
		line.estimatedBs,
	)}`;

	// Only a player downed abroad carries a timer, and it is the actionable
	// half of their line: the hospital releases them, the country does not.
	return line.hospitalUntil === null
		? name
		: `${name} • In hospital • Out <t:${line.hospitalUntil}:R>`;
};

/**
 * A friendly row. Battle stats are never resolved for our own roster, so the
 * useful signal is last-seen — or the hospital timer for someone downed abroad.
 */
const friendlyRow = (line: RwFriendlyTravelLine) => {
	const name = `[${line.name} [${line.id}]](${PROFILE_URL(line.id)})`;
	if (line.hospitalUntil !== null) {
		return `${name} • In hospital • Out <t:${line.hospitalUntil}:R>`;
	}
	if (line.lastSeenAt === 0) return `${name} • Last seen unknown`;
	return `${name} • Last seen <t:${line.lastSeenAt}:R>`;
};

const people = (count: number) =>
	`${count} ${count === 1 ? "person" : "people"}`;

/**
 * One-line breakdown of a destination: how many players are still inbound and
 * how many have already landed.
 *
 * Shared by the embed field and the select option so the two can never disagree
 * about the same destination, and it keeps the original flying-only wording
 * ("2 people flying here") when nobody has landed yet.
 */
function summarizeDestination<TLine extends TravelLineLike>(
	players: readonly TLine[],
): string {
	const flying = players.filter((line) => !hasLanded(line.kind)).length;
	const landed = players.length - flying;

	const parts: string[] = [];
	if (flying > 0) parts.push(`${people(flying)} flying here`);
	if (landed > 0) parts.push(`${people(landed)} already there`);
	return parts.join(" • ");
}

/**
 * Builds a persistent travel embed.
 *
 * One field per active destination, bolded name with a plain count as the
 * value. When nobody is away the embed keeps the same title and says so in the
 * description instead — a titled empty state reads better than an embed that
 * silently loses its fields.
 *
 * Field count is bounded by Torn's 12 destinations, well under Discord's
 * 25-field limit.
 */
function buildTravelBoardEmbed<TLine extends TravelLineLike>(
	title: string,
	destinations: readonly RwTravelingDestination<TLine>[],
): ReturnType<typeof createBaseEmbed> {
	const embed = createBaseEmbed(
		title,
		destinations.length === 0
			? "Nobody is currently flying or abroad"
			: undefined,
		EMBED_COLORS.PRIMARY,
	);

	for (const { destination, players } of destinations) {
		embed.addFields({
			name: `**${TRAVEL_DESTINATION_LABELS[destination]}**`,
			value: summarizeDestination(players),
			inline: true,
		});
	}

	return embed;
}

/** The opponent's away roster, as shown since the secondary display was added. */
export function buildTravelingEmbed(
	opponentFactionName: string,
	destinations: RwTravelingBuckets,
): ReturnType<typeof createBaseEmbed> {
	return buildTravelBoardEmbed(
		`${opponentFactionName} • Players traveling or abroad`,
		destinations,
	);
}

/** Our own away roster, posted beneath the opponent board in the same channel. */
export function buildFriendlyTravelingEmbed(
	factionName: string,
	destinations: RwFriendlyTravelingBuckets,
): ReturnType<typeof createBaseEmbed> {
	return buildTravelBoardEmbed(
		`${factionName} • Our players traveling or abroad`,
		destinations,
	);
}

/**
 * Builds a destination select menu.
 *
 * Only destinations with at least one away player are offered: a dropdown full
 * of empty destinations would answer every selection with an empty list.
 * Returns null when nobody is away, since an empty select is not a legal
 * component.
 */
function buildSelectRow<TLine extends TravelLineLike>(
	customId: string,
	placeholder: string,
	destinations: readonly RwTravelingDestination<TLine>[],
): ActionRowBuilder<StringSelectMenuBuilder> | null {
	if (destinations.length === 0) return null;

	const select = new SelectMenu()
		.setCustomId(customId)
		.setPlaceholder(placeholder)
		.addOptions(
			destinations.map(({ destination, players }) => ({
				label: TRAVEL_DESTINATION_LABELS[destination],
				// Discord caps option labels at 100 chars and values at 100.
				// The label is already a fixed short name, so reuse it as the
				// value and let the handler map back through the roster cache.
				value: destination,
				description: summarizeDestination(players),
			})),
		);

	return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
}

export function buildTravelingSelectRow(
	factionId: number,
	destinations: RwTravelingBuckets,
): ActionRowBuilder<StringSelectMenuBuilder> | null {
	return buildSelectRow(
		`${OPPONENT_SELECT_PREFIX}${factionId}`,
		"Select a destination for player details...",
		destinations,
	);
}

export function buildFriendlyTravelingSelectRow(
	factionId: number,
	destinations: RwFriendlyTravelingBuckets,
): ActionRowBuilder<StringSelectMenuBuilder> | null {
	return buildSelectRow(
		`${FRIENDLY_SELECT_PREFIX}${factionId}`,
		"Select a destination to see our players...",
		destinations,
	);
}

/**
 * Titles the detail embed after what the bucket actually holds.
 *
 * A bucket of nothing but inbound players keeps the original "Traveling to
 * Japan"; one that has landed players says so, because "traveling to" would
 * describe a player who is already standing in the country.
 */
function destinationTitle<TLine extends TravelLineLike>(
	factionName: string,
	destination: TravelDestination,
	players: readonly TLine[],
): string {
	const flying = players.some((line) => !hasLanded(line.kind));
	const landed = players.some((line) => hasLanded(line.kind));

	if (flying && landed) {
		return `${factionName} • In or traveling to ${destination}`;
	}
	if (landed) return `${factionName} • In ${destination}`;
	return `${factionName} • Traveling to ${destination}`;
}

/**
 * The player list for one destination, split into headings only when both kinds
 * are present.
 *
 * The raw destination is used in the title rather than the display label: the
 * label exists to disambiguate "Torn" from a country inside the embed field
 * list and the dropdown, but interpolated into a sentence it produces
 * "Traveling to Returning to Torn".
 */
function destinationDescription<TLine extends TravelLineLike>(
	players: readonly TLine[],
	formatRow: (line: TLine) => string,
): string {
	const flying = players.filter((line) => !hasLanded(line.kind));
	const landed = players.filter((line) => hasLanded(line.kind));

	// A single-kind bucket needs no headings — the title already says which it
	// is, and two headings with an empty side would only add noise.
	if (flying.length === 0 || landed.length === 0) {
		return players.map(formatRow).join("\n");
	}

	return [
		"**Flying here**",
		...flying.map(formatRow),
		"",
		"**Already there**",
		...landed.map(formatRow),
	].join("\n");
}

function buildDestinationEmbed<TLine extends TravelLineLike>(
	factionName: string,
	destination: TravelDestination,
	players: readonly TLine[],
	formatRow: (line: TLine) => string,
): ReturnType<typeof createBaseEmbed> | null {
	if (players.length === 0) return null;

	return createBaseEmbed(
		destinationTitle(factionName, destination, players),
		destinationDescription(players, formatRow),
		EMBED_COLORS.PRIMARY,
	);
}

/**
 * The ephemeral detail embed for an opponent destination.
 *
 * Returns null when the destination is unknown or empty so the caller can
 * answer with a plain message instead of a contentless embed.
 */
export function buildTravelingDestinationEmbed(
	opponentFactionName: string,
	destination: TravelDestination,
	players: readonly RwTravelLine[],
): ReturnType<typeof createBaseEmbed> | null {
	return buildDestinationEmbed(
		opponentFactionName,
		destination,
		players,
		opponentRow,
	);
}

/** The ephemeral detail embed for one of our own destinations. */
export function buildFriendlyTravelingDestinationEmbed(
	factionName: string,
	destination: TravelDestination,
	players: readonly RwFriendlyTravelLine[],
): ReturnType<typeof createBaseEmbed> | null {
	return buildDestinationEmbed(factionName, destination, players, friendlyRow);
}

/** Test seam: drops every piece of in-memory state. */
export function resetRwTravelingState(): void {
	rosterCache.clear();
	rendersInFlight.clear();
	repaintRequested.clear();
	lastRenderAtMs.clear();
}

/* ────────────────────────── roster cache ────────────────────────── */

interface CachedTravelRoster {
	opponentFactionName: string;
	factionName: string;
	destinations: RwTravelingBuckets;
	friendlyDestinations: RwFriendlyTravelingBuckets;
	timestamp: number;
}

const rosterCache = new Map<number, CachedTravelRoster>();

/**
 * Coalescing flag rather than a queue. A render already in flight reflects the
 * newest payload it will see, and any push landing mid-render is picked up by
 * the trailing pass. Queueing would build an unbounded backlog at a one-second
 * cadence.
 */
const rendersInFlight = new Set<number>();
const repaintRequested = new Set<number>();
const lastRenderAtMs = new Map<number, number>();

/* ────────────────────────── persistence ────────────────────────── */

const TRAVEL_CATEGORIES = [
	RW_TRAVELING_CATEGORY,
	RW_FRIENDLY_TRAVELING_CATEGORY,
] as const;

/**
 * Reads the tracked message id for one of this faction's travel embeds.
 *
 * Scoped to the board's own category so it can never collide with the four
 * primary rows or the friendly revive board sharing this table.
 */
async function loadTrackedMessageId(
	factionId: number,
	category: string,
): Promise<string | null> {
	const [row] = await db
		.select({ messageId: subversiveRwDisplayMessages.messageId })
		.from(subversiveRwDisplayMessages)
		.where(
			and(
				eq(subversiveRwDisplayMessages.factionId, factionId),
				eq(subversiveRwDisplayMessages.category, category),
			),
		)
		.limit(1);

	return row?.messageId ?? null;
}

async function persistMessageId(
	factionId: number,
	category: string,
	messageId: string,
): Promise<void> {
	await db
		.insert(subversiveRwDisplayMessages)
		.values({ factionId, category, messageId })
		.onConflictDoUpdate({
			target: [
				subversiveRwDisplayMessages.factionId,
				subversiveRwDisplayMessages.category,
			],
			set: { messageId, updatedAt: new Date() },
		});
}

async function clearTrackedMessageId(
	factionId: number,
	category: string,
): Promise<void> {
	await db
		.delete(subversiveRwDisplayMessages)
		.where(
			and(
				eq(subversiveRwDisplayMessages.factionId, factionId),
				eq(subversiveRwDisplayMessages.category, category),
			),
		);
}

/* ────────────────────────── teardown ────────────────────────── */

/**
 * Deletes one tracked travel embed and forgets its id.
 *
 * The id is cleared even when deletion fails: a message this bot can no longer
 * reach is worse than a missing row, and keeping the id would make the next war
 * try to edit a message that will never resolve.
 */
async function deleteTrackedMessage(
	client: Client,
	factionId: number,
	category: string,
	channelId: string | null,
): Promise<number> {
	const messageId = await loadTrackedMessageId(factionId, category);
	if (!messageId) return 0;

	let deleted = 0;
	if (channelId) {
		const channel = (await client.channels
			.fetch(channelId)
			.catch(() => null)) as TextChannel | null;

		if (channel && "messages" in channel) {
			try {
				const message = await channel.messages
					.fetch(messageId)
					.catch(() => null);
				if (message) {
					await message.delete();
					deleted = 1;
				}
			} catch (err) {
				logger.warn(
					`Failed deleting ranked-war travel embed ${messageId}:`,
					err,
				);
			}
		}
	}

	await clearTrackedMessageId(factionId, category);
	return deleted;
}

/** Deletes both travel embeds and forgets their ids. */
export async function teardownRwTravelingDisplays(
	client: Client,
	factionId: number,
	channelId: string | null,
): Promise<number> {
	rosterCache.delete(factionId);

	let deleted = 0;
	for (const category of TRAVEL_CATEGORIES) {
		deleted += await deleteTrackedMessage(
			client,
			factionId,
			category,
			channelId,
		);
	}
	return deleted;
}

/* ────────────────────────── rendering ────────────────────────── */

/**
 * Marks the channel selection unusable when the selected channel has gone away.
 *
 * Nulling the selection stops the scheduler repainting into a channel that no
 * longer exists, and lets an admin re-pick from the dashboard. Without this a
 * deleted secondary channel would sit in the config forever, since the read
 * path cannot distinguish "deleted" from "configured but empty".
 */
async function invalidateChannelConfig(
	factionId: number,
	channelId: string,
	reason: string,
): Promise<void> {
	logger.warn(
		`Ranked-war secondary display channel ${channelId} for faction ${factionId} ${reason}. Clearing the selection.`,
	);
	await db
		.update(subversiveRwChannelConfigs)
		.set({ secondaryDisplaysChannelId: null, updatedAt: new Date() })
		.where(eq(subversiveRwChannelConfigs.factionId, factionId))
		.catch((err) =>
			logger.warn(
				`Failed clearing invalid secondary channel for faction ${factionId}:`,
				err,
			),
		);
}

/** Edits the tracked message for one board, or sends and starts tracking it. */
async function renderBoard(
	client: Client,
	channel: TextChannel,
	factionId: number,
	category: string,
	board: {
		embeds: ReturnType<typeof createBaseEmbed>[];
		components: ActionRowBuilder<StringSelectMenuBuilder>[];
	},
): Promise<void> {
	try {
		const trackedId = await loadTrackedMessageId(factionId, category);
		if (trackedId) {
			// Edit by id without a round-trip GET first; a deleted message
			// falls through to posting a replacement below.
			const edited = await channel.messages
				.edit(trackedId, board)
				.catch(() => null);
			if (edited) return;
		}

		const sent = await channel.send(board);
		await persistMessageId(factionId, category, sent.id);
	} catch (err) {
		logger.error(
			`Failed rendering ranked-war travel board ${category} for faction ${factionId}:`,
			err,
		);
	}
}

async function renderRwTravelingDisplays(
	client: Client,
	update: RwTravelingUpdate,
): Promise<void> {
	const { factionId, channelId } = update;

	// The war ended: remove both embeds rather than leaving a finished war's
	// travel data on screen. The payload carries the last known channel so the
	// messages can still be located.
	if (update.warState === "no_war") {
		await teardownRwTravelingDisplays(client, factionId, channelId);
		return;
	}

	if (!channelId) {
		// The admin deselected the secondary channel. Whatever was rendered
		// belongs to the old selection and should not linger.
		await teardownRwTravelingDisplays(client, factionId, null);
		return;
	}

	const lookup = await resolveRwDisplayChannel(client, channelId);

	// A failed fetch that is not a definitive "unknown channel" is transient:
	// keep the saved selection and skip this tick instead of clearing config.
	if (lookup.status === "error") {
		logger.warn(
			`Could not resolve ranked-war secondary display channel ${channelId} for faction ${factionId}; keeping the selection:`,
			lookup.error,
		);
		return;
	}

	if (lookup.status !== "ok") {
		await invalidateChannelConfig(
			factionId,
			channelId,
			lookup.status === "missing"
				? "no longer exists"
				: "is not a text channel",
		);
		await teardownRwTravelingDisplays(client, factionId, channelId);
		return;
	}

	const channel = lookup.channel;
	const opponentSelectRow = buildTravelingSelectRow(
		factionId,
		update.destinations,
	);
	const friendlySelectRow = buildFriendlyTravelingSelectRow(
		factionId,
		update.friendlyDestinations,
	);

	await renderBoard(client, channel, factionId, RW_TRAVELING_CATEGORY, {
		embeds: [
			buildTravelingEmbed(update.opponentFactionName, update.destinations),
		],
		components: opponentSelectRow ? [opponentSelectRow] : [],
	});
	await renderBoard(
		client,
		channel,
		factionId,
		RW_FRIENDLY_TRAVELING_CATEGORY,
		{
			embeds: [
				buildFriendlyTravelingEmbed(
					update.factionName,
					update.friendlyDestinations,
				),
			],
			components: friendlySelectRow ? [friendlySelectRow] : [],
		},
	);
}

/**
 * Entry point for one scheduler push.
 *
 * Caches both rosters for select-menu presses, then repaints unless a render is
 * already running or the minimum interval has not elapsed.
 */
export async function updateRwTravelingDisplays(
	client: Client,
	update: RwTravelingUpdate,
): Promise<void> {
	const factionId = update.factionId;

	// A war-ended teardown is terminal, not a repaint: run it immediately so it
	// is never swallowed by the render throttle or the roster cache.
	if (update.warState === "no_war") {
		try {
			await renderRwTravelingDisplays(client, update);
		} catch (err) {
			logger.error(
				`Failed tearing down ranked-war travel displays for faction ${factionId}:`,
				err,
			);
		}
		return;
	}

	rosterCache.set(factionId, {
		opponentFactionName: update.opponentFactionName,
		factionName: update.factionName,
		destinations: update.destinations,
		friendlyDestinations: update.friendlyDestinations,
		timestamp: Date.now(),
	});

	if (rendersInFlight.has(factionId)) {
		repaintRequested.add(factionId);
		return;
	}

	if (
		Date.now() - (lastRenderAtMs.get(factionId) ?? 0) <
		MIN_RENDER_INTERVAL_MS
	) {
		return;
	}

	rendersInFlight.add(factionId);
	try {
		do {
			repaintRequested.delete(factionId);
			const current = rosterCache.get(factionId);
			if (!current) break;
			lastRenderAtMs.set(factionId, Date.now());
			await renderRwTravelingDisplays(client, {
				...update,
				opponentFactionName: current.opponentFactionName,
				factionName: current.factionName,
				destinations: current.destinations,
				friendlyDestinations: current.friendlyDestinations,
			});
		} while (repaintRequested.has(factionId));
	} catch (err) {
		logger.error(
			`Failed updating ranked-war travel displays for faction ${factionId}:`,
			err,
		);
	} finally {
		rendersInFlight.delete(factionId);
	}
}

/* ────────────────────────── select menus ────────────────────────── */

function isTravelDestination(value: string): value is TravelDestination {
	return value in TRAVEL_DESTINATION_LABELS;
}

/**
 * Shared handler for a destination selection on either travel embed.
 *
 * Serves from the in-memory roster cache. Torn reports no arrival time for a
 * traveling player (`status.until` is null), so the list cannot show an ETA for
 * them — it is a snapshot of who is inbound and who has already landed. The one
 * timer it can show belongs to a player downed abroad, whose hospital stay Torn
 * does clock.
 */
async function handleTravelingSelect<TLine extends TravelLineLike>(
	interaction: StringSelectMenuInteraction,
	prefix: string,
	rosterOf: (cached: CachedTravelRoster) => {
		factionName: string;
		destinations: readonly RwTravelingDestination<TLine>[];
	},
	buildEmbed: (
		factionName: string,
		destination: TravelDestination,
		players: readonly TLine[],
	) => ReturnType<typeof createBaseEmbed> | null,
	emptyContent: string,
	staleContent: string,
): Promise<void> {
	if (!interaction.customId.startsWith(prefix)) return;

	const factionId = Number(interaction.customId.split(":")[1]);
	const destination = interaction.values[0];

	if (
		!Number.isFinite(factionId) ||
		!destination ||
		!isTravelDestination(destination)
	) {
		return;
	}

	try {
		const cached = rosterCache.get(factionId);
		if (!cached || Date.now() - cached.timestamp >= ROSTER_CACHE_TTL_MS) {
			await interaction.reply({
				content: staleContent,
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		const { factionName, destinations } = rosterOf(cached);
		const bucket = destinations.find((d) => d.destination === destination);
		const embed = bucket
			? buildEmbed(factionName, bucket.destination, bucket.players)
			: null;

		// The destination can vanish between renders, so answer with a plain
		// message rather than an embed with no content.
		await interaction.reply({
			...(embed ? { embeds: [embed] } : { content: emptyContent }),
			flags: MessageFlags.Ephemeral,
		});
	} catch (err) {
		logger.error("Failed handling ranked-war travel destination select:", err);
	}
}

export async function handleRwTravelingSelect(
	interaction: StringSelectMenuInteraction,
): Promise<void> {
	await handleTravelingSelect(
		interaction,
		OPPONENT_SELECT_PREFIX,
		(cached) => ({
			factionName: cached.opponentFactionName,
			destinations: cached.destinations,
		}),
		buildTravelingDestinationEmbed,
		"Nobody is currently flying to or sitting in that destination.",
		"That travel roster is no longer cached. The display refreshes automatically within a few seconds — try again.",
	);
}

export async function handleRwFriendlyTravelingSelect(
	interaction: StringSelectMenuInteraction,
): Promise<void> {
	await handleTravelingSelect(
		interaction,
		FRIENDLY_SELECT_PREFIX,
		(cached) => ({
			factionName: cached.factionName,
			destinations: cached.friendlyDestinations,
		}),
		buildFriendlyTravelingDestinationEmbed,
		"None of our members are currently flying to or sitting in that destination.",
		"That travel roster is no longer cached. The display refreshes automatically within a few seconds — try again.",
	);
}
