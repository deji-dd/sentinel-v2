import {
	AlertTriangle,
	CheckCircle2,
	Clock,
	Copy,
	ExternalLink,
	Loader2,
	Search,
	UserX,
	X,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Slider } from "@/components/ui/slider";

import {
	type MercRuleDraft,
	MercRuleSetEditor,
} from "../components/merc-rule-set-editor";
import { useToast } from "../contexts/ToastContext";
import { api } from "../lib/api";
import { useRouter } from "../router";

export interface FactionMember {
	id: number;
	name: string;
	level: number;
}

export type MercStrickenMode = "none" | "preferred" | "only";

const STRICKEN_MODE_OPTIONS: Array<{
	value: MercStrickenMode;
	label: string;
}> = [
	{ value: "none", label: "Not needed" },
	{ value: "preferred", label: "Needed, normal allowed" },
	{ value: "only", label: "Stricken only" },
];

interface ContractSession {
	valid: boolean;
	token: string;
	guildId: string;
	channelId?: string | null;
	discordUserId: string;
	discordUsername?: string | null;
	factionId: number;
	factionName?: string | null;
	standardHitPrice?: number;
	strickenHitPrice?: number;
	expiresAt: string;
}

interface ValidatedFactionData {
	id: number;
	name: string;
	tag: string | null;
	warStatus: "no_war" | "upcoming" | "active";
	war: {
		id: number;
		start: number;
		end: number | null;
		target: number;
		opponent: {
			id: number;
			name: string;
		} | null;
	} | null;
	members?: FactionMember[];
}

const toTctDateTimeInput = (date: Date): string => {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
};

const parseTctInputToIso = (tctString: string): string => {
	if (tctString.endsWith("Z") || /[+-]\d{2}:\d{2}$/.test(tctString)) {
		return new Date(tctString).toISOString();
	}
	const parts = tctString.split(":");
	if (parts.length === 2) {
		return new Date(`${tctString}:00Z`).toISOString();
	}
	return new Date(`${tctString}Z`).toISOString();
};

export function formatTctDateTime(date: Date | string): string {
	const d = typeof date === "string" ? new Date(date) : date;
	if (Number.isNaN(d.getTime())) return String(date);
	const pad = (n: number) => n.toString().padStart(2, "0");
	const hours = pad(d.getUTCHours());
	const minutes = pad(d.getUTCMinutes());
	const seconds = pad(d.getUTCSeconds());
	const day = pad(d.getUTCDate());
	const month = pad(d.getUTCMonth() + 1);
	const year = d.getUTCFullYear();
	return `${year}-${month}-${day} ${hours}:${minutes}:${seconds} TCT`;
}

export function ClientContractCreatePage() {
	const { queryParams, navigate } = useRouter();
	const { toast } = useToast();
	const token = queryParams.token?.trim() || "";

	const [sessionLoading, setSessionLoading] = useState(true);
	const [sessionError, setSessionError] = useState<string | null>(null);
	const [session, setSession] = useState<ContractSession | null>(null);

	const [_validatingFaction, setValidatingFaction] = useState(false);
	const [factionData, setFactionData] = useState<ValidatedFactionData | null>(
		null,
	);
	const [isSubmitting, setIsSubmitting] = useState(false);
	const [submittedContract, setSubmittedContract] = useState<{
		id: string;
		receiptUrl: string;
	} | null>(null);

	// Timing States
	const [startImmediately, setStartImmediately] = useState(true);
	const [customStartTime, setCustomStartTime] = useState(() =>
		toTctDateTimeInput(new Date()),
	);
	const [startMinutesBeforeWar, setStartMinutesBeforeWar] = useState(30);
	const [endOnWarEnd, setEndOnWarEnd] = useState(true);
	const [endOnWarStart, setEndOnWarStart] = useState(false);
	const [customEndTime, setCustomEndTime] = useState(() => {
		const tomorrow = new Date();
		tomorrow.setHours(tomorrow.getHours() + 24);
		return toTctDateTimeInput(tomorrow);
	});

	// Hit Filter Terms
	const [onlineStatus, setOnlineStatus] = useState(true);
	const [idleStatus, setIdleStatus] = useState(true);
	const [offlineStatus, setOfflineStatus] = useState(false);
	const [idleDuration, setIdleDuration] = useState<number>(15);
	// Minimum minutes offline is opt-in. Off by default, which submits null and
	// means any offline target qualifies.
	const [offlineMinEnabled, setOfflineMinEnabled] = useState(false);
	const [offlineMinDuration, setOfflineMinDuration] = useState<number>(15);
	const [strickenMode, setStrickenMode] = useState<MercStrickenMode>("none");
	/**
	 * `hospitalize` (default) pays for the mercenary landing the finishing hit;
	 * `assist` pays when the mercenary chips the target down and your own member
	 * lands the finishing blow.
	 */
	const [mode, setMode] = useState<"hospitalize" | "assist" | "mug">(
		"hospitalize",
	);
	const [levelRange, setLevelRange] = useState<[number, number]>([1, 100]);

	/**
	 * Offensive mercing is opt-in and only valid for an active/upcoming war. It
	 * unlocks Mug mode and per-target rule sets; everything defaults to the
	 * original single-term behaviour when it is off.
	 */
	const [offensiveMercing, setOffensiveMercing] = useState(false);
	const [rules, setRules] = useState<MercRuleDraft[]>([]);
	const allowMug =
		offensiveMercing && (factionData?.warStatus ?? "no_war") !== "no_war";

	// Mug is gated behind offensive mercing on a war contract. Turning the flag
	// off must not leave an unpayable Mug term behind.
	useEffect(() => {
		if (allowMug) return;
		if (mode === "mug") setMode("hospitalize");
		if (rules.some((rule) => rule.mode === "mug")) {
			setRules((prev) =>
				prev.map((rule) =>
					rule.mode === "mug" ? { ...rule, mode: "hospitalize" } : rule,
				),
			);
		}
	}, [allowMug, mode, rules]);

	// Target Exclusions
	const [factionMembers, setFactionMembers] = useState<FactionMember[]>([]);
	const [excludedMembers, setExcludedMembers] = useState<number[]>([]);
	const [memberSearchQuery, setMemberSearchQuery] = useState("");

	// Step 1: Validate Session Token
	useEffect(() => {
		if (!token) {
			setSessionLoading(false);
			setSessionError(
				"No contract session token provided. Please click the link from Discord.",
			);
			return;
		}

		let active = true;
		const checkSession = async () => {
			setSessionLoading(true);
			try {
				const res = await api.v2.merc["contract-session"].get({
					query: { token },
				});

				if (!active) return;

				if (
					res.error ||
					!res.data ||
					!("valid" in res.data) ||
					!res.data.valid
				) {
					let errMsg = "Session link expired or invalid.";
					if (
						res.data &&
						typeof res.data === "object" &&
						"error" in res.data &&
						typeof res.data.error === "string"
					) {
						errMsg = res.data.error;
					} else if (
						res.error &&
						typeof res.error === "object" &&
						"value" in res.error &&
						res.error.value &&
						typeof res.error.value === "object" &&
						"error" in res.error.value &&
						typeof (res.error.value as Record<string, unknown>).error ===
							"string"
					) {
						errMsg = (res.error.value as Record<string, unknown>)
							.error as string;
					} else if (res.error && typeof res.error.value === "string") {
						errMsg = res.error.value;
					} else if (res.error?.value instanceof Error) {
						errMsg = res.error.value.message;
					} else if (
						res.error &&
						typeof res.error === "object" &&
						"status" in res.error &&
						typeof res.error.status === "number"
					) {
						errMsg = `Failed to validate session token (HTTP ${res.error.status}).`;
					}
					setSessionError(errMsg);
				} else {
					const data = res.data as ContractSession;
					setSession(data);
					// Automatically validate faction war status
					loadFactionWarStatus(data.factionId, token);
				}
			} catch (err) {
				if (active) {
					setSessionError(
						err instanceof Error
							? err.message
							: "Failed to validate session token.",
					);
				}
			} finally {
				if (active) setSessionLoading(false);
			}
		};

		checkSession();
		return () => {
			active = false;
		};
	}, [token]);

	const loadFactionWarStatus = async (
		factionId: number,
		sessionToken: string,
	) => {
		setValidatingFaction(true);
		try {
			const res = await api.v2.merc.factions.validate.get({
				query: {
					factionId: String(factionId),
					token: sessionToken,
				},
			});

			if (res.data && "valid" in res.data && res.data.valid) {
				const data = res.data as ValidatedFactionData;
				setFactionData(data);
				if (data.members && Array.isArray(data.members)) {
					setFactionMembers(data.members);
				}

				setEndOnWarStart(false);
				if (data.warStatus === "active") {
					setStartImmediately(true);
					setEndOnWarEnd(true);
				} else if (data.warStatus === "upcoming") {
					setStartImmediately(false);
					setStartMinutesBeforeWar(30);
					setEndOnWarEnd(true);
				} else {
					setStartImmediately(true);
					setEndOnWarEnd(false);
				}
			}
		} catch (err) {
			console.error("Failed to detect faction war:", err);
		} finally {
			setValidatingFaction(false);
		}
	};

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!session) return;

		const parsedHitPrice = session.standardHitPrice ?? 3000000;
		// Stricken is a finishing-hit effect and an assist is by definition not the
		// finishing hit, so assist mode never carries a stricken rate.
		const parsedStrickenPrice =
			mode !== "assist" && strickenMode !== "none"
				? (session.strickenHitPrice ?? 4000000)
				: null;

		let calculatedStartTime = new Date().toISOString();
		if (
			factionData?.warStatus === "upcoming" &&
			!startImmediately &&
			factionData.war?.start
		) {
			// Anchored to war start so targets never populate before the contract begins.
			// startMinutesBeforeWar is metadata for the pre-war terms-change banner.
			calculatedStartTime = new Date(
				factionData.war.start * 1000,
			).toISOString();
		} else if (!startImmediately) {
			calculatedStartTime = parseTctInputToIso(customStartTime);
		}

		let calculatedEndTime: string | null = null;
		if (endOnWarStart && factionData?.war?.start) {
			calculatedEndTime = new Date(factionData.war.start * 1000).toISOString();
		} else if (endOnWarEnd && factionData?.war?.end) {
			calculatedEndTime = new Date(factionData.war.end * 1000).toISOString();
		} else if (!endOnWarEnd && !endOnWarStart) {
			calculatedEndTime = parseTctInputToIso(customEndTime);
		}

		const payload = {
			token: session.token,
			factionId: session.factionId,
			factionName:
				factionData?.name ??
				session.factionName ??
				`Faction ${session.factionId}`,
			warStatusAtCreation: factionData?.warStatus ?? "no_war",
			warId: factionData?.war?.id ?? null,
			warStart: factionData?.war?.start ?? null,
			warEnd: factionData?.war?.end ?? null,
			warTarget: factionData?.war?.target ?? null,
			warOpponent: factionData?.war?.opponent ?? null,

			startTime: calculatedStartTime,
			startImmediately,
			startMinutesBeforeWar:
				factionData?.warStatus === "upcoming" && !startImmediately
					? startMinutesBeforeWar
					: null,
			endTime: calculatedEndTime,
			endOnWarEnd,
			endOnWarStart,

			terms: {
				statuses: {
					online: onlineStatus,
					idle: idleStatus,
					offline: offlineStatus,
				},
				idleDurationMinutes: idleStatus ? idleDuration : null,
				offlineDurationMinutes:
					offlineStatus && offlineMinEnabled ? offlineMinDuration : null,
				strickenMode: mode === "assist" ? "none" : strickenMode,
				levelRange,
			},

			mode,
			offensiveMercing,
			rules,
			hitPrice: parsedHitPrice,
			strickenHitPrice: parsedStrickenPrice,

			changeTermsOnWarStart: false,
			warStartTerms: null,
			warStartHitPrice: null,
			warStartStrickenHitPrice: null,
			excludedMembers,
		};

		setIsSubmitting(true);
		try {
			const res = await api.v2.merc.contracts.client.post(payload);

			if (
				res.error ||
				!res.data ||
				!("success" in res.data) ||
				!res.data.success
			) {
				const errMsg =
					res.data && "error" in res.data && typeof res.data.error === "string"
						? res.data.error
						: "Failed to submit contract.";
				toast(errMsg, "error");
				return;
			}

			toast("Mercenary contract created successfully!", "success");
			const receiptUrl =
				typeof window !== "undefined" && window.location?.origin
					? `${window.location.origin}/#/merc/receipt/${res.data.contractId}`
					: res.data.receiptUrl;
			setSubmittedContract({
				id: res.data.contractId,
				receiptUrl,
			});
		} catch (err) {
			toast(
				err instanceof Error ? err.message : "Failed to create contract.",
				"error",
			);
		} finally {
			setIsSubmitting(false);
		}
	};

	if (sessionLoading) {
		return (
			<div className="flex flex-col items-center justify-center min-h-dvh bg-background text-foreground px-4">
				<Loader2 className="size-8 animate-spin text-primary mb-4" />
				<div className="font-mono text-sm tracking-wider uppercase text-muted-foreground">
					Validating Contract Session...
				</div>
			</div>
		);
	}

	if (sessionError) {
		return (
			<div className="flex flex-col items-center justify-center min-h-dvh bg-background text-foreground px-4">
				<Card className="max-w-md w-full border-border/80 bg-card/90 shadow-2xl backdrop-blur-md rounded-2xl p-6 text-center space-y-4">
					<div className="size-12 rounded-full bg-destructive/10 text-destructive flex items-center justify-center mx-auto">
						<AlertTriangle className="size-6" />
					</div>
					<h2 className="text-xl font-bold tracking-tight">
						{sessionError.includes("active or upcoming contract")
							? "Contract Already In Progress"
							: "Session Link Invalid"}
					</h2>
					<p className="text-sm text-muted-foreground">{sessionError}</p>
					<div className="pt-2">
						<p className="text-xs text-muted-foreground font-mono">
							Please return to Discord and click the "Create Contract" button in
							the contract creation channel to generate a fresh link.
						</p>
					</div>
				</Card>
			</div>
		);
	}

	if (submittedContract) {
		return (
			<div className="flex flex-col items-center justify-center min-h-dvh bg-background text-foreground px-4 py-12">
				<Card className="max-w-xl w-full border-emerald-500/30 bg-card/90 shadow-2xl backdrop-blur-md rounded-2xl p-8 space-y-2">
					<div className="size-16 rounded-full bg-emerald-500/10 text-emerald-400 flex items-center justify-center mx-auto border border-emerald-500/20">
						<CheckCircle2 className="size-8" />
					</div>
					<div className="text-center space-y-2">
						<h1 className="text-2xl font-bold tracking-tight">
							Mercenary Contract Confirmed!
						</h1>
					</div>

					<div className="p-4 rounded-xl bg-muted/30 border border-border/80 space-y-3 font-mono text-xs">
						<div className="flex items-center justify-between text-muted-foreground">
							<span>CONTRACT ID</span>
							<span className="text-foreground font-bold">
								{submittedContract.id}
							</span>
						</div>
						<div className="flex items-center justify-between text-muted-foreground">
							<span>TARGET FACTION</span>
							<span className="text-foreground">
								{factionData?.name ?? session?.factionName}
							</span>
						</div>
						<div className="flex items-center justify-between text-muted-foreground">
							<span>RATE PER HIT</span>
							<span className="text-emerald-400 font-bold">
								${(session?.standardHitPrice ?? 3000000).toLocaleString()}
							</span>
						</div>
					</div>

					{/* Permanent Receipt Viewer Link */}
					<div className="space-y-3">
						<div className="text-xs font-semibold text-foreground uppercase tracking-wider block">
							Permanent Receipt Viewer
						</div>
						<p className="text-xs text-muted-foreground">
							Bookmark this link to monitor real-time hit counts and targets hit
							throughout the contract:
						</p>
						<div className="flex items-center gap-2">
							<Input
								readOnly
								value={submittedContract.receiptUrl}
								className="font-mono text-xs h-10 bg-background"
							/>
							<Button
								type="button"
								variant="outline"
								onClick={() => {
									navigator.clipboard.writeText(submittedContract.receiptUrl);
									toast("Receipt link copied to clipboard!", "success");
								}}
								className="h-10 px-3"
							>
								<Copy className="size-4" />
							</Button>
						</div>
					</div>

					<div className="flex flex-col sm:flex-row gap-3 pt-2">
						<Button
							type="button"
							className="flex-1 h-11 rounded-xl bg-primary text-primary-foreground font-semibold flex items-center justify-center gap-2"
							onClick={() => navigate(`/merc/receipt/${submittedContract.id}`)}
						>
							<ExternalLink className="size-4" />
							Open Live Receipt Viewer
						</Button>
					</div>
				</Card>
			</div>
		);
	}

	return (
		<div className="min-h-dvh bg-background text-foreground py-10 px-4 flex justify-center">
			<div className="max-w-3xl w-full space-y-8">
				{/* Top Branding Banner */}
				<div className="text-center space-y-2">
					<div className="inline-flex items-center gap-2 px-3 py-1 rounded-full border border-primary/20 bg-primary/10 text-primary text-xs font-mono uppercase tracking-wider">
						Subversive Alliance Mercenary Services
					</div>
					<h1 className="text-3xl font-extrabold tracking-tight">
						Mercenary Contract Request
					</h1>
				</div>

				<form onSubmit={handleSubmit} className="space-y-6">
					{/* 1. Client Faction Banner */}
					<Card className="border-border/80 shadow-xl bg-card/90 backdrop-blur-md rounded-2xl">
						<CardHeader className="border-b border-border/40 pb-4">
							<CardTitle className="text-base font-semibold flex items-center justify-between">
								<span>1. Client Faction Information</span>
							</CardTitle>
						</CardHeader>
						<CardContent className="pt-0 space-y-4">
							<div className="p-4 rounded-xl bg-muted/20 border border-border/80 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
								<div>
									<div className="text-xs text-muted-foreground font-mono uppercase">
										CLIENT FACTION
									</div>
									<div className="text-lg font-bold text-foreground">
										{factionData?.name ?? session?.factionName} [
										{session?.factionId}]
									</div>
								</div>
							</div>
						</CardContent>
					</Card>

					{/* 2. Contract Duration & Timing */}
					<Card className="border-border/80 shadow-xl bg-card/90 backdrop-blur-md rounded-2xl">
						<CardHeader className="border-b border-border/40 pb-4">
							<CardTitle className="text-base font-semibold flex items-center gap-2">
								2. Contract Duration & Timing (TCT / UTC)
							</CardTitle>
						</CardHeader>
						<CardContent className="pt-0 space-y-6">
							{factionData?.warStatus === "upcoming" ? (
								<div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/20 space-y-4">
									<div className="flex items-center justify-between flex-wrap gap-2">
										<div className="flex items-center gap-2 text-amber-400 font-semibold text-sm">
											<Clock className="size-4" />
											Upcoming War Detected
										</div>
										{factionData.war?.start && (
											<div className="text-xs text-muted-foreground font-mono">
												War Start:{" "}
												<span className="text-foreground font-bold">
													{formatTctDateTime(
														new Date(factionData.war.start * 1000),
													)}
												</span>
											</div>
										)}
									</div>
									<div className="space-y-3">
										<div className="flex justify-between items-center text-xs font-mono">
											<span className="text-muted-foreground">
												START RELATIVE TO WAR:
											</span>
											<span className="text-amber-400 font-bold">
												{startMinutesBeforeWar === 0
													? "Start exactly at war start"
													: `Start ${startMinutesBeforeWar} mins before war`}
											</span>
										</div>
										<Slider
											value={[startMinutesBeforeWar]}
											min={0}
											max={120}
											step={5}
											onValueChange={(val) =>
												setStartMinutesBeforeWar(val[0] ?? 30)
											}
										/>
									</div>
									<div className="flex items-center space-x-2 pt-1">
										<Checkbox
											id="start-imm"
											checked={startImmediately}
											onCheckedChange={(checked) =>
												setStartImmediately(Boolean(checked))
											}
										/>
										<label
											htmlFor="start-imm"
											className="text-xs text-foreground cursor-pointer"
										>
											Override & start contract immediately right now
										</label>
									</div>
								</div>
							) : (
								<div className="space-y-4">
									<div className="flex items-center space-x-2">
										<Checkbox
											id="start-now"
											checked={startImmediately}
											onCheckedChange={(checked) =>
												setStartImmediately(Boolean(checked))
											}
										/>
										<label
											htmlFor="start-now"
											className="text-sm font-semibold text-foreground cursor-pointer"
										>
											Start Contract Immediately upon creation
										</label>
									</div>

									{!startImmediately && (
										<div className="max-w-xs space-y-1.5 pl-6">
											<label
												htmlFor="custom-start-time"
												className="text-xs text-muted-foreground"
											>
												CUSTOM START TIME (TCT)
											</label>
											<Input
												id="custom-start-time"
												type="datetime-local"
												value={customStartTime}
												onChange={(e) => setCustomStartTime(e.target.value)}
												className="h-10 rounded-xl bg-background border-input text-foreground text-xs"
											/>
										</div>
									)}
								</div>
							)}

							<div className="pt-2 border-t border-border/40 space-y-4">
								<div className="flex items-center space-x-2">
									<Checkbox
										id="end-war"
										checked={endOnWarEnd}
										onCheckedChange={(checked) => {
											const next = Boolean(checked);
											setEndOnWarEnd(next);
											if (next) setEndOnWarStart(false);
										}}
										disabled={factionData?.warStatus === "no_war"}
									/>
									<label
										htmlFor="end-war"
										className={`text-sm font-semibold cursor-pointer ${
											factionData?.warStatus === "no_war"
												? "text-muted-foreground opacity-60"
												: "text-foreground"
										}`}
									>
										End contract automatically when war concludes
									</label>
								</div>

								{factionData?.warStatus === "upcoming" && (
									<div className="flex items-center space-x-2">
										<Checkbox
											id="end-war-start"
											checked={endOnWarStart}
											onCheckedChange={(checked) => {
												const next = Boolean(checked);
												setEndOnWarStart(next);
												if (next) setEndOnWarEnd(false);
											}}
										/>
										<label
											htmlFor="end-war-start"
											className="text-sm font-semibold cursor-pointer text-foreground"
										>
											End contract automatically when the war starts
										</label>
									</div>
								)}

								{!endOnWarEnd && !endOnWarStart && (
									<div className="max-w-xs space-y-1.5 pl-6">
										<label
											htmlFor="custom-end-time"
											className="text-xs text-muted-foreground"
										>
											CUSTOM END TIME (TCT)
										</label>
										<Input
											id="custom-end-time"
											type="datetime-local"
											value={customEndTime}
											onChange={(e) => setCustomEndTime(e.target.value)}
											className="h-10 rounded-xl bg-background border-input text-foreground text-xs"
										/>
									</div>
								)}
							</div>
						</CardContent>
					</Card>

					{/* 3. Target Hit Filter Rules */}
					{/* Mode first: it decides what the mercenaries are paid to do, and
					    everything below it (stricken in particular) reads differently
					    depending on the answer. */}
					<Card className="border-border/80 shadow-xl bg-card/90 backdrop-blur-md rounded-2xl">
						<CardHeader className="border-b border-border/40 pb-4">
							<CardTitle className="text-base font-semibold">
								3. Target Hit Rules & Eligibility
							</CardTitle>
						</CardHeader>
						<CardContent className="pt-0 space-y-6">
							{factionData?.warStatus && factionData.warStatus !== "no_war" ? (
								<div className="rounded-xl border border-border/80 bg-muted/20 p-3 space-y-2">
									<label className="flex items-center gap-2 text-xs font-semibold text-foreground">
										<Checkbox
											checked={offensiveMercing}
											onCheckedChange={(checked) => {
												const next = checked === true;
												setOffensiveMercing(next);
												if (!next) setRules([]);
											}}
										/>
										Offensive Mercing
									</label>
									<p className="text-[11px] text-muted-foreground leading-relaxed">
										Only available while your faction has an active or upcoming
										war. Unlocks Mug mode and per-target rule sets, so different
										targets can be bought on different terms.
									</p>
								</div>
							) : null}

							<div>
								<div className="text-xs font-semibold text-foreground uppercase tracking-wider block mb-3">
									Contract Mode
								</div>
								<div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
									<button
										type="button"
										onClick={() => setMode("hospitalize")}
										className={`text-left p-3 rounded-xl border transition-colors ${
											mode === "hospitalize"
												? "border-primary/60 bg-primary/10"
												: "border-border/80 bg-muted/20 hover:bg-muted/30"
										}`}
									>
										<span className="text-xs font-semibold text-foreground block">
											Hospitalize
										</span>
										<span className="text-[11px] text-muted-foreground block mt-1">
											Mercenaries land the finishing hit. Only a hospitalization
											is paid.
										</span>
									</button>
									<button
										type="button"
										onClick={() => setMode("assist")}
										className={`text-left p-3 rounded-xl border transition-colors ${
											mode === "assist"
												? "border-primary/60 bg-primary/10"
												: "border-border/80 bg-muted/20 hover:bg-muted/30"
										}`}
									>
										<span className="text-xs font-semibold text-foreground block">
											Assist
										</span>
										<span className="text-[11px] text-muted-foreground block mt-1">
											Mercenaries chip the target's life down and do NOT finish
											it — your own member lands the finishing blow. An Assist
											is paid at the standard hit value.
										</span>
									</button>
									{allowMug ? (
										<button
											type="button"
											onClick={() => setMode("mug")}
											className={`text-left p-3 rounded-xl border transition-colors ${
												mode === "mug"
													? "border-primary/60 bg-primary/10"
													: "border-border/80 bg-muted/20 hover:bg-muted/30"
											}`}
										>
											<span className="text-xs font-semibold text-foreground block">
												Mug
											</span>
											<span className="text-[11px] text-muted-foreground block mt-1">
												Offensive mercing: the finishing hit must be a Mug.
												Hospitalizing the target pays nothing.
											</span>
										</button>
									) : null}
								</div>
								{mode === "assist" && (
									<p className="text-[11px] text-muted-foreground mt-2">
										A mercenary who finishes the target themselves is recorded
										on your receipt but not charged. Stricken pricing does not
										apply in this mode.
									</p>
								)}
							</div>

							<div>
								<div className="text-xs font-semibold text-foreground uppercase tracking-wider block mb-3">
									Allowed Activity Statuses
								</div>
								<div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
									<div className="flex items-center gap-2 p-3 rounded-xl border border-border/80 bg-muted/20 hover:bg-muted/30">
										<Checkbox
											id="status-online"
											checked={onlineStatus}
											onCheckedChange={(c) => setOnlineStatus(Boolean(c))}
										/>
										<label
											htmlFor="status-online"
											className="text-xs font-semibold text-foreground cursor-pointer"
										>
											Online
										</label>
									</div>
									<div className="flex items-center gap-2 p-3 rounded-xl border border-border/80 bg-muted/20 hover:bg-muted/30">
										<Checkbox
											id="status-idle"
											checked={idleStatus}
											onCheckedChange={(c) => setIdleStatus(Boolean(c))}
										/>
										<label
											htmlFor="status-idle"
											className="text-xs font-semibold text-foreground cursor-pointer"
										>
											Idle
										</label>
									</div>
									<div className="flex items-center gap-2 p-3 rounded-xl border border-border/80 bg-muted/20 hover:bg-muted/30">
										<Checkbox
											id="status-offline"
											checked={offlineStatus}
											onCheckedChange={(c) => setOfflineStatus(Boolean(c))}
										/>
										<label
											htmlFor="status-offline"
											className="text-xs font-semibold text-foreground cursor-pointer"
										>
											Offline
										</label>
									</div>
								</div>
							</div>

							{idleStatus && (
								<div className="p-4 rounded-xl border border-border/80 bg-muted/20 space-y-3">
									<div className="flex justify-between items-center text-xs font-mono">
										<span className="text-muted-foreground">
											MINIMUM IDLE DURATION:
										</span>
										<span className="text-primary font-bold">
											{idleDuration} minutes
										</span>
									</div>
									<Slider
										value={[idleDuration]}
										min={1}
										max={60}
										step={1}
										onValueChange={(val) => {
											const next = val[0] ?? 15;
											setIdleDuration(next);
										}}
									/>
								</div>
							)}

							{offlineStatus && (
								<div className="p-4 rounded-xl border border-border/80 bg-muted/20 space-y-3">
									<div className="flex items-center gap-2">
										<Checkbox
											id="offline-min-enabled"
											checked={offlineMinEnabled}
											onCheckedChange={(c) => setOfflineMinEnabled(Boolean(c))}
										/>
										<label
											htmlFor="offline-min-enabled"
											className="text-xs font-semibold text-foreground cursor-pointer uppercase tracking-wider"
										>
											Require minimum offline time
										</label>
									</div>
									{offlineMinEnabled ? (
										<>
											<div className="flex justify-between items-center text-xs font-mono">
												<span className="text-muted-foreground">
													MINIMUM OFFLINE DURATION:
												</span>
												<span className="text-primary font-bold">
													{offlineMinDuration} minutes
												</span>
											</div>
											<Slider
												value={[offlineMinDuration]}
												min={1}
												max={60}
												step={1}
												onValueChange={(val) => {
													const next = val[0] ?? 15;
													setOfflineMinDuration(next);
												}}
											/>
										</>
									) : (
										<p className="text-[11px] text-muted-foreground">
											No minimum — any offline target qualifies.
										</p>
									)}
								</div>
							)}

							<div className="space-y-3">
								<div className="flex justify-between items-center text-xs font-mono">
									<span className="text-muted-foreground">
										TARGET LEVEL RANGE:
									</span>
									<span className="text-primary font-bold">
										Level {levelRange[0]} – {levelRange[1]}
									</span>
								</div>
								<Slider
									value={[levelRange[0], levelRange[1]]}
									min={1}
									max={100}
									step={1}
									onValueChange={(val) => {
										const min = val[0] ?? 1;
										const max = val[1] ?? 100;
										setLevelRange([min, max]);
									}}
								/>
							</div>

							<div className="pt-2 border-t border-border/40 space-y-2">
								<div className="text-xs font-semibold text-foreground uppercase tracking-wider">
									Stricken Hits
								</div>
								<div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
									{STRICKEN_MODE_OPTIONS.map((option) => (
										<Button
											key={option.value}
											type="button"
											size="sm"
											variant={
												(mode === "assist" ? "none" : strickenMode) ===
												option.value
													? "default"
													: "outline"
											}
											disabled={mode === "assist"}
											onClick={() => setStrickenMode(option.value)}
											className="h-auto py-2 text-xs rounded-xl"
										>
											{option.label}
										</Button>
									))}
								</div>
								<p className="text-[11px] text-muted-foreground leading-relaxed">
									{mode === "assist"
										? "Stricken pricing does not apply to assist-mode contracts."
										: strickenMode === "preferred"
											? "Stricken is needed, but normal finishing hits are still allowed. A stricken hit pays the higher rate; a standard hit pays the standard rate."
											: strickenMode === "only"
												? "Only stricken finishing hits are paid. A standard finishing hit is recorded on your receipt but pays $0."
												: "Stricken is not needed. Standard finishing hits are paid."}
								</p>
							</div>

							<MercRuleSetEditor
								rules={rules}
								onChange={setRules}
								allowMug={allowMug}
								defaultHitPrice={session?.standardHitPrice ?? 3_000_000}
								defaultStrickenPrice={session?.strickenHitPrice ?? 4_000_000}
								description="Leave empty to use the single contract-wide mode and price above. Adding rules replaces that with per-target terms; the first matching rule wins."
							/>
						</CardContent>
					</Card>

					{/* 4. Target Exclusions (Optional) */}
					{factionMembers.length > 0 && (
						<Card className="border-border/80 shadow-xl bg-card/90 backdrop-blur-md rounded-2xl">
							<CardHeader className="border-b border-border/40 pb-4">
								<div className="flex items-center justify-between flex-wrap gap-2">
									<div className="flex items-center gap-2">
										<UserX className="size-4 text-rose-400" />
										<CardTitle className="text-base font-semibold">
											4. Excluded Members from Target List (Optional)
										</CardTitle>
									</div>
									<Badge
										variant="outline"
										className={
											excludedMembers.length > 0
												? "border-rose-500/30 text-rose-400 bg-rose-500/10 font-mono text-xs"
												: "text-muted-foreground font-mono text-xs"
										}
									>
										{excludedMembers.length} / {factionMembers.length} Excluded
									</Badge>
								</div>
								<p className="text-xs text-muted-foreground mt-1">
									Selected members will be completely omitted from mercenary hit
									alerts and targets.
								</p>
							</CardHeader>
							<CardContent className="pt-4 space-y-3">
								<div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
									<div className="relative flex-1">
										<Search className="size-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
										<Input
											placeholder="Filter members by name or ID..."
											value={memberSearchQuery}
											onChange={(e) => setMemberSearchQuery(e.target.value)}
											className="h-9 pl-8 text-xs rounded-xl bg-background"
										/>
									</div>
									<div className="flex items-center gap-2 shrink-0">
										<Button
											type="button"
											variant="outline"
											size="sm"
											onClick={() =>
												setExcludedMembers(factionMembers.map((m) => m.id))
											}
											className="h-8 text-xs rounded-lg"
										>
											Exclude All
										</Button>
										<Button
											type="button"
											variant="ghost"
											size="sm"
											onClick={() => setExcludedMembers([])}
											disabled={excludedMembers.length === 0}
											className="h-8 text-xs rounded-lg text-muted-foreground hover:text-foreground"
										>
											Clear
										</Button>
									</div>
								</div>

								{/* Excluded chips */}
								{excludedMembers.length > 0 && (
									<div className="flex flex-wrap items-center gap-1.5 p-2 rounded-xl bg-rose-500/5 border border-rose-500/15 max-h-24 overflow-y-auto">
										{excludedMembers.map((id) => {
											const member = factionMembers.find((m) => m.id === id);
											return (
												<span
													key={id}
													className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-mono bg-rose-500/15 text-rose-300 border border-rose-500/30"
												>
													<span>{member ? member.name : id}</span>
													<button
														type="button"
														onClick={() =>
															setExcludedMembers((prev) =>
																prev.filter((x) => x !== id),
															)
														}
														className="hover:text-rose-100 cursor-pointer ml-0.5"
													>
														<X className="size-3" />
													</button>
												</span>
											);
										})}
									</div>
								)}

								{/* Member list */}
								<div className="max-h-60 overflow-y-auto rounded-xl border border-border/60 bg-muted/20 divide-y divide-border/30">
									{factionMembers
										.filter((m) => {
											if (!memberSearchQuery.trim()) return true;
											const q = memberSearchQuery.toLowerCase();
											return (
												m.name.toLowerCase().includes(q) ||
												String(m.id).includes(q)
											);
										})
										.map((m) => {
											const isExcluded = excludedMembers.includes(m.id);
											const inputId = `client-exclude-member-${m.id}`;
											return (
												<label
													key={m.id}
													htmlFor={inputId}
													className={`flex items-center justify-between p-2.5 px-3 text-xs cursor-pointer transition-colors ${
														isExcluded
															? "bg-rose-500/10 hover:bg-rose-500/15"
															: "hover:bg-muted/40"
													}`}
												>
													<div className="flex items-center gap-2.5">
														<Checkbox
															id={inputId}
															checked={isExcluded}
															onCheckedChange={() => {
																setExcludedMembers((prev) =>
																	prev.includes(m.id)
																		? prev.filter((x) => x !== m.id)
																		: [...prev, m.id],
																);
															}}
														/>
														<span
															className={`font-medium ${
																isExcluded
																	? "text-rose-300 line-through opacity-80"
																	: "text-foreground"
															}`}
														>
															{m.name}
														</span>
														<span className="text-[11px] font-mono text-muted-foreground">
															[{m.id}]
														</span>
													</div>
													<Badge
														variant="secondary"
														className="text-[10px] font-mono"
													>
														Lvl {m.level}
													</Badge>
												</label>
											);
										})}
								</div>
							</CardContent>
						</Card>
					)}

					{/* 5. Pricing & Rates (Fixed Service Rates) */}
					<Card className="border-border/80 shadow-xl bg-card/90 backdrop-blur-md rounded-2xl">
						<CardHeader className="border-b border-border/40 pb-4">
							<div className="flex items-center justify-between">
								<CardTitle className="text-base font-semibold">
									5. Pricing & Payout Rates
								</CardTitle>
							</div>
						</CardHeader>
						<CardContent className="pt-0 space-y-4">
							<div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
								<div className="p-4 rounded-xl border border-border/80 bg-muted/20 space-y-1.5">
									<div className="text-xs font-mono text-muted-foreground uppercase">
										STANDARD HIT PRICE
									</div>
									<div className="text-2xl font-bold font-mono text-emerald-400">
										${(session?.standardHitPrice ?? 3000000).toLocaleString()}
									</div>
								</div>

								{mode !== "assist" && strickenMode !== "none" ? (
									<div className="p-4 rounded-xl border border-border/80 bg-muted/20 space-y-1.5">
										<div className="text-xs font-mono text-muted-foreground uppercase">
											STRICKEN HIT PRICE
										</div>
										<div className="text-2xl font-bold font-mono text-purple-400">
											${(session?.strickenHitPrice ?? 4000000).toLocaleString()}
										</div>
									</div>
								) : (
									<div className="p-4 rounded-xl border border-dashed border-border/60 bg-muted/10 space-y-1.5 opacity-60">
										<div className="text-xs font-mono text-muted-foreground uppercase">
											STRICKEN HIT PRICE
										</div>
										<div className="text-2xl font-bold font-mono text-muted-foreground">
											Disabled
										</div>
									</div>
								)}
							</div>
						</CardContent>
					</Card>

					{/* Submit Action */}
					<Button
						type="submit"
						disabled={isSubmitting}
						className="w-full h-12 rounded-xl bg-primary text-primary-foreground font-bold text-base shadow-lg transition-transform hover:scale-[1.01]"
					>
						{isSubmitting ? (
							<span className="flex items-center gap-2">
								<Loader2 className="size-5 animate-spin" /> Submitting Mercenary
								Contract...
							</span>
						) : (
							"Confirm & Deploy Mercenary Contract"
						)}
					</Button>
				</form>
			</div>
		</div>
	);
}

export default ClientContractCreatePage;
