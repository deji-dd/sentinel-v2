/**
 * Stateful round-robin picker: the one implementation behind every API
 * key pool's rotation (system, alliance, per-guild, subversive-user, and
 * the worker's batch pool distribution).
 *
 * Each picker owns its index and advances it modulo the *current* list
 * length on every successful pick — the semantics the hand-rolled
 * `index % pool.length` / `(index + 1) % pool.length` pairs at each call
 * site had, so a pool that grows or shrinks between picks still rotates
 * fairly instead of pinning to a stale offset. Create one picker per
 * independently-rotating pool (module-level for process-wide pools,
 * local for per-operation rotations); pickers never share state.
 */
export class RoundRobinPicker {
	private index = 0;

	/** Next item in rotation, or `null` for an empty list. */
	next<T>(items: readonly T[]): T | null {
		if (items.length === 0) return null;
		const item = items[this.index % items.length];
		if (item === undefined) return null;
		this.index = (this.index + 1) % items.length;
		return item;
	}

	/**
	 * Next item in rotation satisfying `predicate`, scanning forward from
	 * the current position (wrapping once) and leaving the index just
	 * past the returned item. `null` when no item satisfies it, with the
	 * index unchanged — the batch-pool form, where temporarily disabled
	 * keys are skipped while the rotation still advances past them.
	 */
	nextWhere<T>(items: readonly T[], predicate: (item: T) => boolean): T | null {
		if (items.length === 0) return null;
		for (let offset = 0; offset < items.length; offset++) {
			const position = (this.index + offset) % items.length;
			const item = items[position];
			if (item !== undefined && predicate(item)) {
				this.index = (position + 1) % items.length;
				return item;
			}
		}
		return null;
	}

	/** Restart the rotation from the first item. */
	reset(): void {
		this.index = 0;
	}
}

/**
 * One {@link RoundRobinPicker} per key (e.g. per guild), created lazily
 * on first use — the keyed form of the per-guild index maps the guild
 * and subversive key getters used to hand-roll.
 */
export class KeyedRoundRobinPicker<TKey> {
	private readonly pickers = new Map<TKey, RoundRobinPicker>();

	/** Next item in `key`'s rotation, or `null` for an empty list. */
	next<T>(key: TKey, items: readonly T[]): T | null {
		let picker = this.pickers.get(key);
		if (!picker) {
			picker = new RoundRobinPicker();
			this.pickers.set(key, picker);
		}
		return picker.next(items);
	}

	/** Forget `key`'s rotation; its next pick restarts from the first item. */
	delete(key: TKey): void {
		this.pickers.delete(key);
	}

	/** Forget every key's rotation. */
	clear(): void {
		this.pickers.clear();
	}
}
