import { apiRequest } from "../api/client";
import { state } from "../state";
import type { DibsRequest } from "../types";

let requestBtn: HTMLButtonElement | null = null;
let statusElem: HTMLElement | null = null;
let setStatusFn: ((msg: string, type: "ok" | "error") => void) | null = null;

export function initDibsRequestElements(
	root: ShadowRoot | Document,
	setStatus: (msg: string, type: "ok" | "error") => void,
): void {
	requestBtn = root.getElementById(
		"satf-btn-dibs-request",
	) as HTMLButtonElement | null;
	statusElem = root.getElementById(
		"satf-dibs-request-status",
	) as HTMLElement | null;
	setStatusFn = setStatus;

	requestBtn?.addEventListener("click", () => {
		void toggleDibsRequest();
	});
	renderDibsRequestState();
}

/** Replaces the local list with the server-authoritative FIFO queue. */
export function syncDibsRequestsFromServer(requests: DibsRequest[]): void {
	state.dibsRequests = [...requests].sort(
		(a, b) => a.requestedAt - b.requestedAt || a.tornId - b.tornId,
	);
	renderDibsRequestState();
}

export function myDibsRequest(): DibsRequest | undefined {
	const tornId = state.user?.tornId;
	if (!tornId) return undefined;
	return state.dibsRequests.find((request) => request.tornId === tornId);
}

export function renderDibsRequestState(): void {
	if (!requestBtn || !statusElem) return;

	const mine = myDibsRequest();
	const position = mine
		? state.dibsRequests.findIndex((r) => r.tornId === mine.tornId) + 1
		: 0;
	const queued = Boolean(mine);

	requestBtn.textContent = queued ? "Cancel Request" : "Request Dibs";
	requestBtn.classList.toggle("is-queued", queued);
	requestBtn.disabled = !state.token;

	if (!state.token) {
		statusElem.textContent = "Connect your key to request";
	} else if (queued && mine) {
		statusElem.textContent = `#${position} of ${state.dibsRequests.length} · FF ${mine.minFF.toFixed(1)}–${mine.maxFF.toFixed(1)}`;
	} else {
		statusElem.textContent =
			state.dibsRequests.length > 0
				? `${state.dibsRequests.length} member(s) in the list`
				: "Not in the dibs list";
	}
}

export async function toggleDibsRequest(): Promise<void> {
	if (!state.token || !requestBtn) {
		if (setStatusFn) setStatusFn("Connect your key first.", "error");
		return;
	}

	const mine = myDibsRequest();
	requestBtn.disabled = true;
	try {
		if (mine) {
			await apiRequest("/v2/subversive/dibs/request/cancel", {
				method: "POST",
				body: {},
			});
			state.dibsRequests = state.dibsRequests.filter(
				(request) => request.tornId !== mine.tornId,
			);
			if (setStatusFn) setStatusFn("Dibs request cancelled.", "ok");
		} else {
			const res = await apiRequest<{
				success?: boolean;
				request?: DibsRequest;
				position?: number;
			}>("/v2/subversive/dibs/request", {
				method: "POST",
				body: {
					minFF: state.dibsRequestMinFF,
					maxFF: state.dibsRequestMaxFF,
				},
			});
			if (res.request) {
				state.dibsRequests = [...state.dibsRequests, res.request];
			}
			if (setStatusFn) {
				setStatusFn(
					`Dibs request added${res.position ? ` · #${res.position} in list` : ""}.`,
					"ok",
				);
			}
		}
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		if (setStatusFn) setStatusFn(msg, "error");
	} finally {
		renderDibsRequestState();
	}
}

/** REST fallback for clients where the long-poll is not running. */
export async function fetchDibsRequests(): Promise<void> {
	if (!state.token) return;
	try {
		const res = await apiRequest<{ requests?: DibsRequest[] }>(
			"/v2/subversive/dibs/requests",
		);
		if (Array.isArray(res.requests)) {
			syncDibsRequestsFromServer(res.requests);
		}
	} catch {
		// The next long-poll carries the queue; no need to surface a transient miss.
	}
}
