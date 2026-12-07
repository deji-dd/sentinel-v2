import { EventEmitter } from "node:events";

import type { TornSchema } from "@sentinel/schemas";

/**
 * Worker-internal event bus.
 *
 * Producers (log ingestion, faction attack feeds, ranked-war tracking) and
 * subscribers (personal ledger indexers, merc hit validation, retal/hit
 * counters) all run in the worker service, so this is a plain in-process
 * emitter — it only ever worked because producer and subscribers happened
 * to share a process, which is why it lives here rather than in the
 * scheduler (where it previously sat, misleadingly named, while importing
 * its payload type back from the worker).
 */
export type LogIngestSource = "forward" | "backfill" | "resync";

export type FactionAttackDirection = "incoming" | "outgoing";

/** Normalised attack shape shared with the merc validator and retal tracker. */
export interface FactionAttackEvent {
	attackId: number;
	factionId: number;
	direction: FactionAttackDirection;
	attackerId: number | null;
	attackerName: string | null;
	attackerFactionId: number | null;
	attackerFactionName: string | null;
	defenderId: number;
	defenderName: string | null;
	defenderFactionId: number | null;
	defenderFactionName: string | null;
	result: string | null;
	attackCode: string | null;
	isRankedWar: boolean;
	/** Finishing hit carried the Stricken weapon bonus (merc premium price). */
	isStricken: boolean;
	/** Unix seconds. */
	startedAt: number | null;
	/** Unix seconds, null while the attack is still in progress. */
	endedAt: number | null;
	/**
	 * Where the event came from. Absent on faction-feed records (the historical
	 * default); `personal` marks an attack read from the owner's own key while
	 * they are between family factions.
	 */
	source?: "faction" | "personal";
}

export type WorkerEvents = {
	log_backfill_completed: [];
	log_resync_completed: [];
	/**
	 * Fires after newly observed logs are persisted.
	 *
	 * `source` distinguishes the live forward poll from the historical backfill
	 * and resync paths. Subscribers that index logs into derived tables should
	 * handle every source; subscribers that would make a *live* API call or send
	 * a Discord message must check it, because a backfill page can contain logs
	 * from years ago and reacting to those as if they just happened produces
	 * pointless upstream requests and misleading notifications.
	 */
	logs_inserted: [
		logs: TornSchema<"UserLog">[],
		meta: { source: LogIngestSource },
	];
	/**
	 * Fires after newly observed faction attacks have been persisted to
	 * `faction_attack_logs`. Subscribers (merc hit validation, retal tracking)
	 * are fire-and-forget: the emitter does not await them, so a slow consumer
	 * can never stall ingestion.
	 */
	faction_attacks_ingested: [attacks: FactionAttackEvent[]];
	/** Fires after the Subversive ranked war tracking cycle refreshes war state. */
	ranked_war_updated: [];
};

class TypedEventEmitter extends EventEmitter {
	override emit<K extends keyof WorkerEvents>(
		event: K,
		...args: WorkerEvents[K]
	): boolean {
		return super.emit(event, ...args);
	}

	override on<K extends keyof WorkerEvents>(
		event: K,
		listener: (...args: WorkerEvents[K]) => void,
	): this {
		return super.on(event, listener as (...args: unknown[]) => void);
	}

	override once<K extends keyof WorkerEvents>(
		event: K,
		listener: (...args: WorkerEvents[K]) => void,
	): this {
		return super.once(event, listener as (...args: unknown[]) => void);
	}

	override off<K extends keyof WorkerEvents>(
		event: K,
		listener: (...args: WorkerEvents[K]) => void,
	): this {
		return super.off(event, listener as (...args: unknown[]) => void);
	}
}

export const workerEvents = new TypedEventEmitter();
