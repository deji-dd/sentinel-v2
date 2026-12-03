import { AlertTriangle, ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";

export type MercRuleMode = "hospitalize" | "assist" | "mug";
export type MercRuleStrickenMode = "none" | "preferred" | "only";

export interface MercRuleDraft {
	id: string;
	name?: string | null;
	statuses: { online: boolean; idle: boolean; offline: boolean };
	idleDurationMinutes: number | null;
	offlineDurationMinutes: number | null;
	strickenMode: MercRuleStrickenMode;
	levelRange: [number, number];
	mode: MercRuleMode;
	hitPrice: number;
	strickenHitPrice: number | null;
	/** Optional start offset for this rule (minutes before war start).
	 *  When set, targets matching this rule only become eligible after this offset.
	 *  Null means use contract-level startMinutesBeforeWar default. */
	startMinutesBeforeWar?: number | null;
	excludedMembers?: number[];
}

export function createMercRuleDraft(
	overrides: Partial<MercRuleDraft> = {},
): MercRuleDraft {
	return {
		id:
			overrides.id ??
			(typeof crypto !== "undefined" && "randomUUID" in crypto
				? crypto.randomUUID()
				: `rule-${Date.now()}-${Math.random().toString(36).slice(2)}`),
		name: overrides.name ?? null,
		statuses: overrides.statuses ?? {
			online: true,
			idle: true,
			offline: false,
		},
		idleDurationMinutes: overrides.idleDurationMinutes ?? 15,
		offlineDurationMinutes: overrides.offlineDurationMinutes ?? null,
		strickenMode: overrides.strickenMode ?? "none",
		levelRange: overrides.levelRange ?? [1, 100],
		mode: overrides.mode ?? "hospitalize",
		hitPrice: overrides.hitPrice ?? 3_000_000,
		strickenHitPrice: overrides.strickenHitPrice ?? null,
		startMinutesBeforeWar: overrides.startMinutesBeforeWar ?? null,
		excludedMembers: [...(overrides.excludedMembers ?? [])],
	};
}

/**
 * The contract as a whole has to become active early enough for every rule's
 * own pre-war start offset to be reachable. A rule with no explicit offset
 * inherits the contract-level value, so the earliest activation is the largest
 * offset in play.
 */
export function resolveContractStartMinutesBeforeWar(
	rules: readonly MercRuleDraft[],
	contractMinutes: number | null,
): number | null {
	if (contractMinutes === null) return null;
	const ruleOffsets = rules
		.map((rule) => rule.startMinutesBeforeWar)
		.filter((value): value is number => typeof value === "number");
	if (ruleOffsets.length === 0) return contractMinutes;
	return Math.max(contractMinutes, ...ruleOffsets);
}

/** Two rules overlap when their level ranges intersect and they share a status. */
export function mercRulesClash(a: MercRuleDraft, b: MercRuleDraft): boolean {
	if (a.levelRange[1] < b.levelRange[0] || b.levelRange[1] < a.levelRange[0]) {
		return false;
	}
	return (
		(a.statuses.online && b.statuses.online) ||
		(a.statuses.idle && b.statuses.idle) ||
		(a.statuses.offline && b.statuses.offline)
	);
}

const STRICKEN_LABELS: Record<MercRuleStrickenMode, string> = {
	none: "Not needed - standard finishing hit pays the standard rate",
	preferred:
		"Needed, normal hits allowed - stricken pays more, standard still pays",
	only: "Stricken only - standard finishing hits are recorded but pay $0",
};

const MODE_LABELS: Record<MercRuleMode, string> = {
	hospitalize: "Hospitalize (finishing hit)",
	assist: "Assist (chip, client finishes)",
	mug: "Mug (finishing hit must be Mugged)",
};

interface MercRuleSetEditorProps {
	rules: MercRuleDraft[];
	onChange: (rules: MercRuleDraft[]) => void;
	allowPriceEdit?: boolean;
	defaultHitPrice?: number;
	defaultStrickenPrice?: number;
	title?: string;
	description?: string;
	factionMembers?: Array<{ id: number; name: string; level: number }>;
}

/**
 * Ordered rule-set editor. Each rule is a full mini-contract: target filters
 * plus its own mode and rates. The first rule whose filters match a target is
 * the one that target is posted and paid under, so order matters and both
 * reordering and overlap warnings are surfaced here.
 */
export function MercRuleSetEditor({
	rules,
	onChange,
	allowPriceEdit = true,
	defaultHitPrice = 3_000_000,
	defaultStrickenPrice = 4_000_000,
	title = "Rules (first match wins)",
	description,
	factionMembers = [],
}: MercRuleSetEditorProps) {
	const update = (id: string, patch: Partial<MercRuleDraft>) => {
		onChange(
			rules.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)),
		);
	};

	const move = (index: number, direction: -1 | 1) => {
		const target = index + direction;
		if (target < 0 || target >= rules.length) return;
		const next = [...rules];
		[next[index], next[target]] = [next[target]!, next[index]!];
		onChange(next);
	};

	const remove = (id: string) => {
		onChange(rules.filter((rule) => rule.id !== id));
	};

	const add = () => {
		onChange([
			...rules,
			createMercRuleDraft({
				hitPrice: defaultHitPrice,
				strickenHitPrice: defaultStrickenPrice,
				mode: "hospitalize",
			}),
		]);
	};

	const clashes = rules.flatMap((rule, i) =>
		rules
			.slice(i + 1)
			.filter((other) => mercRulesClash(rule, other))
			.map((other) => [i, rules.indexOf(other)] as const),
	);

	return (
		<div className="space-y-3 rounded-xl border border-border/80 bg-muted/20 p-4">
			<div className="flex items-center justify-between gap-2">
				<div>
					<h3 className="text-xs font-semibold uppercase font-mono tracking-wider text-foreground">
						{title}
					</h3>
					{description ? (
						<p className="text-[11px] text-muted-foreground mt-1">
							{description}
						</p>
					) : null}
				</div>
				<Button type="button" size="sm" variant="outline" onClick={add}>
					<Plus className="h-3.5 w-3.5 mr-1" /> Add Rule
				</Button>
			</div>

			{rules.length === 0 ? (
				<p className="text-xs text-muted-foreground">
					No rules yet. Add one to give targets their own terms.
				</p>
			) : null}

			{clashes.length > 0 ? (
				<div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-amber-200 text-[11px]">
					<AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
					<span>
						Overlapping rules:{" "}
						{clashes
							.map(([a, b]) => `rule ${a + 1} shadows rule ${b + 1}`)
							.join(", ")}
						. The higher rule wins; move the narrower rule above it.
					</span>
				</div>
			) : null}

			{rules.map((rule, index) => (
				<div
					key={rule.id}
					className="rounded-lg border border-border/70 bg-background/40 p-3 space-y-3"
				>
					<div className="flex items-center gap-2">
						<span className="text-[11px] font-mono text-muted-foreground w-8">
							#{index + 1}
						</span>
						<Input
							aria-label={`Rule ${index + 1} name`}
							placeholder={`Rule ${index + 1}`}
							value={rule.name ?? ""}
							onChange={(e) =>
								update(rule.id, { name: e.target.value || null })
							}
							className="h-8 text-xs"
						/>
						<div className="flex items-center gap-1 ml-auto">
							<Button
								type="button"
								variant="ghost"
								size="icon"
								className="h-8 w-8"
								disabled={index === 0}
								onClick={() => move(index, -1)}
								aria-label={`Move rule ${index + 1} up`}
							>
								<ArrowUp className="h-3.5 w-3.5" />
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="icon"
								className="h-8 w-8"
								disabled={index === rules.length - 1}
								onClick={() => move(index, 1)}
								aria-label={`Move rule ${index + 1} down`}
							>
								<ArrowDown className="h-3.5 w-3.5" />
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="icon"
								className="h-8 w-8 text-red-400"
								onClick={() => remove(rule.id)}
								aria-label={`Remove rule ${index + 1}`}
							>
								<Trash2 className="h-3.5 w-3.5" />
							</Button>
						</div>
					</div>

					<div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
						{(["online", "idle", "offline"] as const).map((status) => (
							<label
								key={status}
								className="flex items-center gap-2 text-xs capitalize"
							>
								<Checkbox
									checked={rule.statuses[status]}
									onCheckedChange={(checked) =>
										update(rule.id, {
											statuses: {
												...rule.statuses,
												[status]: checked === true,
											},
										})
									}
								/>
								{status}
							</label>
						))}
					</div>

					<div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
						<label className="text-xs text-muted-foreground space-y-1">
							<span>Idle minimum (minutes)</span>
							<Input
								type="number"
								min={1}
								disabled={!rule.statuses.idle}
								value={rule.idleDurationMinutes ?? 15}
								onChange={(e) =>
									update(rule.id, {
										idleDurationMinutes: Number(e.target.value) || 15,
									})
								}
								className="h-8 text-xs"
							/>
						</label>
						<label className="text-xs text-muted-foreground space-y-1">
							<span>Offline minimum (minutes, blank = none)</span>
							<Input
								type="number"
								min={1}
								disabled={!rule.statuses.offline}
								placeholder="None"
								value={rule.offlineDurationMinutes ?? ""}
								onChange={(e) =>
									update(rule.id, {
										offlineDurationMinutes: e.target.value
											? Math.max(1, Number(e.target.value))
											: null,
									})
								}
								className="h-8 text-xs"
							/>
						</label>
						<label className="text-xs text-muted-foreground space-y-1">
							<span>Min level</span>
							<Input
								type="number"
								min={1}
								max={100}
								value={rule.levelRange[0]}
								onChange={(e) =>
									update(rule.id, {
										levelRange: [
											Math.max(1, Number(e.target.value) || 1),
											rule.levelRange[1],
										],
									})
								}
								className="h-8 text-xs"
							/>
						</label>
						<label className="text-xs text-muted-foreground space-y-1">
							<span>Max level</span>
							<Input
								type="number"
								min={1}
								max={100}
								value={rule.levelRange[1]}
								onChange={(e) =>
									update(rule.id, {
										levelRange: [
											rule.levelRange[0],
											Math.min(100, Number(e.target.value) || 100),
										],
									})
								}
								className="h-8 text-xs"
							/>
						</label>
						<label className="text-xs text-muted-foreground space-y-1">
							<span>Start mins before war (blank = contract default)</span>
							<Input
								type="number"
								min={0}
								max={1440}
								placeholder="Contract default"
								value={rule.startMinutesBeforeWar ?? ""}
								onChange={(e) =>
									update(rule.id, {
										startMinutesBeforeWar: e.target.value
											? Math.max(0, Number(e.target.value))
											: null,
									})
								}
								className="h-8 text-xs"
							/>
						</label>
					</div>

					<div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
						<label className="text-xs text-muted-foreground space-y-1">
							<span>Mode / required result</span>
							<select
								value={rule.mode}
								onChange={(e) => {
									const nextMode = e.target.value as MercRuleMode;
									update(rule.id, {
										mode: nextMode,
										strickenMode:
											nextMode === "assist" ? "none" : rule.strickenMode,
									});
								}}
								className="flex h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
							>
								<option value="hospitalize">{MODE_LABELS.hospitalize}</option>
								<option value="assist">{MODE_LABELS.assist}</option>
								<option value="mug">{MODE_LABELS.mug}</option>
							</select>
						</label>
						<label className="text-xs text-muted-foreground space-y-1">
							<span>Stricken hits</span>
							<select
								value={rule.strickenMode}
								disabled={rule.mode === "assist"}
								onChange={(e) =>
									update(rule.id, {
										strickenMode: e.target.value as MercRuleStrickenMode,
									})
								}
								className="flex h-8 w-full rounded-md border border-input bg-background px-2 text-xs disabled:opacity-50"
							>
								{(["none", "preferred", "only"] as const).map((value) => (
									<option key={value} value={value}>
										{STRICKEN_LABELS[value]}
									</option>
								))}
							</select>
						</label>
					</div>

					{allowPriceEdit ? (
						<div className="grid grid-cols-2 gap-3">
							<label className="text-xs text-muted-foreground space-y-1">
								<span>Standard payout ($)</span>
								<Input
									type="number"
									min={0}
									value={rule.hitPrice}
									onChange={(e) =>
										update(rule.id, {
											hitPrice: Math.max(0, Number(e.target.value) || 0),
										})
									}
									className="h-8 text-xs"
								/>
							</label>
							<label className="text-xs text-muted-foreground space-y-1">
								<span>Stricken payout ($)</span>
								<Input
									type="number"
									min={0}
									placeholder="Not offered"
									disabled={rule.strickenMode === "none"}
									value={rule.strickenHitPrice ?? ""}
									onChange={(e) =>
										update(rule.id, {
											strickenHitPrice: e.target.value
												? Math.max(0, Number(e.target.value))
												: null,
										})
									}
									className="h-8 text-xs"
								/>
							</label>
						</div>
					) : null}

					<div className="space-y-2">
						<div className="flex items-center justify-between gap-2">
							<span className="text-xs text-muted-foreground">
								Excluded targets for this rule
							</span>
							<span className="text-[10px] font-mono text-muted-foreground">
								{(rule.excludedMembers ?? []).length} excluded
							</span>
						</div>
						<div className="max-h-32 overflow-y-auto rounded-lg border border-border/60 divide-y divide-border/30">
							{factionMembers.map((member) => {
								const excluded = (rule.excludedMembers ?? []).includes(
									member.id,
								);
								return (
									<label
										key={member.id}
										className="flex items-center gap-2 px-2 py-1.5 text-xs cursor-pointer hover:bg-muted/40"
									>
										<Checkbox
											checked={excluded}
											onCheckedChange={(checked) => {
												const next = excluded
													? (rule.excludedMembers ?? []).filter(
															(id) => id !== member.id,
														)
													: [...(rule.excludedMembers ?? []), member.id];
												update(rule.id, { excludedMembers: next });
											}}
										/>
										<span
											className={
												excluded
													? "text-rose-300 line-through"
													: "text-foreground"
											}
										>
											{member.name}
										</span>
										<span className="ml-auto font-mono text-[10px] text-muted-foreground">
											[{member.id}] · Lvl {member.level}
										</span>
									</label>
								);
							})}
						</div>
					</div>
				</div>
			))}
		</div>
	);
}
