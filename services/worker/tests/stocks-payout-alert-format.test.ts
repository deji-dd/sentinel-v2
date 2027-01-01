import { describe, expect, test } from "bun:test";

import { parseMoney } from "@sentinel/utils";

import { buildDeskPayoutAlert } from "../src/handlers/stocks/accounting.handler";

function field(alert: ReturnType<typeof buildDeskPayoutAlert>, name: string) {
	return alert.fields?.find((entry) => entry.name === name)?.value;
}

const DUE = new Date("2027-01-01T18:15:00.000Z");

describe("owner payout alert formatting", () => {
	test("shows one lot with separate grouped money fields and a readable due time", () => {
		const alert = buildDeskPayoutAlert({
			book: "live",
			investorId: "investor-1",
			investorName: "Mysteria",
			status: "due",
			mode: "cash",
			dueAt: DUE,
			gross: parseMoney("1234567.89"),
			fee: parseMoney("1234.56"),
			rounding: parseMoney("0.12"),
			net: parseMoney("1233333.21"),
			totalNet: parseMoney("1233333.21"),
			lotCount: 1,
		});

		expect(alert.title).toBe("Payout due");
		expect(alert.body).toContain("Mysteria");
		expect(alert.fields?.map((entry) => entry.name)).toEqual([
			"Gross",
			"Fee",
			"Rounding carried",
			"Net",
			"Due",
			"Total",
		]);
		expect(field(alert, "Gross")).toBe("$1,234,567.89");
		expect(field(alert, "Fee")).toBe("$1,234.56");
		expect(field(alert, "Rounding carried")).toBe("$0.12");
		expect(field(alert, "Net")).toBe("$1,233,333.21");
		expect(field(alert, "Due")).toBe(`<t:${DUE.getTime() / 1000}:f>`);
		expect(field(alert, "Total")).toBe("$1,233,333.21 net across 1 lot");
		expect(alert.fields?.some((entry) => entry.name === "Cadence")).toBe(false);
		expect(alert.fields?.some((entry) => entry.name === "Lot")).toBe(false);
		expect(alert.fields?.some((entry) => entry.name === "Contacts")).toBe(
			false,
		);
		expect(alert.link).toBe(
			"https://stocks.blasted-labs.tech/portfolio?investorId=investor-1",
		);
	});

	test("names a reinvested payout and combines the run total across lots", () => {
		const alert = buildDeskPayoutAlert({
			book: "live",
			investorId: "investor-2",
			investorName: "Mysteria",
			status: "reinvested",
			mode: "reinvest",
			dueAt: DUE,
			gross: parseMoney("500"),
			fee: parseMoney("0"),
			rounding: parseMoney("0"),
			net: parseMoney("500"),
			totalNet: parseMoney("1250"),
			lotCount: 2,
		});

		expect(alert.title).toBe("Payout reinvested");
		expect(field(alert, "Rounding carried")).toBe("$0.00");
		expect(field(alert, "Total")).toBe("$1,250.00 net across 2 lots");
	});
});
