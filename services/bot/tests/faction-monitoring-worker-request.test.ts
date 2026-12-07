import { afterEach, describe, expect, spyOn, test } from "bun:test";

import * as queueModule from "@sentinel/queue";
import type { FactionMember } from "@sentinel/schemas";

import { sendFetchFactionMembersRequest } from "../src/lib/worker-requests";

const MEMBERS: FactionMember[] = [
	{
		id: 101,
		name: "HospitalMember",
		level: 50,
		days_in_faction: 100,
		position: "Member",
		is_revivable: true,
		is_on_wall: false,
		is_in_oc: false,
		has_early_discharge: false,
		revive_setting: "Everyone",
		status: {
			description: "In hospital for 20 mins",
			details: "Suffering from gunshot wounds",
			state: "Hospital",
			color: "red",
			until: 1800000000,
		},
		last_action: {
			status: "Offline",
			relative: "10 mins ago",
			timestamp: 1799990000,
		},
	},
];

describe("sendFetchFactionMembersRequest (worker-rpc)", () => {
	let rpcSpy: ReturnType<typeof spyOn> | undefined;

	afterEach(() => {
		rpcSpy?.mockRestore();
		rpcSpy = undefined;
	});

	test("dispatches a worker RPC request and resolves the members", async () => {
		const calls: Array<Record<string, unknown>> = [];
		rpcSpy = spyOn(queueModule, "requestFromWorker").mockImplementation(
			async (action, payload, options) => {
				calls.push({ action, payload, options });
				return { factionId: 12345, members: MEMBERS } as never;
			},
		);

		const result = await sendFetchFactionMembersRequest(12345, 2000);

		expect(calls).toEqual([
			{
				action: "fetch_faction_members_request",
				payload: { factionId: 12345 },
				options: { timeoutMs: 2000, retries: 0 },
			},
		]);
		expect(result).toHaveLength(1);
		expect(result[0]?.name).toBe("HospitalMember");
	});

	test("rejects with the worker's error when the fetch fails", async () => {
		rpcSpy = spyOn(queueModule, "requestFromWorker").mockImplementation(
			async () =>
				({ factionId: 99999, members: [], error: "Torn API down" }) as never,
		);

		await expect(sendFetchFactionMembersRequest(99999, 50)).rejects.toThrow(
			"Torn API down",
		);
	});

	test("rejects on timeout when the worker does not respond (RPC resolves null)", async () => {
		rpcSpy = spyOn(queueModule, "requestFromWorker").mockImplementation(
			async () => null as never,
		);

		await expect(sendFetchFactionMembersRequest(99999, 50)).rejects.toThrow(
			"Faction members fetch timed out",
		);
	});
});
