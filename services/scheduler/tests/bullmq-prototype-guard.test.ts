import { describe, expect, test } from "bun:test";

import { isAllowedLocalRedisSocketPath } from "../src/scripts/prototype-redis-guard";

describe("isAllowedLocalRedisSocketPath", () => {
	test("allows local disposable socket paths", () => {
		expect(isAllowedLocalRedisSocketPath("/tmp/redis.sock")).toBe(true);
		expect(isAllowedLocalRedisSocketPath("/private/tmp/redis.sock")).toBe(true);
		expect(
			isAllowedLocalRedisSocketPath("/var/folders/ab/c/T/redis.sock"),
		).toBe(true);
		expect(
			isAllowedLocalRedisSocketPath("/home/dev/tmp/redis.sock", {
				tmpDir: "/home/dev/tmp",
			}),
		).toBe(true);
		expect(isAllowedLocalRedisSocketPath("redis.sock", { cwd: "/repo" })).toBe(
			true,
		);
	});

	test("refuses the production socket and other non-local paths", () => {
		// The production default and its Linux-synonym location: merely being
		// set must never be enough, as the prototype obliterates its queues.
		expect(isAllowedLocalRedisSocketPath("/var/run/redis/redis.sock")).toBe(
			false,
		);
		expect(isAllowedLocalRedisSocketPath("/run/redis/redis.sock")).toBe(false);
		expect(isAllowedLocalRedisSocketPath("/etc/redis.sock")).toBe(false);
		expect(isAllowedLocalRedisSocketPath("/tmpfoo/redis.sock")).toBe(false);
		expect(isAllowedLocalRedisSocketPath(undefined)).toBe(false);
		expect(isAllowedLocalRedisSocketPath("")).toBe(false);
	});

	test("resolves traversal tricks before checking the allowlist", () => {
		expect(
			isAllowedLocalRedisSocketPath("/tmp/../var/run/redis/redis.sock"),
		).toBe(false);
		expect(
			isAllowedLocalRedisSocketPath("../redis.sock", { cwd: "/repo" }),
		).toBe(false);
		expect(
			isAllowedLocalRedisSocketPath("/home/dev/tmp/../secret.sock", {
				tmpDir: "/home/dev/tmp",
				cwd: "/repo",
			}),
		).toBe(false);
	});
});
