import { describe, expect, test } from "bun:test";

import type { capitalInvestors } from "@sentinel/database";
import { isCapitalPersonalAlertPayload } from "@sentinel/schemas";

import {
	buildDepositAlert,
	buildInvestorAddedAlert,
	buildWithdrawalAlert,
} from "../src/lib/capital-investor-notifications";

type Investor = typeof capitalInvestors.$inferSelect;

const investor: Investor = {
	id: "investor-1",
	book: "live",
	kind: "user",
	frequency: "weekly",
	payoutMode: "cash",
	tornId: 1234,
	factionId: null,
	displayName: "Mysteria",
	status: "active",
	createdBy: null,
	createdAt: new Date(),
	updatedAt: new Date(),
};

const recipient = { discordId: "418553337382699009", name: "Mysteria" };

describe("capital investor notifications", () => {
	test("new-investor DM says who added them and passes schema validation", () => {
		const payload = buildInvestorAddedAlert(investor, recipient);
		expect(payload.kind).toBe("investor_added");
		expect(payload.title).toBe("You've been added as an investor");
		expect(payload.body).toContain(
			"You've been added as an investor in Mysteria",
		);
		expect(payload.recipientDiscordId).toBe(recipient.discordId);
		expect(payload.recipientName).toBe("Mysteria");
		expect(payload.link).toContain("investorId=investor-1");
		expect(payload.fields?.some((field) => field.name === "Cadence")).toBe(
			true,
		);
		expect(isCapitalPersonalAlertPayload(payload)).toBe(true);
	});

	test("deposit DM states the credited amount and linked lot", () => {
		const payload = buildDepositAlert(investor, recipient, {
			investmentId: "abcdef12-3456",
			amount: "1000000000.000000000000",
			navPerUnit: "1.000000000000",
		});
		expect(payload.kind).toBe("deposit");
		expect(payload.body).toContain(
			"Your portfolio has been credited with $1,000,000,000.00",
		);
		expect(payload.fields?.find((field) => field.name === "Lot")?.value).toBe(
			"abcdef12",
		);
		expect(isCapitalPersonalAlertPayload(payload)).toBe(true);
	});

	test("withdrawal lifecycle has distinct, readable notices", () => {
		const amount = {
			netAmount: "900000000.000000000000",
			grossValue: "1000000000.000000000000",
			performanceFee: "100000000.000000000000",
			exitFee: "0",
			referenceCode: "WDR-TEST",
		};
		const requested = buildWithdrawalAlert(
			investor,
			recipient,
			"requested",
			amount,
		);
		expect(requested.kind).toBe("withdrawal_requested");
		expect(requested.body).toContain("$900,000,000.00 net");
		expect(requested.body).toContain("awaiting approval");

		const paid = buildWithdrawalAlert(investor, recipient, "paid", amount);
		expect(paid.kind).toBe("withdrawal_paid");
		expect(paid.body).toContain("has been paid");
		expect(paid.fields?.some((field) => field.name === "Reference")).toBe(true);
		expect(isCapitalPersonalAlertPayload(paid)).toBe(true);

		const rejected = buildWithdrawalAlert(
			investor,
			recipient,
			"rejected",
			amount,
		);
		expect(rejected.kind).toBe("withdrawal_rejected");
		expect(rejected.title).toBe("Withdrawal rejected");
	});
});
