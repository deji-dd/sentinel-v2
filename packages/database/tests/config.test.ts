import { afterEach, describe, expect, test } from "bun:test";

import { createSqlClient } from "../index";

const savedDatabaseUrl = process.env.DATABASE_URL;
const savedPassword = process.env.POSTGRES_PASSWORD;

function restoreEnv(): void {
	if (savedDatabaseUrl === undefined) {
		delete process.env.DATABASE_URL;
	} else {
		process.env.DATABASE_URL = savedDatabaseUrl;
	}
	if (savedPassword === undefined) {
		delete process.env.POSTGRES_PASSWORD;
	} else {
		process.env.POSTGRES_PASSWORD = savedPassword;
	}
}

afterEach(restoreEnv);

describe("createSqlClient password handling", () => {
	test("fails fast when neither DATABASE_URL nor POSTGRES_PASSWORD is set", () => {
		delete process.env.DATABASE_URL;
		delete process.env.POSTGRES_PASSWORD;

		expect(() => createSqlClient()).toThrow(/POSTGRES_PASSWORD is required/);
	});

	test("DATABASE_URL bypasses the POSTGRES_PASSWORD requirement", async () => {
		process.env.DATABASE_URL =
			"postgres://sentinel_user@127.0.0.1:5432/sentinel_db";
		delete process.env.POSTGRES_PASSWORD;

		const client = createSqlClient();
		await client.end();
	});

	test("POSTGRES_PASSWORD alone is accepted", async () => {
		delete process.env.DATABASE_URL;
		process.env.POSTGRES_PASSWORD = "test-password";

		const client = createSqlClient();
		await client.end();
	});
});
