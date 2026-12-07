/**
 * Queue admin CLI — inspect and retry retained failed BullMQ jobs.
 *
 * Zero new dependencies: everything runs on the existing
 * `@sentinel/queue` BullMQ API (see `packages/queue/src/admin.ts`, the
 * shared core it shares with the API service's Bull Board mount).
 *
 * This is a local operator tool: it talks to Redis over the same socket
 * the services use (`REDIS_SOCKET_PATH`, default
 * `/var/run/redis/redis.sock`), so running it already requires the host
 * access that protecting Redis requires. It exposes nothing over HTTP;
 * the authenticated HTTP surface is the Bull Board mount in the API
 * service (`QUEUE_ADMIN_ENABLED=true`), which is where session-based
 * admin auth applies.
 *
 * Read-only by default. `retry` without `--apply` only reports what it
 * would do; the mutation happens solely with `--apply`:
 *
 *   # Failed jobs (and counts) for every queue — the default command:
 *   bun run queue-admin
 *   bun run queue-admin -- list --queue bot-events --limit 20
 *
 *   # Inspect one job:
 *   bun run queue-admin -- inspect --queue bot-events --job <job-id>
 *
 *   # Retry one retained failed job (dry run first, then for real):
 *   bun run queue-admin -- retry --queue bot-events --job <job-id>
 *   bun run queue-admin -- retry --queue bot-events --job <job-id> --apply
 *
 *   # Machine-readable output for any command:
 *   bun run queue-admin -- list --queue bot-events --json
 *
 * Exit codes: 0 ok (including a retry dry run), 1 job refused/not found
 * or Redis unreachable, 2 usage error (unknown queue/command, missing
 * `--job`).
 */

import {
	ADMIN_QUEUE_NAMES,
	type AdminQueueName,
	closeAllQueues,
	type FailedJobSummary,
	getAdminQueue,
	getAllSentinelQueues,
	getQueueHealthCounts,
	inspectQueueJob,
	isAdminQueueName,
	listFailedJobs,
	retryFailedJob,
	type SentinelQueue,
} from "../packages/queue";

const HELP = `Queue admin CLI — list/inspect/retry retained failed BullMQ jobs.

Usage:
  bun run queue-admin [-- <command>] [options]

Commands:
  list      List failed jobs per queue (default) [--queue <name>] [--limit N]
  inspect   Inspect one job by id                  --queue <name> --job <id>
  retry     Retry one failed job                   --queue <name> --job <id> [--apply]
  help      Show this help

Options:
  --queue <name>   One of: ${ADMIN_QUEUE_NAMES.join(", ")}
  --job <id>       BullMQ job id (the correlation id for event/RPC queues)
  --limit <n>      Max failed jobs listed per queue (default 100, max 500)
  --apply          Actually retry (retry is a dry run without this)
  --json           Emit JSON instead of text

Retry is read-only by default and only ever retries jobs in the failed
state. Redis is reached via REDIS_SOCKET_PATH like every other process;
run this on a host/container that can reach it (e.g. via docker exec).`;

function getArgValue(flag: string): string | null {
	const idx = process.argv.indexOf(flag);
	if (idx !== -1 && process.argv[idx + 1]) {
		return process.argv[idx + 1] ?? null;
	}
	const prefix = `${flag}=`;
	const match = process.argv.find((arg) => arg.startsWith(prefix));
	return match ? match.slice(prefix.length) : null;
}

const hasFlag = (flag: string): boolean =>
	process.argv.includes(flag) ||
	process.argv.some((a) => a.startsWith(`${flag}=`));

function parseCommand(): string {
	const first = process.argv[2];
	return first && !first.startsWith("--") ? first : "list";
}

function parseLimit(): number {
	const raw = getArgValue("--limit");
	if (raw === null) return 100;
	const parsed = Number(raw);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : 100;
}

function formatTime(ms: number | null): string {
	return ms === null ? "-" : new Date(ms).toISOString();
}

function formatFailedJob(job: FailedJobSummary): string {
	return [
		`  ${job.id}  ${job.name}`,
		`    failed: ${job.failedReason ?? "(no reason recorded)"}`,
		`    attempts: ${job.attemptsMade}  enqueued: ${formatTime(job.timestamp)}  finished: ${formatTime(job.finishedOn)}`,
	].join("\n");
}

class UsageError extends Error {}

function resolveQueueName(): AdminQueueName | null {
	const raw = getArgValue("--queue");
	if (raw === null) return null;
	if (!isAdminQueueName(raw)) {
		throw new UsageError(
			`Unknown queue "${raw}"; expected one of: ${ADMIN_QUEUE_NAMES.join(", ")}`,
		);
	}
	return raw;
}

function requireQueueName(): AdminQueueName {
	const raw = resolveQueueName();
	if (raw === null) {
		throw new UsageError(
			`--queue is required; one of: ${ADMIN_QUEUE_NAMES.join(", ")}`,
		);
	}
	return raw;
}

function resolveJobId(): string {
	const jobId = getArgValue("--job");
	if (!jobId) {
		throw new UsageError("--job <id> is required for inspect/retry");
	}
	return jobId;
}

async function runList(asJson: boolean): Promise<void> {
	const limit = parseLimit();
	const only = resolveQueueName();
	const queues: Record<string, SentinelQueue> = only
		? { [only]: getAdminQueue(only) }
		: getAllSentinelQueues();

	const counts = await getQueueHealthCounts(queues);
	const entries = await Promise.all(
		Object.entries(queues).map(async ([name, queue]) => ({
			name,
			counts: counts[name] ?? null,
			failedJobs: await listFailedJobs(queue, limit),
		})),
	);

	if (asJson) {
		console.log(JSON.stringify({ queues: entries }, null, 2));
		return;
	}

	for (const entry of entries) {
		const failed = entry.counts?.failed ?? "?";
		console.log(`${entry.name} (failed=${failed})`);
		if (entry.failedJobs.length === 0) {
			console.log("  (no retained failed jobs)");
		} else {
			for (const job of entry.failedJobs) {
				console.log(formatFailedJob(job));
			}
		}
	}
}

async function runInspect(asJson: boolean): Promise<void> {
	const queueName = requireQueueName();
	const jobId = resolveJobId();
	const inspection = await inspectQueueJob(getAdminQueue(queueName), jobId);
	if (!inspection) {
		console.error(`No job "${jobId}" on queue "${queueName}".`);
		process.exitCode = 1;
		return;
	}
	if (asJson) {
		console.log(JSON.stringify(inspection, null, 2));
		return;
	}
	console.log(`Job ${inspection.id} on ${queueName}`);
	console.log(`  name:     ${inspection.name}`);
	console.log(`  state:    ${inspection.state ?? "unknown"}`);
	console.log(`  failed:   ${inspection.failedReason ?? "-"}`);
	console.log(
		`  attempts: ${inspection.attemptsMade}  enqueued: ${formatTime(inspection.timestamp)}  finished: ${formatTime(inspection.finishedOn)}`,
	);
	if (inspection.stacktrace.length > 0) {
		console.log("  stacktrace:");
		for (const line of inspection.stacktrace) console.log(`    ${line}`);
	}
	console.log(`  data: ${JSON.stringify(inspection.data, null, 2)}`);
}

async function runRetry(asJson: boolean): Promise<void> {
	const queueName = requireQueueName();
	const jobId = resolveJobId();
	const queue = getAdminQueue(queueName);
	const apply = hasFlag("--apply");

	if (!apply) {
		const inspection = await inspectQueueJob(queue, jobId);
		if (!inspection) {
			if (asJson)
				console.log(
					JSON.stringify({ retried: false, reason: "not-found", jobId }),
				);
			else console.error(`No job "${jobId}" on queue "${queueName}".`);
			process.exitCode = 1;
			return;
		}
		if (asJson) {
			console.log(
				JSON.stringify(
					{ retried: false, dryRun: true, jobId, state: inspection.state },
					null,
					2,
				),
			);
		} else if (inspection.state === "failed") {
			console.log(
				`Dry run: job "${jobId}" on "${queueName}" is failed (${inspection.failedReason ?? "no reason"}) and would be retried. Re-run with --apply to retry it.`,
			);
		} else {
			console.log(
				`Dry run: job "${jobId}" on "${queueName}" is ${inspection.state ?? "unknown"}, not failed; retry would refuse.`,
			);
		}
		return;
	}

	const result = await retryFailedJob(queue, jobId);
	if (asJson) {
		console.log(
			JSON.stringify(
				{ retried: result.status === "retried", ...result },
				null,
				2,
			),
		);
	} else if (result.status === "retried") {
		console.log(`Retried job "${result.jobId}" on "${queueName}".`);
	} else if (result.status === "not-found") {
		console.error(`No job "${result.jobId}" on queue "${queueName}".`);
	} else {
		console.error(
			`Refusing to retry job "${result.jobId}" on "${queueName}": state is ${result.state ?? "unknown"}, only failed jobs can be retried.`,
		);
	}
	if (result.status !== "retried") process.exitCode = 1;
}

async function main(): Promise<void> {
	const command = parseCommand();
	const asJson = hasFlag("--json");

	switch (command) {
		case "help":
		case "--help":
		case "-h":
			console.log(HELP);
			return;
		case "list":
			await runList(asJson);
			return;
		case "inspect":
			await runInspect(asJson);
			return;
		case "retry":
			await runRetry(asJson);
			return;
		default:
			throw new UsageError(`Unknown command "${command}".\n\n${HELP}`);
	}
}

try {
	await main();
} catch (error) {
	if (error instanceof UsageError) {
		console.error(error.message);
		process.exitCode = 2;
	} else {
		console.error(
			`queue-admin failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exitCode = 1;
	}
} finally {
	await closeAllQueues();
}
