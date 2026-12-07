import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { getLogContext, Logger, runWithLogContext } from "../src/logger";

const originalFormat = process.env.LOG_FORMAT;
const originalNodeEnv = process.env.NODE_ENV;

afterEach(() => {
	if (originalFormat === undefined) delete process.env.LOG_FORMAT;
	else process.env.LOG_FORMAT = originalFormat;
	if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = originalNodeEnv;
});

describe("Logger log context", () => {
	test("attaches job/correlationId to text lines inside runWithLogContext", () => {
		delete process.env.LOG_FORMAT;
		const lines: string[] = [];
		const logSpy = spyOn(console, "log").mockImplementation(
			(...args: unknown[]) => {
				lines.push(args.map(String).join(" "));
			},
		);
		try {
			const logger = new Logger("Worker", "Test");
			runWithLogContext(
				{ job: "stocks:engine", correlationId: "scheduled:stocks:engine-1-0" },
				() => logger.info("cycle complete"),
			);
			logger.info("outside scope");
		} finally {
			logSpy.mockRestore();
		}

		expect(lines[0]).toContain("[job=stocks:engine]");
		expect(lines[0]).toContain("[correlationId=scheduled:stocks:engine-1-0]");
		expect(lines[1]).not.toContain("[job=");
	});

	test("exposes the active context and nests by merging", () => {
		expect(getLogContext()).toBeUndefined();
		runWithLogContext({ job: "a" }, () => {
			expect(getLogContext()).toEqual({ job: "a" });
			runWithLogContext({ correlationId: "c-1" }, () => {
				expect(getLogContext()).toEqual({ job: "a", correlationId: "c-1" });
			});
			expect(getLogContext()).toEqual({ job: "a" });
		});
		expect(getLogContext()).toBeUndefined();
	});
});

describe("Logger JSON format", () => {
	test("emits single-line JSON with context fields when LOG_FORMAT=json", () => {
		process.env.LOG_FORMAT = "json";
		const warnLines: string[] = [];
		const errorLines: string[] = [];
		const warnSpy = spyOn(console, "warn").mockImplementation(
			(...args: unknown[]) => {
				warnLines.push(args.map(String).join(" "));
			},
		);
		const errorSpy = spyOn(console, "error").mockImplementation(
			(...args: unknown[]) => {
				errorLines.push(args.map(String).join(" "));
			},
		);
		try {
			const logger = new Logger("Scheduler", "Test");
			runWithLogContext({ job: "stocks:ml", correlationId: "corr-9" }, () => {
				logger.warn("slow cycle", { durationMs: 42 });
				logger.error("failed", new Error("boom"));
			});
		} finally {
			warnSpy.mockRestore();
			errorSpy.mockRestore();
		}

		const warnLine = JSON.parse(warnLines[0] ?? "{}") as Record<
			string,
			unknown
		>;
		expect(warnLine.level).toBe("warn");
		expect(warnLine.context).toBe("Scheduler");
		expect(warnLine.subContext).toBe("Test");
		expect(warnLine.message).toBe("slow cycle");
		expect(warnLine.job).toBe("stocks:ml");
		expect(warnLine.correlationId).toBe("corr-9");
		expect(warnLine.meta).toEqual([{ durationMs: 42 }]);

		const errorLine = JSON.parse(errorLines[0] ?? "{}") as {
			meta?: Array<{ name: string; message: string }>;
		};
		expect(errorLine.meta?.[0]?.message).toBe("boom");
	});

	test("text format is the default when LOG_FORMAT is unset", () => {
		delete process.env.LOG_FORMAT;
		const lines: string[] = [];
		const logSpy = spyOn(console, "log").mockImplementation(
			(...args: unknown[]) => {
				lines.push(args.map(String).join(" "));
			},
		);
		try {
			new Logger("Worker").info("plain");
		} finally {
			logSpy.mockRestore();
		}
		expect(lines[0]).toContain("[INFO]");
		expect(() => JSON.parse(lines[0] ?? "")).toThrow();
	});
});
