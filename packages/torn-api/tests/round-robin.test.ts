import { describe, expect, it } from "bun:test";

import { KeyedRoundRobinPicker, RoundRobinPicker } from "../src/round-robin";

describe("RoundRobinPicker", () => {
	it("rotates through items and wraps", () => {
		const picker = new RoundRobinPicker();
		const pool = ["a", "b", "c"];
		expect(picker.next(pool)).toBe("a");
		expect(picker.next(pool)).toBe("b");
		expect(picker.next(pool)).toBe("c");
		expect(picker.next(pool)).toBe("a");
	});

	it("returns null for an empty list without disturbing the rotation", () => {
		const picker = new RoundRobinPicker();
		expect(picker.next(["a", "b"])).toBe("a");
		expect(picker.next([])).toBeNull();
		expect(picker.next(["a", "b"])).toBe("b");
	});

	it("resumes modulo the current list length when the pool changes size", () => {
		const picker = new RoundRobinPicker();
		const pool = ["a", "b", "c", "d"];
		picker.next(pool);
		picker.next(pool);
		picker.next(pool);
		// Index sits at 3: a 2-item pool picks index 3 % 2, then the
		// rotation continues modulo the 4-item pool from there.
		expect(picker.next(["a", "b"])).toBe("b");
		expect(picker.next(pool)).toBe("a");
	});

	it("reset restarts the rotation", () => {
		const picker = new RoundRobinPicker();
		picker.next(["a", "b"]);
		picker.reset();
		expect(picker.next(["a", "b"])).toBe("a");
	});

	it("nextWhere skips non-matching items and resumes past the match", () => {
		const picker = new RoundRobinPicker();
		const pool = [1, 2, 3, 4];
		const even = (n: number) => n % 2 === 0;
		expect(picker.nextWhere(pool, even)).toBe(2);
		expect(picker.nextWhere(pool, even)).toBe(4);
		expect(picker.nextWhere(pool, even)).toBe(2);
	});

	it("nextWhere returns null and keeps the index when nothing matches", () => {
		const picker = new RoundRobinPicker();
		expect(picker.nextWhere([1, 3], (n) => n % 2 === 0)).toBeNull();
		expect(picker.next([1, 3])).toBe(1);
	});

	it("pickers are independent", () => {
		const a = new RoundRobinPicker();
		const b = new RoundRobinPicker();
		a.next(["x", "y"]);
		expect(b.next(["x", "y"])).toBe("x");
	});
});

describe("KeyedRoundRobinPicker", () => {
	it("rotates each key independently", () => {
		const picker = new KeyedRoundRobinPicker<string>();
		const pool = ["a", "b"];
		expect(picker.next("g1", pool)).toBe("a");
		expect(picker.next("g1", pool)).toBe("b");
		expect(picker.next("g2", pool)).toBe("a");
		expect(picker.next("g1", pool)).toBe("a");
	});

	it("delete restarts a key's rotation", () => {
		const picker = new KeyedRoundRobinPicker<string>();
		picker.next("g1", ["a", "b"]);
		picker.delete("g1");
		expect(picker.next("g1", ["a", "b"])).toBe("a");
	});
});
