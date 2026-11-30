import { resolveSubversiveFactionId } from "@sentinel/utils";
import { Elysia, t } from "elysia";

import { subversiveDibsManager } from "../lib/dibs-manager";
import {
	type CachedUserSession,
	subversiveTargetCache,
} from "../lib/subversive-target-cache";
import { subversiveWarEventManager } from "../lib/subversive-war-events";
import { resolveUserSession } from "./v2/subversive-target-finder";

interface WarSocketClient {
	send: (msg: unknown) => void;
	session?: CachedUserSession;
}

const activeWarSockets = new Set<WarSocketClient>();

// Set callback so any dibs changes immediately push to all connected userscripts
subversiveDibsManager.setBroadcastCallback((dibs) => {
	subversiveWarEventManager.notifyUpdate();
	if (activeWarSockets.size === 0) return;
	for (const client of activeWarSockets) {
		try {
			client.send({
				type: "dibs_update",
				dibs: client.session
					? dibs.filter(
							(d) =>
								(d.factionId ??
									resolveSubversiveFactionId(client.session?.factionId)) ===
								resolveSubversiveFactionId(client.session?.factionId),
						)
					: dibs,
				dibsRequests: client.session
					? subversiveDibsManager.getRequests(client.session.factionId)
					: subversiveDibsManager.getRequests(),
				timestamp: Date.now(),
			});
		} catch {
			activeWarSockets.delete(client);
		}
	}
});

export function broadcastWarUpdate(): void {
	if (activeWarSockets.size === 0) return;

	for (const client of activeWarSockets) {
		try {
			const factionId = resolveSubversiveFactionId(client.session?.factionId);
			const attackerBsScore = client.session?.bsScore ?? 0;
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
		const token = ws.data.query.token;
		let session: CachedUserSession | null = null;
		if (token) {
			session = await resolveUserSession(token);
		}

		const client: WarSocketClient = {
			send: (msg) => ws.send(msg),
			session: session ?? undefined,
		};
		activeWarSockets.add(client);
		(ws as unknown as { clientRef: WarSocketClient }).clientRef = client;

		// Send immediate initial snapshot scoped to the session's own faction
		const factionId = resolveSubversiveFactionId(session?.factionId);
		const attackerBsScore = session?.bsScore ?? 0;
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
				const session = await resolveUserSession(msg.token);
				if (client && session) {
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
