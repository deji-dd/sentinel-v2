import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { app } from "../src/app";
import { WAR_WS_UNAUTHENTICATED_CLOSE_CODE } from "../src/routes/ws-subversive-war";

/**
 * Audit H4: the subversive-war WebSocket used to accept `token` as optional,
 * subscribe anonymous sockets and send them a faction-2013 fallback snapshot
 * (targets, hospital queue, dibs, opponent ids). These tests connect a real
 * WebSocket client to the running Elysia app and assert that missing/invalid
 * tokens are closed before any snapshot is sent.
 *
 * This file owns its ephemeral listener (port 0) and stops it afterwards; no
 * external service is contacted.
 */

interface WsOutcome {
	messages: string[];
	closeCode?: number;
	closeReason?: string;
	timedOut?: boolean;
}

let warServer: ReturnType<typeof app.listen>;
let warPort = 0;

beforeAll(() => {
	warServer = app.listen(0);
	warPort = warServer.server?.port ?? 0;
	expect(warPort).toBeGreaterThan(0);
});

afterAll(async () => {
	await warServer.stop(true);
});

function connectWar(query = ""): Promise<WsOutcome> {
	return new Promise((resolve) => {
		const socket = new WebSocket(
			`ws://127.0.0.1:${warPort}/api/ws/subversive-war${query}`,
		);
		const messages: string[] = [];
		let settled = false;
		const finish = (outcome: WsOutcome) => {
			if (settled) return;
			settled = true;
			resolve(outcome);
		};
		const timer = setTimeout(() => {
			try {
				socket.close();
			} catch {
				// ignore
			}
			finish({ messages, timedOut: true });
		}, 5000);

		socket.addEventListener("message", (event) => {
			messages.push(typeof event.data === "string" ? event.data : "[binary]");
		});
		socket.addEventListener("close", (event) => {
			clearTimeout(timer);
			finish({
				messages,
				closeCode: event.code,
				closeReason: event.reason,
			});
		});
		// A protocol-level error is followed by close; the close event carries
		// the authoritative code we assert on.
		socket.addEventListener("error", () => {});
	});
}

describe("subversive-war WebSocket authentication (audit H4)", () => {
	it("closes a socket with no token before sending any snapshot", async () => {
		const outcome = await connectWar();

		expect(outcome.timedOut).toBeUndefined();
		expect(outcome.closeCode).toBe(WAR_WS_UNAUTHENTICATED_CLOSE_CODE);
		expect(outcome.closeReason).toBe("Authentication required");
		// The old behaviour was a `war_snapshot` for faction 2013.
		expect(outcome.messages).toHaveLength(0);
	});

	it("closes a socket with a non-target-finder token before sending any snapshot", async () => {
		const outcome = await connectWar("?token=not-a-valid-token");

		expect(outcome.timedOut).toBeUndefined();
		expect(outcome.closeCode).toBe(WAR_WS_UNAUTHENTICATED_CLOSE_CODE);
		expect(outcome.messages).toHaveLength(0);
	});

	it("closes a socket with an unknown satf_ token before sending any snapshot", async () => {
		const outcome = await connectWar(
			"?token=satf_999999999_0123456789abcdef0123456789abcdef",
		);

		expect(outcome.timedOut).toBeUndefined();
		expect(outcome.closeCode).toBe(WAR_WS_UNAUTHENTICATED_CLOSE_CODE);
		expect(outcome.messages).toHaveLength(0);
	});

	it("does not leak a snapshot even when an anonymous client sends an auth message", async () => {
		const outcome = await new Promise<WsOutcome>((resolve) => {
			const socket = new WebSocket(
				`ws://127.0.0.1:${warPort}/api/ws/subversive-war`,
			);
			const messages: string[] = [];
			let settled = false;
			const finish = (value: WsOutcome) => {
				if (settled) return;
				settled = true;
				resolve(value);
			};
			const timer = setTimeout(() => {
				try {
					socket.close();
				} catch {
					// ignore
				}
				finish({ messages, timedOut: true });
			}, 5000);
			socket.addEventListener("open", () => {
				// Old clients could authenticate after connecting; the socket is
				// already closing/closed before this message can grant access.
				try {
					socket.send(
						JSON.stringify({
							type: "auth",
							token: "satf_999999999_0123456789abcdef0123456789abcdef",
						}),
					);
				} catch {
					// socket already closed
				}
			});
			socket.addEventListener("message", (event) => {
				messages.push(typeof event.data === "string" ? event.data : "[binary]");
			});
			socket.addEventListener("close", (event) => {
				clearTimeout(timer);
				finish({
					messages,
					closeCode: event.code,
					closeReason: event.reason,
				});
			});
			socket.addEventListener("error", () => {});
		});

		expect(outcome.timedOut).toBeUndefined();
		expect(outcome.closeCode).toBe(WAR_WS_UNAUTHENTICATED_CLOSE_CODE);
		expect(outcome.messages).toHaveLength(0);
	});
});
