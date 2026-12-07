import { executeRetentionSweeps } from "@sentinel/database";

/**
 * Bounded retention pruning cycle for the queued `system:retention` job.
 * Runs every six hours; see `executeRetentionSweeps` in `@sentinel/database`.
 */
export async function runRetentionCycle(signal?: AbortSignal): Promise<void> {
	await executeRetentionSweeps(signal);
}
