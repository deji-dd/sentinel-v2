import { db, inArray, users, userSessions } from "@sentinel/database";

export interface TestSession {
	userId: number;
	sessionId: string;
	/** Ready-to-send `Cookie` header value: `session=<sessionId>`. */
	cookie: string;
}

/**
 * Create a real, DB-backed session for route tests without the (removed)
 * demo-login endpoint.
 *
 * Inserts a user with a unique username (and no Discord link, so the
 * `DISCORD_USER_ID` owner override can never accidentally apply) plus a
 * `user_sessions` row, and returns the `session` cookie login would set.
 * Callers should pass `cookie` in the `Cookie` header of `app.handle(...)`.
 */
export async function createTestSession(
	username: string,
	role = "user",
): Promise<TestSession> {
	const [user] = await db
		.insert(users)
		.values({ username, discordId: null, tornId: null, role })
		.returning({ id: users.id });

	if (!user) {
		throw new Error("Failed to create test user");
	}

	const sessionId = crypto.randomUUID();
	const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

	await db.insert(userSessions).values({
		id: sessionId,
		userId: user.id,
		expiresAt,
	});

	return {
		userId: user.id,
		sessionId,
		cookie: `session=${sessionId}`,
	};
}

/** Convenience wrapper returning only the `Cookie` header value. */
export async function createTestSessionCookie(
	username: string,
	role = "user",
): Promise<string> {
	return (await createTestSession(username, role)).cookie;
}

/** Remove users created by `createTestSession` (sessions cascade). */
export async function cleanupTestSessions(
	sessions: TestSession[],
): Promise<void> {
	const userIds = sessions.map((session) => session.userId);
	if (userIds.length === 0) return;
	await db.delete(users).where(inArray(users.id, userIds));
}
