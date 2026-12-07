import { randomUUID } from "node:crypto";

import { enqueueOneOffJob, requestFromWorker } from "@sentinel/queue";
import {
	type BulkVerificationProgressData,
	type FactionMember,
	type GuildMemberVerificationInput,
	isFiniteNumber,
	isNonEmptyString,
	isResolvedElimsUser,
	isVerificationResponse,
	type ResolvedElimsUser,
	type VerificationRequest,
	type VerificationResponse,
} from "@sentinel/schemas";

import { logger } from "./logger";

/**
 * Synchronous requests from the bot to the worker service, plus the
 * bot-initiated bulk verification stream.
 *
 * These replace the former Unix-socket IPC client to the scheduler
 * (`sentinel_worker.sock`): single verification and faction-member fetches
 * are worker-rpc request/response calls, while bulk verification is a
 * long-running slow-lane one-off whose progress streams back over
 * bot-events (see {@link handleBulkVerificationProgress}).
 */

/**
 * Runs one member verification in the worker (`verification_request` RPC).
 * Resolves with the verification outcome (including failure responses the
 * worker builds itself); rejects only when the worker cannot be reached
 * within `timeoutMs`.
 */
export async function sendVerificationRequest(
	jobData: VerificationRequest,
	timeoutMs = 20_000,
): Promise<VerificationResponse> {
	const result = await requestFromWorker<VerificationResponse>(
		"verification_request",
		jobData,
		{ timeoutMs, retries: 0 },
	);
	if (!result) {
		throw new Error(
			"Verification job timed out. Worker did not respond in time.",
		);
	}
	if (!isVerificationResponse(result)) {
		throw new Error("Worker returned an invalid verification response.");
	}
	return result;
}

export type BulkVerificationProgressCallback = (
	progress: BulkVerificationProgressData,
) => void | Promise<void>;

export type BulkVerificationResult = {
	guildId: string;
	processed: number;
	total: number;
	updated: number;
	errors: number;
};

type PendingBulkRequest = {
	resolve: (data: BulkVerificationResult) => void;
	reject: (reason: Error) => void;
	onProgress?: BulkVerificationProgressCallback;
	inactivityTimeoutMs: number;
	/**
	 * Budget for draining queued `onProgress` callbacks after the worker's
	 * terminal event, before the caller is settled. Separate from the
	 * inactivity timeout: once the terminal event arrives the worker has
	 * responded, so "no word from the worker" no longer applies — what
	 * remains is local Discord work that can legitimately lag completion
	 * while a large guild's edits drain sequentially.
	 */
	drainTimeoutMs: number;
	timer: NodeJS.Timeout;
	/** Serialized chain of non-terminal `onProgress` invocations. */
	progressChain: Promise<void>;
	/**
	 * True once the caller has been (or is about to be) settled by timeout
	 * or terminal outcome. Queued callbacks check this before invoking
	 * `onProgress`, so settling actually cancels not-yet-started edits
	 * instead of letting an orphaned chain apply them behind the caller's
	 * back (and behind a second, guard-released run).
	 */
	settled: boolean;
	/** True once a terminal event has been seen; late `running` events drop. */
	terminalSeen: boolean;
};

function inactivityTimeoutError(): Error {
	return new Error(
		"Bulk verification timed out. Worker did not respond in time.",
	);
}

function drainTimeoutError(): Error {
	return new Error(
		"Bulk verification timed out while applying final Discord updates.",
	);
}

/**
 * (Re-)arms the inactivity timer for `pending`. Called BEFORE any awaited
 * callback work in {@link handleBulkVerificationProgress}: previously the
 * timer was cleared while `onProgress` was awaited and only re-armed after,
 * so a hung callback (the `/verifyall` handler sequentially awaits Discord
 * role calls per member) disabled the timeout entirely — and, since the
 * bot-events worker is concurrency-1, wedged every other bot event behind
 * it. Firing removes the request, marks it settled (cancelling queued
 * callbacks), and rejects its promise.
 */
function armInactivityTimer(
	requestId: string,
	pending: PendingBulkRequest,
): void {
	clearTimeout(pending.timer);
	pending.timer = setTimeout(() => {
		pending.settled = true;
		if (pendingBulkRequests.get(requestId) === pending) {
			pendingBulkRequests.delete(requestId);
		}
		pending.reject(inactivityTimeoutError());
	}, pending.inactivityTimeoutMs);
}

const pendingBulkRequests = new Map<string, PendingBulkRequest>();

/**
 * Dispatches one streamed bulk-verification progress event to the pending
 * `/verifyall` request it belongs to. Returns `false` when no interactive
 * request matches, so the caller can fall back to the cron logger.
 *
 * Mirrors the former IPC listener: every non-terminal event resets the
 * inactivity timer, `completed` resolves with the tallies carried by the
 * progress event itself, and `failed` rejects with its message.
 *
 * Ordering vs. head-of-line blocking: this runs inside the concurrency-1
 * bot-events worker, so it must not sit on a slow `onProgress` callback
 * (the `/verifyall` handler sequentially awaits Discord role calls per
 * member). Non-terminal (`running`) callbacks are therefore appended to
 * the request's serialized progress chain and this function returns
 * without awaiting them — callback order is preserved, other bot events
 * are not blocked, and a hung callback cannot wedge the queue. The
 * terminal settle still waits for the callback backlog (behind any
 * queued running callbacks) — resolving first would race the caller's
 * continuation (e.g. `/verifyall`'s final embed) against the final
 * Discord edits — but that wait happens detached from this dispatcher
 * (see the terminal branch), so the bot-events job itself completes
 * immediately and never head-of-line-blocks other events.
 *
 * The terminal drain has its OWN budget, separate from inactivity: the
 * worker has already sent its terminal event, so "the worker went quiet"
 * no longer applies — the remaining lag is local, sequential Discord
 * edits draining behind `completed`, which for a large guild can
 * legitimately exceed one inactivity window. Racing that backlog against
 * a fresh inactivity timeout used to report a succeeded run as timed
 * out, release the caller's guard for a second concurrent run, and leave
 * the orphaned chain applying edits. Now the inactivity timer is cleared
 * at the terminal event, the drain is bounded by `drainTimeoutMs`, and
 * either timeout sets `settled`, which queued callbacks check before
 * invoking `onProgress` — so a timeout cancels edits that have not
 * started yet instead of orphaning them. A throwing callback is logged
 * and swallowed, as before — it must not mask the terminal outcome
 * carried by the progress event.
 */
export async function handleBulkVerificationProgress(
	requestId: string,
	progress: BulkVerificationProgressData,
): Promise<boolean> {
	const pending = pendingBulkRequests.get(requestId);
	if (!pending) return false;

	const isTerminal = progress.status !== "running";

	if (pending.terminalSeen) {
		// Anything after the terminal event is stale — including a
		// second terminal event (bot-events redelivery, or the worker
		// emitting `completed` and then a `failed` from its error
		// path): the first drain owns the settle, and a second drain
		// would re-invoke the terminal callback (duplicate Discord
		// edits) and race the first settle.
		return true;
	}
	if (!isTerminal) {
		// Re-arm BEFORE any await: if callback work hangs, the inactivity
		// timeout still fires and settles the request.
		armInactivityTimer(requestId, pending);
	}

	const runCallback = async (): Promise<void> => {
		// Settled (timeout or terminal outcome): do not start queued edits
		// the caller has already been told timed out / finished without.
		// An invocation already in flight cannot be cancelled, but every
		// not-yet-started callback in the chain stops here.
		if (pending.settled) return;
		try {
			await pending.onProgress?.(progress);
		} catch (err) {
			// Guard the logger call too: if it throws (e.g. EPIPE on a
			// dead log transport), runCallback must still never reject —
			// a rejected link would poison the chain and skip every
			// queued callback behind it.
			try {
				logger.error(
					"Error in onProgress callback for bulk verification:",
					err,
				);
			} catch {
				// Logging must never break progress delivery.
			}
		}
	};

	if (!isTerminal) {
		if (pending.onProgress) {
			// Fire-and-chain: keep per-request callback order without
			// blocking the bot-events worker on Discord role calls.
			// The `.catch` keeps the chain alive even if a link somehow
			// rejected (runCallback itself never does by construction).
			pending.progressChain = pending.progressChain
				.catch(() => {})
				.then(runCallback);
		}
		return true;
	}

	pending.terminalSeen = true;
	// The worker has responded (terminal event): inactivity no longer
	// applies. Clear its timer so it cannot fire mid-drain and report a
	// completed run as timed out.
	clearTimeout(pending.timer);

	// Settle the caller from the terminal event. No-op when the request
	// was already removed (drain timeout above, a concurrent terminal
	// event, an enqueue failure) — settling twice is harmless, but a
	// removed request must not be resurrected or re-timered.
	const settleTerminal = (): void => {
		if (pendingBulkRequests.get(requestId) !== pending) return;
		pending.settled = true;
		clearTimeout(pending.timer);
		pendingBulkRequests.delete(requestId);
		if (progress.status === "failed") {
			pending.reject(
				new Error(progress.message || "Bulk verification failed."),
			);
		} else {
			pending.resolve({
				guildId: progress.guildId,
				processed: progress.processed,
				total: progress.total,
				updated: progress.updated,
				errors: progress.errors,
			});
		}
	};

	if (!pending.onProgress) {
		settleTerminal();
		return true;
	}

	// Detached drain: the caller settles only after the callback backlog
	// finishes (or the drain budget expires), but this dispatcher must
	// NOT await that — it runs inside the concurrency-1 bot-events
	// worker, and awaiting here head-of-line-blocked every other bot
	// event behind a large guild's sequential Discord edits for up to
	// the drain budget. The chain keeps running in the bot process;
	// `settled` (set by the drain timer or `settleTerminal`) stops
	// not-yet-started callbacks from applying edits after the caller
	// has been told the request timed out.
	const callbackDone = (async (): Promise<void> => {
		await pending.progressChain.catch(() => {});
		await runCallback();
	})();
	let fireDrainTimeout: () => void = () => {};
	const drainPromise = new Promise<void>((resolve) => {
		fireDrainTimeout = resolve;
	});
	const drainTimer = setTimeout(() => {
		pending.settled = true;
		if (pendingBulkRequests.get(requestId) === pending) {
			pendingBulkRequests.delete(requestId);
		}
		pending.reject(drainTimeoutError());
		fireDrainTimeout();
	}, pending.drainTimeoutMs);
	void (async () => {
		try {
			await Promise.race([callbackDone, drainPromise]);
		} catch {
			// callbackDone cannot reject by construction (runCallback
			// swallows callback + logger errors, and the chain link is
			// catch-guarded) — but the settle below is unconditional:
			// skipping it would leak the pending entry and hang the
			// caller (and its /verifyall guard) until restart.
		} finally {
			clearTimeout(drainTimer);
		}
		settleTerminal();
	})();

	return true;
}

/**
 * Enqueues a bulk guild verification on the worker's slow lane and awaits
 * its streamed progress back over bot-events, resetting the heartbeat
 * (inactivity) timer on each non-terminal progress event. After the
 * terminal event the inactivity timer no longer applies; queued
 * callbacks drain within `terminalDrainTimeoutMs` instead.
 */
export async function streamBulkVerificationRequest(
	data: {
		guildId: string;
		channelId?: string;
		triggeredBy?: "admin" | "cron" | "user";
		members?: GuildMemberVerificationInput[];
	},
	onProgress?: BulkVerificationProgressCallback,
	inactivityTimeoutMs = 60_000,
	/**
	 * Drain budget after the terminal event (see
	 * {@link handleBulkVerificationProgress}). Defaults to five inactivity
	 * windows: the worker is already done, so the remaining lag is local
	 * sequential Discord edits, which legitimately exceed one window.
	 */
	terminalDrainTimeoutMs?: number,
): Promise<BulkVerificationResult> {
	const requestId = randomUUID();

	return new Promise<BulkVerificationResult>((resolve, reject) => {
		const pending: PendingBulkRequest = {
			resolve,
			reject,
			onProgress,
			inactivityTimeoutMs,
			drainTimeoutMs: Math.max(
				1,
				terminalDrainTimeoutMs ?? inactivityTimeoutMs * 5,
			),
			// Replaced by armInactivityTimer below, before the pending
			// request is reachable from any progress event.
			timer: setTimeout(() => {}, inactivityTimeoutMs),
			progressChain: Promise.resolve(),
			settled: false,
			terminalSeen: false,
		};
		pendingBulkRequests.set(requestId, pending);
		armInactivityTimer(requestId, pending);

		enqueueOneOffJob(
			"slow",
			"bulk_verification_request",
			{ requestId, ...data },
			{ dedupeId: requestId, correlationId: requestId },
		).catch((err) => {
			pending.settled = true;
			clearTimeout(pending.timer);
			pendingBulkRequests.delete(requestId);
			reject(
				err instanceof Error
					? err
					: new Error("Could not enqueue bulk verification request."),
			);
		});
	});
}

/**
 * Sends a bulk guild verification request without progress streaming.
 */
export async function sendBulkVerificationRequest(
	data: {
		guildId: string;
		channelId?: string;
		triggeredBy?: "admin" | "cron";
		members?: GuildMemberVerificationInput[];
	},
	timeoutMs = 60_000,
): Promise<BulkVerificationResult> {
	return streamBulkVerificationRequest(data, undefined, timeoutMs);
}

/**
 * Fetches live faction members from Torn via the worker
 * (`fetch_faction_members_request` RPC), which owns the key pool — the bot
 * never talks to Torn for this itself.
 */
export async function sendFetchFactionMembersRequest(
	factionId: number,
	timeoutMs = 15_000,
): Promise<FactionMember[]> {
	const data = await requestFromWorker<{
		factionId: number;
		members: FactionMember[];
		error?: string;
	}>("fetch_faction_members_request", { factionId }, { timeoutMs, retries: 0 });

	if (!data) {
		throw new Error(
			`Faction members fetch timed out for faction ${factionId}. Worker did not respond in time.`,
		);
	}
	if (data.error && (!data.members || data.members.length === 0)) {
		throw new Error(data.error);
	}
	return data.members ?? [];
}

/**
 * Sends a worker RPC request to resolve a Discord user's live Torn identity
 * using tournament guild keys.
 */
export async function sendElimsUserResolutionRequest(
	discordId: string,
	guildId: string,
	timeoutMs = 15_000,
): Promise<ResolvedElimsUser | null> {
	const data = await requestFromWorker<{
		user: ResolvedElimsUser | null;
		error?: string;
	}>(
		"elims_resolve_user",
		{
			discordId,
			guildId,
		},
		{ timeoutMs, retries: 0 },
	);

	if (data?.error) {
		logger.warn(`Error returned for elims resolve user request: ${data.error}`);
	}

	if (data?.user && !isResolvedElimsUser(data.user)) {
		logger.warn("Worker returned an invalid elims user resolution result");
		return null;
	}
	return data?.user ?? null;
}

/**
 * Sends a worker RPC request to verify a candidate Torn API key.
 */
export async function sendElimsKeyVerificationRequest(
	apiKey: string,
	timeoutMs = 15_000,
): Promise<{ tornId: number; tornName: string }> {
	const data = await requestFromWorker<{
		tornId?: number;
		tornName?: string;
		error?: string;
	}>(
		"elims_verify_key",
		{
			apiKey,
		},
		{ timeoutMs, retries: 0 },
	);

	if (
		!data ||
		!isFiniteNumber(data.tornId) ||
		!isNonEmptyString(data.tornName)
	) {
		throw new Error(
			data?.error ??
				"Elims key verification timed out. Worker did not respond in time.",
		);
	}

	return {
		tornId: data.tornId,
		tornName: data.tornName,
	};
}
