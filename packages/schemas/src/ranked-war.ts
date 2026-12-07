/**
 * Shared ranked-war payload contracts.
 *
 * Produced by the worker service's ranked-war cycle and consumed by the API
 * service over the api-events queue (and by the worker's own bucket
 * classifiers). These types previously lived duplicated in both services —
 * and were imported across the scheduler/worker boundary for the bucket
 * classifiers — so they now live with the other cross-service contracts.
 */

export type WarState = "no_war" | "scheduled" | "active";

export interface RankedWarOpponent {
	id: number;
	name: string;
	level: number;
	daysInFaction: number;
	position: string;
	isOnWall: boolean;
	isInOc: boolean;
	hasEarlyDischarge: boolean;
	/**
	 * Torn's standing "this player allows revives" permission flag, NOT a live
	 * "is down right now" state. Only meaningful combined with a Hospital
	 * status: a player is actually revivable when this is true AND
	 * `status.state === "Hospital"`.
	 *
	 * Optional because this payload arrives over the api-events queue from
	 * the worker and older workers omit it; the worker always populates it.
	 */
	isRevivable?: boolean;
	/**
	 * The player's revive opt-in preference. Torn only populates this for the
	 * key's own faction; it reads "Unknown" for every opponent member, so
	 * cross-faction logic must rely on `isRevivable` instead.
	 */
	reviveSetting?: string;
	lastAction: {
		status: string;
		timestamp: number;
		relative: string;
	};
	status: {
		description: string;
		details: string | null;
		state: string;
		color: string;
		until: number | null;
		planeImageType?: string;
	};
	estimatedBs: number;
	estimatedScore: number;
}

export interface CurrentWarInfo {
	state: WarState;
	warId: number | null;
	start: number | null;
	target: number | null;
	winner: number | null;
	opponent: {
		id: number;
		name: string;
		score: number;
		chain: number;
	} | null;
	subversive: {
		id: number;
		name: string;
		score: number;
		chain: number;
	} | null;
	lastUpdated: number;
}
