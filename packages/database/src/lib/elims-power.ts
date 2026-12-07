import { eq } from "drizzle-orm";

import { db } from "../../index";
import { systemStates } from "../schema/system";

/**
 * Elims worker power flag — sole-writer accessors.
 *
 * `workersStopped` used to live inside the `elims:guild_config` JSON blob,
 * which both the API (`/v2/elims/worker/stop|start`) and the worker RPC
 * (`elims_stop_workers`/`elims_start_workers`) read-modify-wrote: exactly
 * the cross-process whole-blob race `.agents/AGENTS.md` forbids ("has
 * already destroyed live configuration"). It is now the typed
 * `system_states.workers_stopped` column (migration 0103 backfilled and
 * stripped the blob key).
 *
 * Ownership: the API is the ONLY writer (`setElimsWorkersStopped`, called
 * from the stop/start routes). The worker RPC cases are acknowledgement
 * no-ops kept for rolling-deploy compatibility — they must never write.
 * The elims cycles (team tracker, member stats) only read, via
 * `getElimsWorkersStopped`.
 */
export const ELIMS_GUILD_CONFIG_STATE_ID = "elims:guild_config";

/** Whether the elims background workers are powered off. Missing config = running. */
export async function getElimsWorkersStopped(): Promise<boolean> {
	const [row] = await db
		.select({ workersStopped: systemStates.workersStopped })
		.from(systemStates)
		.where(eq(systemStates.id, ELIMS_GUILD_CONFIG_STATE_ID))
		.limit(1);
	return row?.workersStopped ?? false;
}

/**
 * Set the elims power flag. Updates only the typed column (+ `updatedAt`) —
 * never the `data` blob — so it cannot revert concurrent config writes
 * from other processes. Creates the row if elims was never configured.
 */
export async function setElimsWorkersStopped(stopped: boolean): Promise<void> {
	const now = new Date();
	await db
		.insert(systemStates)
		.values({
			id: ELIMS_GUILD_CONFIG_STATE_ID,
			workersStopped: stopped,
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: systemStates.id,
			set: { workersStopped: stopped, updatedAt: now },
		});
}
