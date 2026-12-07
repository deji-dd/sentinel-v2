import { afterEach, describe, expect, spyOn, test } from "bun:test";

import * as bountyModule from "../src/handlers/subversive/bounty-finder.handler";
import { mercTargetManager } from "../src/handlers/subversive/contract.handler";
import { handleWorkerEventJob } from "../src/worker-events";

describe("handleWorkerEventJob payload validation", () => {
	let spies: Array<ReturnType<typeof spyOn>> = [];

	afterEach(() => {
		for (const spy of spies) spy.mockRestore();
		spies = [];
	});

	test("personal_bounty_defeated requires a numeric targetId", async () => {
		const spy = spyOn(bountyModule, "recordTargetDefeated").mockImplementation(
			() => {},
		);
		spies.push(spy);

		const invalid = await handleWorkerEventJob({
			name: "personal_bounty_defeated",
			data: { payload: { outcome: "hospitalized" } },
		});
		expect(invalid.ok).toBe(false);
		expect(spy).not.toHaveBeenCalled();

		const valid = await handleWorkerEventJob({
			name: "personal_bounty_defeated",
			data: { payload: { targetId: 42, outcome: "hospitalized" } },
		});
		expect(valid).toEqual({ ok: true });
		expect(spy).toHaveBeenCalledWith(42, "hospitalized");
	});

	test("merc_target_message_recorded validates its fields", async () => {
		const spy = spyOn(mercTargetManager, "recordMessageId").mockImplementation(
			() => {},
		);
		spies.push(spy);

		const invalid = await handleWorkerEventJob({
			name: "merc_target_message_recorded",
			data: { payload: { contractId: "c1" } },
		});
		expect(invalid.ok).toBe(false);
		expect(spy).not.toHaveBeenCalled();

		const valid = await handleWorkerEventJob({
			name: "merc_target_message_recorded",
			data: {
				payload: {
					contractId: "c1",
					targetId: 7,
					messageId: "m1",
					channelName: "targets",
				},
			},
		});
		expect(valid).toEqual({ ok: true });
		expect(spy).toHaveBeenCalledWith("c1", 7, "m1", "targets");
	});
});
