import { resolve, sep } from "node:path";

/**
 * Local-only socket locations the BullMQ scheduler prototype may point at.
 *
 * The prototype obliterates its `sentinel-proto-*` queues in a `finally`
 * block, so pointing it at the production Redis socket
 * (`/var/run/redis/redis.sock`) would destroy real queues there. Merely
 * requiring `REDIS_SOCKET_PATH` to be *set* is not a guard — the
 * production socket is set in production environments — so the path is
 * allowlisted to disposable local locations instead: the system temp
 * directories (including macOS `$TMPDIR` under `/var/folders/...`), an
 * explicit `$TMPDIR` override, and paths relative to the working
 * directory (a developer-run local Redis socket).
 */
export const LOCAL_REDIS_SOCKET_PREFIXES = [
	"/tmp/",
	"/private/tmp/",
	"/var/folders/",
] as const;

function isUnderPrefix(path: string, prefix: string): boolean {
	const dir = prefix.endsWith(sep) ? prefix : `${prefix}${sep}`;
	return path.startsWith(dir);
}

/**
 * Whether `socketPath` resolves to a local disposable Redis socket the
 * prototype may safely obliterate queues on. `../` tricks are resolved
 * away before the check, so `/tmp/../var/run/redis/redis.sock` is still
 * refused.
 */
export function isAllowedLocalRedisSocketPath(
	socketPath: string | undefined,
	options: { tmpDir?: string; cwd?: string } = {},
): boolean {
	if (
		!socketPath ||
		socketPath.trim() !== socketPath ||
		socketPath.length === 0
	) {
		return false;
	}

	const cwd = options.cwd ?? process.cwd();
	const resolved = resolve(cwd, socketPath);

	if (
		LOCAL_REDIS_SOCKET_PREFIXES.some((prefix) =>
			isUnderPrefix(resolved, prefix),
		)
	) {
		return true;
	}

	const tmpDir = (options.tmpDir ?? process.env.TMPDIR)?.trim();
	if (tmpDir && isUnderPrefix(resolved, resolve(cwd, tmpDir))) {
		return true;
	}

	// Relative paths (and absolute paths inside the checkout) resolve under
	// the working directory: a socket a developer started locally. A
	// relative path that escapes the working directory (`../`) does not,
	// and a root working directory never qualifies (everything is under `/`).
	const resolvedCwd = resolve(cwd);
	return resolvedCwd !== sep && isUnderPrefix(resolved, resolvedCwd);
}
