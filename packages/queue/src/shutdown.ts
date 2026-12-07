import { Logger } from "@sentinel/logger";

import { closeAllQueuedExecutors } from "./executors";
import { closeAllLazyQueues } from "./factories";

const logger = new Logger("QueueShutdown");

/**
 * Close every lazily opened producer queue / event stream in this process:
 * the event and RPC lazy queues, the shared lane producer queues, and the
 * cached per-lane queued executors.
 *
 * Every service calls this on shutdown (inside its existing capped
 * close race): consumer `Worker` instances are closed separately by their
 * owners, but until now producer connections opened by health checks,
 * RPC producers, event producers, and the scheduler's queued executors
 * were simply abandoned to process exit. Safe when nothing was opened;
 * subsequent use reopens lazily.
 */
export async function closeAllQueues(): Promise<void> {
	await Promise.allSettled([closeAllLazyQueues(), closeAllQueuedExecutors()]);
}

/**
 * Race a shutdown close against a cap, clearing the cap timer whichever
 * side wins. Every service previously inline-raced
 * `new Promise((r) => setTimeout(r, 5_000))` and left that timer pending
 * after a fast close — harmless only because `process.exit` followed
 * immediately, and a leak in any test/dev reuse of the path. Resolves to
 * `undefined` on timeout (the close promise is left to settle unseen;
 * shutdown paths use `Promise.allSettled` closes that do not reject).
 */
export async function raceWithTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let timedOut = false;
	try {
		return await Promise.race([
			promise,
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => {
					timedOut = true;
					resolve(undefined);
				}, timeoutMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
		if (timedOut) {
			// The abandoned close keeps running in the background and may
			// still be writing when a later step (e.g. closeDatabase)
			// starts — that must be visible in logs, not silent.
			logger.warn(
				`Shutdown step timed out after ${timeoutMs}ms; continuing with the next step while it settles in the background.`,
			);
		}
	}
}
