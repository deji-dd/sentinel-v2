import {
	and,
	db,
	eq,
	type NewSubversiveDibsRequestRow,
	subversiveDibsRequests,
} from "@sentinel/database";
import type { DibsRequest } from "@sentinel/schemas";
import { Logger } from "@sentinel/utils";

const logger = new Logger("API", "DibsRequestStore");

/**
 * Standing dibs requests, one row per member per family faction.
 *
 * The manager keeps a RAM copy for the hot 1-second evaluation loop, but the
 * queue must survive a redeploy: losing it would silently drop members' places
 * and mix the Discord and script lists. Unlike the dibs board, requests change
 * only when a member joins, leaves or is rotated, so they are written straight
 * through instead of being debounced.
 */
class DibsRequestStore {
	private writeQueue: Promise<void> = Promise.resolve();

	async load(): Promise<DibsRequest[]> {
		try {
			const rows = await db.select().from(subversiveDibsRequests);
			return rows.map(rowToRequest);
		} catch (err) {
			logger.warn("Failed to read persisted dibs requests:", err);
			return [];
		}
	}

	async upsert(request: DibsRequest): Promise<void> {
		const values = requestToRow(request);
		this.writeQueue = this.writeQueue.then(async () => {
			try {
				await db
					.insert(subversiveDibsRequests)
					.values(values)
					.onConflictDoUpdate({
						target: [
							subversiveDibsRequests.factionId,
							subversiveDibsRequests.tornId,
						],
						set: {
							tornName: values.tornName,
							platform: values.platform,
							discordId: values.discordId,
							discordTag: values.discordTag,
							minFF: values.minFF,
							maxFF: values.maxFF,
							requestedAt: values.requestedAt,
							updatedAt: new Date(),
						},
					});
			} catch (err) {
				logger.warn("Failed to persist dibs request:", err);
			}
		});
		return this.writeQueue;
	}

	async remove(factionId: number, tornId: number): Promise<void> {
		this.writeQueue = this.writeQueue.then(async () => {
			try {
				await db
					.delete(subversiveDibsRequests)
					.where(
						and(
							eq(subversiveDibsRequests.factionId, factionId),
							eq(subversiveDibsRequests.tornId, tornId),
						),
					);
			} catch (err) {
				logger.warn("Failed to delete dibs request:", err);
			}
		});
		return this.writeQueue;
	}

	async flush(): Promise<void> {
		await this.writeQueue;
	}

	/** Removes all requests for a faction (test helper). */
	async clear(factionId: number): Promise<void> {
		this.writeQueue = this.writeQueue.then(async () => {
			try {
				await db
					.delete(subversiveDibsRequests)
					.where(eq(subversiveDibsRequests.factionId, factionId));
			} catch (err) {
				logger.warn("Failed to clear dibs requests:", err);
			}
		});
		await this.writeQueue;
	}
}

function requestToRow(request: DibsRequest): NewSubversiveDibsRequestRow {
	return {
		factionId: request.factionId,
		tornId: request.tornId,
		tornName: request.tornName,
		platform: request.platform,
		discordId: request.discordId ?? null,
		discordTag: request.discordTag ?? null,
		minFF: request.minFF,
		maxFF: request.maxFF,
		requestedAt: new Date(request.requestedAt),
	};
}

function rowToRequest(
	row: typeof subversiveDibsRequests.$inferSelect,
): DibsRequest {
	return {
		factionId: row.factionId,
		tornId: row.tornId,
		tornName: row.tornName,
		platform: row.platform === "discord" ? "discord" : "script",
		discordId: row.discordId ?? undefined,
		discordTag: row.discordTag ?? undefined,
		minFF: row.minFF,
		maxFF: row.maxFF,
		requestedAt: new Date(row.requestedAt).getTime(),
	};
}

export const dibsRequestStore = new DibsRequestStore();
