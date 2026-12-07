import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { tornApi } from "@sentinel/torn-api";

import { mercTargetManager } from "../src/handlers/subversive/contract.handler";
import * as verificationModule from "../src/lib/verification";
import { handleWorkerRpcJob } from "../src/worker-rpc";

describe("handleWorkerRpcJob verification/fetch cases", () => {
	let spies: Array<ReturnType<typeof spyOn>> = [];

	afterEach(() => {
		for (const spy of spies) spy.mockRestore();
		spies = [];
	});

	test("verification_request returns the verification outcome", async () => {
		const outcome = {
			guildId: "g1",
			channelId: "c1",
			discordId: "u1",
			rolesToAdd: ["r1"],
			rolesToRemove: null,
			newNickname: "[TAG] Name",
		};
		spies.push(
			spyOn(verificationModule, "runVerificationJob").mockImplementation(
				async () => outcome as never,
			),
		);

		const result = await handleWorkerRpcJob({
			name: "verification_request",
			data: {
				payload: {
					guildId: "g1",
					channelId: "c1",
					discordId: "u1",
					currentRoleIds: [],
					currentNickname: null,
				},
			},
		});

		expect(result).toEqual({ ok: true, data: outcome });
	});

	test("verification_request maps a thrown error to a failure response", async () => {
		spies.push(
			spyOn(verificationModule, "runVerificationJob").mockImplementation(
				async () => {
					throw new Error("torn api down");
				},
			),
		);

		const result = await handleWorkerRpcJob({
			name: "verification_request",
			data: {
				payload: {
					guildId: "g1",
					channelId: "c1",
					discordId: "u1",
					currentRoleIds: [],
					currentNickname: null,
				},
			},
		});

		expect(result.ok).toBe(true);
		expect(result.data).toEqual({
			guildId: "g1",
			channelId: "c1",
			discordId: "u1",
			error: { message: "torn api down" },
		});
	});

	test("fetch_faction_members_request returns the Torn members", async () => {
		const members = [{ id: 101, name: "HospitalMember" }];
		spies.push(
			spyOn(tornApi, "get").mockImplementation(
				async () => ({ members }) as never,
			),
		);

		const result = await handleWorkerRpcJob({
			name: "fetch_faction_members_request",
			data: { payload: { factionId: 12345 } },
		});

		expect(result.ok).toBe(true);
		expect(result.data as unknown).toEqual({ factionId: 12345, members });
		expect(tornApi.get).toHaveBeenCalledWith("/faction/{id}/members", {
			pathParams: { id: 12345 },
		});
	});

	test("fetch_faction_members_request maps a Torn failure to an error payload", async () => {
		spies.push(
			spyOn(tornApi, "get").mockImplementation(async () => {
				throw new Error("rate limited");
			}),
		);

		const result = await handleWorkerRpcJob({
			name: "fetch_faction_members_request",
			data: { payload: { factionId: 12345 } },
		});

		expect(result).toEqual({
			ok: true,
			data: { factionId: 12345, members: [], error: "rate limited" },
		});
	});

	test("verification_request rejects a malformed payload without running the job", async () => {
		const spy = spyOn(
			verificationModule,
			"runVerificationJob",
		).mockImplementation(async () => {
			throw new Error("should not be called");
		});
		spies.push(spy);

		const result = await handleWorkerRpcJob({
			name: "verification_request",
			data: { payload: { guildId: 42 } },
		});

		expect(result).toEqual({
			ok: false,
			error: "Invalid verification_request payload",
		});
		expect(spy).not.toHaveBeenCalled();
	});

	test("fetch_faction_members_request rejects a non-numeric factionId", async () => {
		const spy = spyOn(tornApi, "get").mockImplementation(async () => {
			throw new Error("should not be called");
		});
		spies.push(spy);

		const result = await handleWorkerRpcJob({
			name: "fetch_faction_members_request",
			data: { payload: { factionId: "12345" } },
		});

		expect(result.ok).toBe(true);
		expect((result.data as { error?: string }).error).toContain(
			"Invalid fetch_faction_members_request payload",
		);
		expect(spy).not.toHaveBeenCalled();
	});

	test("merc_claim_target dispatches a validated claimant without a cast", async () => {
		const claimant = {
			discordId: "u1",
			discordTag: "User#1",
			tornId: 42,
			tornName: "User",
		};
		const spy = spyOn(mercTargetManager, "claimTarget").mockImplementation(
			async () => ({ success: true }),
		);
		spies.push(spy);

		const result = await handleWorkerRpcJob({
			name: "merc_claim_target",
			data: { payload: { contractId: "c1", targetId: 7, claimant } },
		});

		expect(result.ok).toBe(true);
		expect(spy).toHaveBeenCalledWith("c1", 7, claimant);
	});

	test("merc_claim_target rejects a payload without a claimant", async () => {
		const spy = spyOn(mercTargetManager, "claimTarget").mockImplementation(
			async () => ({ success: true }),
		);
		spies.push(spy);

		const result = await handleWorkerRpcJob({
			name: "merc_claim_target",
			data: { payload: { contractId: "c1", targetId: 7 } },
		});

		expect(result.ok).toBe(false);
		expect(spy).not.toHaveBeenCalled();
	});
});
