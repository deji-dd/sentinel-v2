import { defineConfig } from "drizzle-kit";

const password = process.env.POSTGRES_PASSWORD;
if (!process.env.DATABASE_URL && !password) {
	throw new Error(
		"POSTGRES_PASSWORD is required when DATABASE_URL is not set. " +
			"Set it in the environment (.env / compose env_file) — refusing to " +
			"default to a hardcoded database password.",
	);
}

export default defineConfig({
	dialect: "postgresql",
	schema: "./src/schema/index.ts",
	out: "./drizzle",
	dbCredentials: {
		url:
			process.env.DATABASE_URL ||
			`postgres://${process.env.POSTGRES_USER || "sentinel_user"}:${password}@${process.env.POSTGRES_HOST || "localhost"}:${process.env.POSTGRES_PORT || 5432}/${process.env.POSTGRES_DB || "sentinel_db"}`,
	},
});
