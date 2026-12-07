/**
 * Cross-process-within-a-binary invalidation bus for memoised key pools.
 *
 * `@sentinel/torn-api`'s own pools (in `manager.ts`) are cleared by the
 * managed client's `onInvalidKey`, but consumers can memoise pools of
 * their own on top of the exported pool getters — the worker's
 * `poolCache` in `pool-key-request.ts` is the known case (15s TTL over
 * `getSubversiveUserKeys`). That cache lives in a different package and
 * cannot be reached from `manager.ts` without a circular import, so
 * owners *register* a listener here at module init and the managed
 * client (and {@link KeyHealthManager.disableKey}) publish on this bus
 * whenever a key is invalidated. Registration is import-time and
 * idempotent per listener reference.
 */
const listeners = new Set<() => void>();

/**
 * Registers `listener` to run whenever a persistent key invalidation
 * (a key disabled in the DB) is published. Temporary disables are not
 * published: pool readers filter those keys per read, so clearing
 * every consumer cache for them would only thrash reloads. Returns an
 * unsubscribe function.
 */
export function registerKeyInvalidationListener(
	listener: () => void,
): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/**
 * Publishes a key invalidation to every registered pool-cache owner.
 * Listener failures are swallowed per listener: a broken cache-clear
 * must never mask the invalidation itself or block the other owners.
 */
export function notifyKeyInvalidated(): void {
	for (const listener of listeners) {
		try {
			listener();
		} catch {
			// Cache-clearing is best-effort by contract (see above).
		}
	}
}
