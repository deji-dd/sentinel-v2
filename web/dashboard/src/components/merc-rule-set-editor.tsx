import {
	AlertTriangle,
	ArrowDown,
	ArrowUp,
	Pencil,
	Plus,
	Trash2,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

import {
	type MercMember,
	MercTargetTermsFields,
} from "./merc-target-terms-fields";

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

type RuleMember = MercMember;

/**
 * The fields for exactly one rule. A rule is its own form rather than a nested
 * block inside the contract form, but it uses the exact same target-terms UI as
 * the base contract so the two flows stay visually and behaviourally identical.
 *
 * `allowPriceEdit` also gates mode/stricken: those are payout-relevant and the
 * API locks them on started contracts. Clients never get to change them either.
 */
export function MercRuleFields({
	value,
	onChange,
	factionMembers = [],
	allowPriceEdit = true,
}: {
	value: MercRuleDraft;
	onChange: (value: MercRuleDraft) => void;
	factionMembers?: RuleMember[];
	allowPriceEdit?: boolean;
}) {
	return (
		<div className="space-y-4">
			<label className="text-xs text-muted-foreground space-y-1 block">
				<span>Rule name (optional)</span>
				<Input
					aria-label="Rule name"
					placeholder="e.g. High level idle targets"
					value={value.name ?? ""}
					onChange={(e) => onChange({ ...value, name: e.target.value || null })}
					className="h-9 text-xs"
				/>
			</label>

			<MercTargetTermsFields
				value={{ ...value, excludedMembers: value.excludedMembers ?? [] }}
				onChange={(patch) => onChange({ ...value, ...patch })}
				idPrefix="rule-term"
				lockMode={!allowPriceEdit}
				lockPricing={!allowPriceEdit}
				members={factionMembers}
				note={
					<>
						This rule overrides the contract defaults for the targets it
						matches. The first matching rule wins; unmatched targets use the
						contract defaults.
					</>
				}
			/>

			<label className="text-xs text-muted-foreground space-y-1 block">
				<span>Start mins before war (blank = contract default)</span>
				<Input
					type="number"
					min={0}
					max={1440}
					placeholder="Contract default"
					value={value.startMinutesBeforeWar ?? ""}
					onChange={(e) =>
						onChange({
							...value,
							startMinutesBeforeWar: e.target.value
								? Math.max(0, Number(e.target.value))
								: null,
						})
					}
					className="h-9 text-xs"
				/>
			</label>
		</div>
	);
}

/** A single rule in its own full-size form, rather than a nested mini form. */
export function MercRuleFormDialog({
	open,
	onOpenChange,
	rule,
	onSave,
	factionMembers = [],
	allowPriceEdit = true,
	defaultHitPrice = 3_000_000,
	defaultStrickenPrice = 4_000_000,
	defaultRuleMode = "hospitalize",
	defaultRuleStrickenMode = "none",
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Null means a new rule. */
	rule: MercRuleDraft | null;
	onSave: (rule: MercRuleDraft) => void;
	factionMembers?: RuleMember[];
	allowPriceEdit?: boolean;
	defaultHitPrice?: number;
	defaultStrickenPrice?: number;
	defaultRuleMode?: MercRuleMode;
	defaultRuleStrickenMode?: MercRuleStrickenMode;
}) {
	const [draft, setDraft] = useState<MercRuleDraft | null>(null);

	useEffect(() => {
		if (!open) return;
		setDraft(
			rule
				? {
						...rule,
						statuses: { ...rule.statuses },
						levelRange: [...rule.levelRange] as [number, number],
						excludedMembers: [...(rule.excludedMembers ?? [])],
					}
				: createMercRuleDraft({
						hitPrice: defaultHitPrice,
						strickenHitPrice: defaultStrickenPrice,
						mode: defaultRuleMode,
						strickenMode: defaultRuleStrickenMode,
					}),
		);
	}, [
		open,
		rule,
		defaultHitPrice,
		defaultStrickenPrice,
		defaultRuleMode,
		defaultRuleStrickenMode,
	]);

	const validationError =
		draft &&
		!draft.statuses.online &&
		!draft.statuses.idle &&
		!draft.statuses.offline
			? "Select at least one target status."
			: draft && draft.levelRange[0] > draft.levelRange[1]
				? "Minimum level cannot be higher than maximum level."
				: null;

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto rounded-2xl">
				<DialogHeader>
					<DialogTitle className="text-base font-bold">
						{rule ? "Edit Rule" : "New Rule"}
					</DialogTitle>
					<p className="text-[11px] text-muted-foreground">
						The first rule whose filters match a target wins, so rule order
						matters.
					</p>
				</DialogHeader>

				{draft ? (
					<MercRuleFields
						value={draft}
						onChange={setDraft}
						factionMembers={factionMembers}
						allowPriceEdit={allowPriceEdit}
					/>
				) : null}

				{validationError ? (
					<p className="text-xs text-red-400" role="alert">
						{validationError}
					</p>
				) : null}

				<DialogFooter>
					<Button
						type="button"
						variant="outline"
						onClick={() => onOpenChange(false)}
						className="rounded-xl text-xs cursor-pointer"
					>
						Cancel
					</Button>
					<Button
						type="button"
						disabled={!draft || validationError !== null}
						onClick={() => {
							if (!draft || validationError) return;
							onSave(draft);
							onOpenChange(false);
						}}
						className="rounded-xl text-xs cursor-pointer"
					>
						{rule ? "Save Rule" : "Add Rule"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function ruleSummary(rule: MercRuleDraft): string {
	const statuses = (["online", "idle", "offline"] as const)
		.filter((status) => rule.statuses[status])
		.map((status) => status[0]?.toUpperCase() + status.slice(1))
		.join("/");
	return [
		statuses || "No status",
		`L${rule.levelRange[0]}–${rule.levelRange[1]}`,
		rule.mode,
		`$${rule.hitPrice.toLocaleString()}`,
		rule.startMinutesBeforeWar != null
			? `start -${rule.startMinutesBeforeWar}m`
			: null,
		(rule.excludedMembers ?? []).length > 0
			? `${rule.excludedMembers?.length} excluded`
			: null,
	]
		.filter(Boolean)
		.join(" · ");
}

/**
 * Manages a contract's ordered rules as standalone forms: a compact list with
 * reorder/edit/delete actions, and a full-size dialog for each rule.
 */
export function MercRulesManager({
	rules,
	onChange,
	factionMembers = [],
	allowAdd = true,
	allowDelete = true,
	allowPriceEdit = true,
	defaultHitPrice = 3_000_000,
	defaultStrickenPrice = 4_000_000,
	defaultRuleMode = "hospitalize",
	defaultRuleStrickenMode = "none",
	title = "Rules (first match wins)",
	description,
}: {
	rules: MercRuleDraft[];
	onChange: (rules: MercRuleDraft[]) => void;
	factionMembers?: RuleMember[];
	allowAdd?: boolean;
	allowDelete?: boolean;
	allowPriceEdit?: boolean;
	defaultHitPrice?: number;
	defaultStrickenPrice?: number;
	defaultRuleMode?: MercRuleMode;
	defaultRuleStrickenMode?: MercRuleStrickenMode;
	title?: string;
	description?: string;
}) {
	const [editingIndex, setEditingIndex] = useState<number | null>(null);
	const [dialogOpen, setDialogOpen] = useState(false);

	const openRule = (index: number | null) => {
		setEditingIndex(index);
		setDialogOpen(true);
	};

	const saveRule = (next: MercRuleDraft) => {
		onChange(
			editingIndex === null
				? [...rules, next]
				: rules.map((rule, i) => (i === editingIndex ? next : rule)),
		);
	};

	const move = (index: number, direction: -1 | 1) => {
		const target = index + direction;
		if (target < 0 || target >= rules.length) return;
		const next = [...rules];
		[next[index], next[target]] = [next[target]!, next[index]!];
		onChange(next);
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
						<p className="text-[11px] text-muted-foreground mt-1 max-w-2xl">
							{description}
						</p>
					) : null}
				</div>
				<Button
					type="button"
					size="sm"
					variant="outline"
					disabled={!allowAdd}
					title={
						allowAdd
							? undefined
							: "Rules cannot be added once a contract has started"
					}
					onClick={() => openRule(null)}
					className="shrink-0 cursor-pointer"
				>
					<Plus className="h-3.5 w-3.5 mr-1" /> Add Rule
				</Button>
			</div>

			{rules.length === 0 ? (
				<p className="text-xs text-muted-foreground">
					No rules yet. The contract's main terms apply to every target. Add a
					rule to give a specific group of targets its own terms.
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
					className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-background/40 p-2.5"
				>
					<Badge
						variant="outline"
						className="font-mono text-[10px] px-1.5 py-0.5 text-muted-foreground"
					>
						#{index + 1}
					</Badge>
					<div className="min-w-0 flex-1">
						<p className="text-xs font-medium text-foreground truncate">
							{rule.name?.trim() || `Rule ${index + 1}`}
						</p>
						<p className="font-mono text-[10px] text-muted-foreground truncate">
							{ruleSummary(rule)}
						</p>
					</div>
					<div className="flex items-center gap-1 ml-auto">
						<Button
							type="button"
							variant="ghost"
							size="icon"
							className="size-8"
							disabled={index === 0}
							onClick={() => move(index, -1)}
							aria-label={`Move rule ${index + 1} up`}
							title="Move up"
						>
							<ArrowUp className="h-3.5 w-3.5" />
						</Button>
						<Button
							type="button"
							variant="ghost"
							size="icon"
							className="size-8"
							disabled={index === rules.length - 1}
							onClick={() => move(index, 1)}
							aria-label={`Move rule ${index + 1} down`}
							title="Move down"
						>
							<ArrowDown className="h-3.5 w-3.5" />
						</Button>
						<Button
							type="button"
							variant="ghost"
							size="icon"
							className="size-8"
							onClick={() => openRule(index)}
							aria-label={`Edit rule ${index + 1}`}
							title="Edit rule"
						>
							<Pencil className="h-3.5 w-3.5" />
						</Button>
						<Button
							type="button"
							variant="ghost"
							size="icon"
							className="size-8 text-red-400"
							disabled={!allowDelete}
							title={
								allowDelete
									? "Delete rule"
									: "Rules cannot be removed once a contract has started"
							}
							onClick={() => onChange(rules.filter((_, i) => i !== index))}
							aria-label={`Remove rule ${index + 1}`}
						>
							<Trash2 className="h-3.5 w-3.5" />
						</Button>
					</div>
				</div>
			))}

			<MercRuleFormDialog
				open={dialogOpen}
				onOpenChange={setDialogOpen}
				rule={editingIndex === null ? null : (rules[editingIndex] ?? null)}
				onSave={saveRule}
				factionMembers={factionMembers}
				allowPriceEdit={allowPriceEdit}
				defaultHitPrice={defaultHitPrice}
				defaultStrickenPrice={defaultStrickenPrice}
				defaultRuleMode={defaultRuleMode}
				defaultRuleStrickenMode={defaultRuleStrickenMode}
			/>
		</div>
	);
}
