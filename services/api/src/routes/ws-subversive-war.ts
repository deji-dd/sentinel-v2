import type { DibsRecord } from "@sentinel/schemas";
import { resolveSubversiveFactionId } from "@sentinel/utils";
import { Elysia, t } from "elysia";

import { subversiveDibsManager } from "../lib/dibs-manager";
import {
	type CachedUserSession,
	subversiveTargetCache,
} from "../lib/subversive-target-cache";
import { subversiveWarEventManager } from "../lib/subversive-war-events";
import { resolveUserSession } from "./v2/subversive-target-finder";

/**
 * Close code sent to sockets that connect without a valid target-finder
 * session token (audit H4). The socket is closed in `open` before it is
 * subscribed or sent any snapshot, so anonymous clients never receive war
 * state, targets, hospital queue, dibs, or opponent ids.
 */
export const WAR_WS_UNAUTHENTICATED_CLOSE_CODE = 4401;
export const WAR_WS_UNAUTHENTICATED_REASON = "Authentication required";

interface WarSocketClient {
	send: (msg: unknown) => void;
	/** Always present: only authenticated sessions are subscribed. */
	session: CachedUserSession;
}

const activeWarSockets = new Set<WarSocketClient>();

/** Active sockets are always authenticated; scope every payload by session. */
function sendDibsUpdate(client: WarSocketClient, dibs: DibsRecord[]): void {
	const factionId = resolveSubversiveFactionId(client.session.factionId);
	client.send({
		type: "dibs_update",
		dibs: dibs.filter(
			(d) =>
				(d.factionId ??
					resolveSubversiveFactionId(client.session.factionId)) === factionId,
		),
		dibsRequests: subversiveDibsManager.getRequests(client.session.factionId),
		timestamp: Date.now(),
	});
}

// Set callback so any dibs changes immediately push to all connected userscripts
subversiveDibsManager.setBroadcastCallback((dibs) => {
	subversiveWarEventManager.notifyUpdate();
	if (activeWarSockets.size === 0) return;
	for (const client of activeWarSockets) {
		try {
			sendDibsUpdate(client, dibs);
		} catch {
			activeWarSockets.delete(client);
		}
	}
});

export function broadcastWarUpdate(): void {
	if (activeWarSockets.size === 0) return;

	for (const client of activeWarSockets) {
		try {
			const factionId = resolveSubversiveFactionId(client.session.factionId);
			const attackerBsScore = client.session.bsScore ?? 0;
			const targets = subversiveTargetCache.getAvailableWarTargets({
				attackerBsScore,
				factionId,
			});
			const hospitalQueue = subversiveTargetCache.getHospitalQueue({
				limit: 25,
				attackerBsScore,
				factionId,
			});

			const opponentIds = subversiveTargetCache.getWarOpponentIds(factionId);

			client.send({
				type: "war_update",
				war: subversiveTargetCache.getWarState(factionId),
				targets,
				hospitalQueue,
				dibs: subversiveDibsManager.getActiveDibs(factionId),
				dibsRequests: subversiveDibsManager.getRequests(factionId),
				opponentIds,
				timestamp: Date.now(),
			});
		} catch {
			activeWarSockets.delete(client);
		}
	}
}

export const wsSubversiveWarRoutes = new Elysia().ws("/api/ws/subversive-war", {
	query: t.Object({
		token: t.Optional(t.String()),
	}),
	async open(ws) {
		// Audit H4: authenticate BEFORE subscribing. A missing or invalid
		// token closes the socket immediately; no fallback faction snapshot
		// (the old code fell back to faction 2013 for anonymous clients).
		const token = ws.data.query.token;
		const session = token ? await resolveUserSession(token) : null;
		if (!session || !session.isActive) {
			ws.close(
				WAR_WS_UNAUTHENTICATED_CLOSE_CODE,
				WAR_WS_UNAUTHENTICATED_REASON,
			);
			return;
		}

		const client: WarSocketClient = {
			send: (msg) => ws.send(msg),
			session,
		};
		activeWarSockets.add(client);
		(ws as unknown as { clientRef: WarSocketClient }).clientRef = client;

		// Send immediate initial snapshot scoped to the session's own faction
		const factionId = resolveSubversiveFactionId(session.factionId);
		const attackerBsScore = session.bsScore ?? 0;
		const targets = subversiveTargetCache.getAvailableWarTargets({
			attackerBsScore,
			factionId,
		});
		const hospitalQueue = subversiveTargetCache.getHospitalQueue({
			limit: 25,
			attackerBsScore,
			factionId,
		});
		const opponentIds = subversiveTargetCache.getWarOpponentIds(factionId);
		const dibs = subversiveDibsManager.getActiveDibs(factionId);
		const dibsRequests = subversiveDibsManager.getRequests(factionId);

		ws.send({
			type: "war_snapshot",
			war: subversiveTargetCache.getWarState(factionId),
			factionId,
			targets,
			hospitalQueue,
			dibs,
			dibsRequests,
			opponentIds,
			timestamp: Date.now(),
		});
	},
	close(ws) {
		const client = (ws as unknown as { clientRef?: WarSocketClient }).clientRef;
		if (client) {
			activeWarSockets.delete(client);
		}
	},
	async message(ws, message: unknown) {
		if (typeof message === "object" && message !== null) {
			const msg = message as {
				type?: string;
				token?: string;
				targetId?: number;
			};
			const client = (ws as unknown as { clientRef?: WarSocketClient })
				.clientRef;

			if (msg.type === "auth" && msg.token) {
				// Re-authentication for an already-authenticated socket; the
				// socket was authenticated (or closed) in `open`, so this can
				// never turn an anonymous connection into a subscriber.
				const session = await resolveUserSession(msg.token);
				if (client && session && session.isActive) {
					client.session = session;
					const factionId = resolveSubversiveFactionId(session.factionId);
					const targets = subversiveTargetCache.getAvailableWarTargets({
						attackerBsScore: session.bsScore,
						factionId,
					});
					ws.send({
						type: "auth_ok",
						user: {
							tornId: session.tornId,
							tornName: session.tornName,
							factionId,
							factionName: session.factionName ?? null,
							bsScore: session.bsScore,
						},
						war: subversiveTargetCache.getWarState(factionId),
						targets,
						dibs: subversiveDibsManager.getActiveDibs(factionId),
						dibsRequests: subversiveDibsManager.getRequests(factionId),
						opponentIds: subversiveTargetCache.getWarOpponentIds(factionId),
					});
				}
			} else if (
				msg.type === "claim_dibs" &&
				typeof msg.targetId === "number"
			) {
				if (!client?.session) {
					ws.send({
						type: "claim_dibs_error",
						targetId: msg.targetId,
						reason: "Authentication required to claim dibs.",
					});
					return;
				}

				const result = await subversiveDibsManager.claimDibs(
					msg.targetId,
					{
						tornId: client.session.tornId,
						tornName: client.session.tornName,
						platform: "script",
					},
					client.session.factionId,
				);

				if (result.success) {
					ws.send({
						type: "claim_dibs_success",
						targetId: msg.targetId,
						dibs: result.dibs,
					});
				} else {
					ws.send({
						type: "claim_dibs_error",
						targetId: msg.targetId,
						reason: result.reason ?? "Failed to claim dibs.",
					});
				}
			} else if (
				msg.type === "release_dibs" &&
				typeof msg.targetId === "number"
			) {
				if (!client?.session) {
					ws.send({
						type: "release_dibs_error",
						targetId: msg.targetId,
						reason: "Authentication required to release dibs.",
					});
					return;
				}

				const result = await subversiveDibsManager.releaseDibs(
					msg.targetId,
					{ tornId: client.session.tornId },
					client.session.factionId,
				);

				if (result.success) {
					ws.send({
						type: "release_dibs_success",
						targetId: msg.targetId,
					});
				} else {
					ws.send({
						type: "release_dibs_error",
						targetId: msg.targetId,
						reason: result.reason ?? "Failed to release dibs.",
					});
				}
			} else if (msg.type === "ping") {
				ws.send({ type: "pong", timestamp: Date.now() });
			}
		}
	},
});
