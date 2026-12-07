/**
 * Minimal connection option shape shared by BullMQ and ioredis.
 *
 * Deliberately structural rather than ioredis's `RedisOptions`: ioredis v6
 * widened `retryStrategy` to allow `null`, which is not assignable to BullMQ's
 * own `ConnectionOptions` type. Stating only the fields we actually set keeps a
 * single object usable by both without a cast.
 */
export interface QueueConnectionOptions {
	path: string;
	password?: string;
	maxRetriesPerRequest: null;
}

const DEFAULT_SOCKET_PATH = "/var/run/redis/redis.sock";

/**
 * Build a fresh options object for one BullMQ component.
 *
 * Deliberately a function that is never called at import time: importing this
 * package (including from in-process consumers such as tests) must not open a
 * socket or demand a password. It also omits `password` entirely when unset, so
 * local/in-process use does not send an AUTH command with an undefined value.
 *
 * Plain options are intentional — BullMQ duplicates them for each component's
 * internal connections. A pre-built ioredis client (and therefore a
 * `clientFactory`) is not needed under Bun ESM.
 */
export function getRedisConnectionOptions(): QueueConnectionOptions {
	const password = process.env.REDIS_PASSWORD;
	return {
		path: process.env.REDIS_SOCKET_PATH ?? DEFAULT_SOCKET_PATH,
		...(password ? { password } : {}),
		// BullMQ's blocking commands require retries to be disabled on the client.
		maxRetriesPerRequest: null,
	};
}
