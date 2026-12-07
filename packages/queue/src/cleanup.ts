import { Logger } from "@sentinel/logger";
import Redis from "ioredis";

import { getRedisConnectionOptions } from "./connection";
import { queueMetaKey, STANDARD_QUEUE_NAME } from "./constants";
import { createQueue } from "./factories";

/**
 * Fully remove a queue, including the `meta` key that `obliterate({ force: true })`
 * can leave behind. This is a maintenance helper, never a runtime code path.
 */
export async function obliterateQueue(
	name: string = STANDARD_QUEUE_NAME,
): Promise<void> {
	const queue = createQueue(name);
	try {
		await queue.obliterate({ force: true });
	} finally {
		await queue.close();
	}

	// `force` skips the paused-queue checks, which is also why the meta key can
	// survive. Delete it explicitly so the next Queue instance starts clean.
	const client = new Redis(getRedisConnectionOptions());
	// Same rule as the BullMQ components: a Redis `error` event with no
	// listener is an uncaught exception. Log once through the Logger.
	client.on("error", (error) => {
		new Logger("Queue").error(
			`[queue] cleanup Redis error for queue "${name}":`,
			error,
		);
	});
	try {
		await client.del(queueMetaKey(name));
	} finally {
		await client.quit();
	}
}
