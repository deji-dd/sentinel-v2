import { describe, expect, it } from "bun:test";

import { normalizeImportedMap } from "./map-validation";

describe("normalizeImportedMap", () => {
	it("keeps a well-formed exported map intact", () => {
		const map = normalizeImportedMap({
			name: "War Plan",
			labels: [
				{
					id: "faction-1",
					text: "Alpha",
					color: "#3b82f6",
					enabled: true,
					territories: ["AAA"],
					respect: 100,
					sectors: 1,
					rackets: 0,
				},
			],
			assignments: { AAA: "faction-1" },
		});

		expect(map).not.toBeNull();
		expect(map?.name).toBe("War Plan");
		expect(map?.labels[0]?.territories).toEqual(["AAA"]);
		expect(map?.assignments).toEqual({ AAA: "faction-1" });
	});

	it("repairs missing label fields instead of returning a crash-prone map", () => {
		const map = normalizeImportedMap({
			name: "Broken Export",
			labels: [{ text: "Alpha" }, {}, { id: "faction-1" }, { id: "faction-1" }],
		});

		expect(map).not.toBeNull();
		const labels = map?.labels ?? [];
		for (const label of labels) {
			expect(Array.isArray(label.territories)).toBe(true);
			expect(typeof label.text).toBe("string");
			expect(typeof label.color).toBe("string");
			expect(typeof label.enabled).toBe("boolean");
		}
		expect(new Set(labels.map((l) => l.id)).size).toBe(labels.length);
	});

	it("rejects payloads that are not maps", () => {
		expect(normalizeImportedMap(null)).toBeNull();
		expect(normalizeImportedMap({ name: "x" })).toBeNull();
		expect(normalizeImportedMap({ name: "x", labels: [] })).toBeNull();
		expect(normalizeImportedMap({ name: 5, labels: [{}] })).toBeNull();
	});
});
