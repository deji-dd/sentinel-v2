import { Loader2, Search, UserX, X } from "lucide-react";
import type { ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Slider } from "@/components/ui/slider";

export type MercTargetMode = "hospitalize" | "assist" | "mug";
export type MercTargetStrickenMode = "none" | "preferred" | "only";

export interface MercMember {
	id: number;
	name: string;
	level: number;
}

/**
 * The target-matching and payout fields shared by the contract form and the
 * standalone rule form. Both flows render this exact component so a rule is
 * edited with the same controls as the base contract terms.
 */
export interface MercTargetTermsValue {
	mode: MercTargetMode;
	statuses: { online: boolean; idle: boolean; offline: boolean };
	idleDurationMinutes: number | null;
	offlineDurationMinutes: number | null;
	strickenMode: MercTargetStrickenMode;
	hitPrice: number;
	strickenHitPrice: number | null;
	levelRange: [number, number];
	excludedMembers: number[];
}

/**
 * Contract mode picker.
 *
 * Two mutually exclusive buttons rather than a checkbox, because a mode is a
 * choice between two behaviours and "unchecked" would have to mean one of them
 * arbitrarily. Disabled once a contract has started: the API locks the mode at
 * that point, since changing it would retroactively change what already-landed
 * hits were worth.
 */
export function ContractModeSelector({
	value,
	onChange,
	disabled = false,
}: {
	value: MercTargetMode;
	onChange: (mode: MercTargetMode) => void;
	disabled?: boolean;
}) {
	return (
		<div className="space-y-2">
			<div className="flex items-center justify-between">
				<span className="text-xs font-medium text-foreground">
					Contract Mode
				</span>
				{disabled && (
					<span className="text-[10px] font-mono uppercase text-muted-foreground">
						Locked
					</span>
				)}
			</div>
			<div className="grid grid-cols-2 gap-2">
				<Button
					type="button"
					size="sm"
					variant={value === "hospitalize" ? "default" : "outline"}
					disabled={disabled}
					onClick={() => onChange("hospitalize")}
					className="h-auto py-2 text-xs rounded-xl"
				>
					Hospitalize
				</Button>
				<Button
					type="button"
					size="sm"
					variant={value === "assist" ? "default" : "outline"}
					disabled={disabled}
					onClick={() => onChange("assist")}
					className="h-auto py-2 text-xs rounded-xl"
				>
					Assist
				</Button>
				<Button
					type="button"
					size="sm"
					variant={value === "mug" ? "default" : "outline"}
					disabled={disabled}
					onClick={() => onChange("mug")}
					className="h-auto py-2 text-xs rounded-xl col-span-2"
				>
					Mug
				</Button>
			</div>
			<p className="text-[11px] text-muted-foreground leading-relaxed">
				{value === "assist"
					? 'Mercenaries chip the target\'s life down and do NOT finish it. A Torn "Assist" result is paid at the standard hit value; a mercenary who finishes the target themselves is recorded but not paid. Stricken pricing does not apply in this mode.'
					: value === "mug"
						? 'Only a Torn "Mugged" finishing hit is paid. A hospitalization is recorded but not paid.'
						: "Mercenaries land the finishing hit. Only a hospitalization is paid."}
			</p>
		</div>
	);
}

const STRICKEN_MODE_OPTIONS: Array<{
	value: MercTargetStrickenMode;
	label: string;
}> = [
	{ value: "none", label: "Not needed" },
	{ value: "preferred", label: "Needed, normal allowed" },
	{ value: "only", label: "Stricken only" },
];

/**
 * Stricken mode picker.
 *
 * Three mutually exclusive states: "preferred" keeps normal hits payable while
 * asking for stricken, and "only" makes a standard finishing hit worth $0.
 */
export function StrickenModeSelector({
	value,
	onChange,
	disabled = false,
}: {
	value: MercTargetStrickenMode;
	onChange: (mode: MercTargetStrickenMode) => void;
	disabled?: boolean;
}) {
	return (
		<div className="space-y-2">
			<div className="flex flex-wrap gap-2">
				{STRICKEN_MODE_OPTIONS.map((option) => (
					<Button
						key={option.value}
						type="button"
						size="sm"
						variant={value === option.value ? "default" : "outline"}
						disabled={disabled}
						onClick={() => onChange(option.value)}
						className="h-auto py-2 text-xs rounded-xl"
					>
						{option.label}
					</Button>
				))}
			</div>
			<p className="text-[11px] text-muted-foreground leading-relaxed">
				{value === "preferred"
					? "Stricken is needed, but normal finishing hits are still allowed. A stricken hit pays the higher rate; a standard hit pays the standard rate."
					: value === "only"
						? "Only stricken finishing hits are paid. A standard finishing hit is recorded on the receipt but pays $0."
						: "Stricken is not needed. Standard finishing hits are paid."}
			</p>
		</div>
	);
}

interface ExcludedTargetsSectionProps {
	members: MercMember[];
	excludedMembers: number[];
	onToggleMember: (id: number) => void;
	onExcludeAll: () => void;
	onClearAll: () => void;
	searchQuery: string;
	onSearchChange: (q: string) => void;
	isLoading?: boolean;
}

export function ExcludedTargetsSection({
	members,
	excludedMembers,
	onToggleMember,
	onExcludeAll,
	onClearAll,
	searchQuery,
	onSearchChange,
	isLoading,
}: ExcludedTargetsSectionProps) {
	const filteredMembers = members.filter((m) => {
		if (!searchQuery.trim()) return true;
		const q = searchQuery.toLowerCase();
		return m.name.toLowerCase().includes(q) || String(m.id).includes(q);
	});

	return (
		<div className="p-4 rounded-xl border border-border/80 bg-muted/20 space-y-3">
			<div className="flex items-center justify-between flex-wrap gap-2">
				<div className="flex items-center gap-2">
					<UserX className="size-4 text-rose-400" />
					<span className="text-xs font-semibold text-foreground uppercase font-mono tracking-wider">
						Target Exclusions (Optional)
					</span>
				</div>
				<Badge
					variant="outline"
					className={
						excludedMembers.length > 0
							? "border-rose-500/30 text-rose-400 bg-rose-500/10 font-mono text-xs"
							: "text-muted-foreground font-mono text-xs"
					}
				>
					{excludedMembers.length} / {members.length} Excluded
				</Badge>
			</div>
			<p className="text-[11px] text-muted-foreground">
				Excluded members will be completely ignored and not credited under this
				contract.
			</p>

			{isLoading ? (
				<div className="flex items-center justify-center p-6 text-muted-foreground text-xs gap-2">
					<Loader2 className="size-4 animate-spin text-primary" />
					Loading faction member list...
				</div>
			) : members.length === 0 ? (
				<p className="text-xs text-muted-foreground italic py-1">
					No faction members found.
				</p>
			) : (
				<div className="space-y-3">
					<div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
						<div className="relative flex-1">
							<Search className="size-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
							<Input
								placeholder="Filter members by name or ID..."
								value={searchQuery}
								onChange={(e) => onSearchChange(e.target.value)}
								className="h-8 pl-8 text-xs rounded-lg bg-background"
							/>
						</div>
						<div className="flex items-center gap-1.5 shrink-0">
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={onExcludeAll}
								className="h-8 text-xs rounded-lg cursor-pointer"
							>
								Exclude All
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								onClick={onClearAll}
								disabled={excludedMembers.length === 0}
								className="h-8 text-xs rounded-lg text-muted-foreground hover:text-foreground cursor-pointer"
							>
								Clear
							</Button>
						</div>
					</div>

					{excludedMembers.length > 0 && (
						<div className="flex flex-wrap items-center gap-1.5 p-2 rounded-xl bg-rose-500/5 border border-rose-500/15 max-h-24 overflow-y-auto">
							{excludedMembers.map((id) => {
								const member = members.find((m) => m.id === id);
								return (
									<span
										key={id}
										className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-mono bg-rose-500/15 text-rose-300 border border-rose-500/30"
									>
										<span>{member ? member.name : id}</span>
										<button
											type="button"
											onClick={() => onToggleMember(id)}
											className="hover:text-rose-100 cursor-pointer ml-0.5"
										>
											<X className="size-3" />
										</button>
									</span>
								);
							})}
						</div>
					)}

					<div className="max-h-52 overflow-y-auto rounded-xl border border-border/60 bg-background/50 divide-y divide-border/30">
						{filteredMembers.map((m) => {
							const isExcluded = excludedMembers.includes(m.id);
							const inputId = `merc-exclude-member-${m.id}`;
							return (
								<label
									key={m.id}
									htmlFor={inputId}
									className={`flex items-center justify-between p-2 px-3 text-xs cursor-pointer transition-colors ${
										isExcluded
											? "bg-rose-500/10 hover:bg-rose-500/15"
											: "hover:bg-muted/40"
									}`}
								>
									<div className="flex items-center gap-2.5">
										<Checkbox
											id={inputId}
											checked={isExcluded}
											onCheckedChange={() => onToggleMember(m.id)}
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
									<Badge variant="secondary" className="text-[10px] font-mono">
										Lvl {m.level}
									</Badge>
								</label>
							);
						})}
					</div>
				</div>
			)}
		</div>
	);
}

/**
 * The full target-terms block: mode, target statuses, idle/offline minimums,
 * stricken settings, payout values and level range. `children` is inserted
 * between payouts and level range so contract-level extras (Auto-Stop Budget)
 * keep their original position in the base form.
 */
export function MercTargetTermsFields({
	value,
	onChange,
	idPrefix = "term",
	lockMode = false,
	lockPricing = false,
	heading,
	note,
	children,
	members = [],
	memberSearchQuery = "",
	onMemberSearchChange,
	membersLoading = false,
	showExclusions = true,
}: {
	value: MercTargetTermsValue;
	onChange: (patch: Partial<MercTargetTermsValue>) => void;
	idPrefix?: string;
	lockMode?: boolean;
	lockPricing?: boolean;
	heading?: ReactNode;
	note?: ReactNode;
	children?: ReactNode;
	members?: MercMember[];
	memberSearchQuery?: string;
	onMemberSearchChange?: (query: string) => void;
	membersLoading?: boolean;
	showExclusions?: boolean;
}) {
	const {
		mode,
		statuses,
		idleDurationMinutes,
		offlineDurationMinutes,
		strickenMode,
		hitPrice,
		strickenHitPrice,
		levelRange,
		excludedMembers,
	} = value;

	return (
		<>
			<div className="p-4 rounded-xl border border-border/80 bg-muted/20 space-y-4">
				{heading ? (
					<h3 className="text-xs font-semibold uppercase font-mono tracking-wider text-foreground">
						{heading}
					</h3>
				) : null}

				<ContractModeSelector
					value={mode}
					onChange={(nextMode) =>
						onChange({
							mode: nextMode,
							strickenMode: nextMode === "assist" ? "none" : strickenMode,
						})
					}
					disabled={lockMode}
				/>

				{/* Status Checkboxes */}
				<div className="space-y-3">
					<span className="text-xs font-medium text-foreground block">
						Allowed Target Statuses:
					</span>
					<div className="flex flex-wrap items-center gap-6">
						<div className="flex items-center gap-2">
							<Checkbox
								id={`${idPrefix}-online`}
								checked={statuses.online}
								onCheckedChange={(c) =>
									onChange({
										statuses: { ...statuses, online: Boolean(c) },
									})
								}
							/>
							<label
								htmlFor={`${idPrefix}-online`}
								className="text-xs text-foreground cursor-pointer font-medium"
							>
								Online
							</label>
						</div>

						<div className="flex items-center gap-2">
							<Checkbox
								id={`${idPrefix}-idle`}
								checked={statuses.idle}
								onCheckedChange={(c) =>
									onChange({
										statuses: { ...statuses, idle: Boolean(c) },
									})
								}
							/>
							<label
								htmlFor={`${idPrefix}-idle`}
								className="text-xs text-foreground cursor-pointer font-medium"
							>
								Idle
							</label>
						</div>

						<div className="flex items-center gap-2">
							<Checkbox
								id={`${idPrefix}-offline`}
								checked={statuses.offline}
								onCheckedChange={(c) =>
									onChange({
										statuses: { ...statuses, offline: Boolean(c) },
									})
								}
							/>
							<label
								htmlFor={`${idPrefix}-offline`}
								className="text-xs text-foreground cursor-pointer font-medium"
							>
								Offline
							</label>
						</div>
					</div>

					{statuses.idle && (
						<div className="pt-2 max-w-xs">
							<label
								htmlFor={`${idPrefix}-idle-minutes`}
								className="text-xs text-muted-foreground block mb-1"
							>
								Min Idle Duration (minutes)
							</label>
							<Input
								id={`${idPrefix}-idle-minutes`}
								type="number"
								min={1}
								max={1440}
								value={idleDurationMinutes ?? 15}
								onChange={(e) =>
									onChange({
										idleDurationMinutes: Number(e.target.value) || 15,
									})
								}
								className="h-9 text-xs rounded-xl font-mono"
								placeholder="15"
							/>
						</div>
					)}

					{/* Min Offline Duration (opt-in; unset by default) */}
					{statuses.offline && (
						<div className="pt-2 max-w-xs space-y-2">
							<div className="flex items-center gap-2">
								<Checkbox
									id={`${idPrefix}-offline-min-enabled`}
									checked={offlineDurationMinutes != null}
									onCheckedChange={(c) =>
										onChange({
											offlineDurationMinutes:
												c === true ? (offlineDurationMinutes ?? 15) : null,
										})
									}
								/>
								<label
									htmlFor={`${idPrefix}-offline-min-enabled`}
									className="text-xs text-muted-foreground cursor-pointer"
								>
									Require minimum minutes offline
								</label>
							</div>
							{offlineDurationMinutes != null ? (
								<Input
									id={`${idPrefix}-offline-minutes`}
									type="number"
									min={1}
									max={1440}
									value={offlineDurationMinutes}
									onChange={(e) =>
										onChange({
											offlineDurationMinutes: Number(e.target.value) || 15,
										})
									}
									className="h-9 text-xs rounded-xl font-mono"
									placeholder="15"
								/>
							) : (
								<p className="text-[10px] text-muted-foreground">
									No minimum — any offline target qualifies.
								</p>
							)}
						</div>
					)}
				</div>

				{/* Stricken Hits */}
				<div className="pt-2 border-t border-border/40 space-y-2">
					<div className="text-xs font-semibold text-foreground">
						Stricken Hits
					</div>
					<StrickenModeSelector
						value={mode === "assist" ? "none" : strickenMode}
						onChange={(next) => onChange({ strickenMode: next })}
						disabled={mode === "assist" || lockPricing}
					/>
				</div>

				{note ? (
					<p className="text-[11px] text-muted-foreground pt-3 border-t border-border/40">
						{note}
					</p>
				) : null}

				{/* Hit Payout Values */}
				<div className="pt-3 border-t border-border/40 grid grid-cols-1 sm:grid-cols-2 gap-4">
					<div>
						<label
							htmlFor={`${idPrefix}-hit-price`}
							className="text-xs font-semibold text-foreground block mb-1"
						>
							Value of 1 hit ($)
							{lockPricing && (
								<span className="text-[10px] text-muted-foreground font-normal ml-1">
									(Locked)
								</span>
							)}
						</label>
						<Input
							id={`${idPrefix}-hit-price`}
							type="number"
							min={0}
							step={1000}
							value={hitPrice}
							disabled={lockPricing}
							onChange={(e) =>
								onChange({ hitPrice: Math.max(0, Number(e.target.value) || 0) })
							}
							className="h-9 text-xs rounded-xl font-mono disabled:opacity-60 disabled:cursor-not-allowed"
							placeholder="3000000"
						/>
					</div>

					{mode !== "assist" && strickenMode !== "none" && (
						<div>
							<label
								htmlFor={`${idPrefix}-stricken-price`}
								className="text-xs font-semibold text-blue-400 block mb-1"
							>
								Value of Stricken hit ($)
								{lockPricing && (
									<span className="text-[10px] text-muted-foreground font-normal ml-1">
										(Locked)
									</span>
								)}
							</label>
							<Input
								id={`${idPrefix}-stricken-price`}
								type="number"
								min={0}
								step={1000}
								value={strickenHitPrice ?? ""}
								disabled={lockPricing}
								onChange={(e) =>
									onChange({
										strickenHitPrice: e.target.value
											? Math.max(0, Number(e.target.value))
											: null,
									})
								}
								className="h-9 text-xs rounded-xl font-mono border-blue-500/30 disabled:opacity-60 disabled:cursor-not-allowed"
								placeholder="4000000"
							/>
						</div>
					)}
				</div>

				{children}

				{/* Level Range Slider */}
				<div className="pt-2 border-t border-border/40 space-y-2">
					<div className="flex items-center justify-between text-xs">
						<span className="font-medium text-foreground">
							Target Level Range
						</span>
						<span className="font-mono text-primary font-bold">
							Levels {levelRange[0]} – {levelRange[1]}
						</span>
					</div>
					<Slider
						min={1}
						max={100}
						step={1}
						value={[levelRange[0], levelRange[1]]}
						onValueChange={(val) => {
							const minVal = val[0] ?? 1;
							const maxVal = val[1] ?? 100;
							onChange({ levelRange: [minVal, maxVal] });
						}}
						className="py-2"
					/>
					<div className="flex justify-between text-[10px] font-mono text-muted-foreground">
						<span>Level 1</span>
						<span>Level 50</span>
						<span>Level 100</span>
					</div>
				</div>
			</div>

			{showExclusions ? (
				<ExcludedTargetsSection
					members={members}
					excludedMembers={excludedMembers}
					onToggleMember={(id) =>
						onChange({
							excludedMembers: excludedMembers.includes(id)
								? excludedMembers.filter((x) => x !== id)
								: [...excludedMembers, id],
						})
					}
					onExcludeAll={() =>
						onChange({ excludedMembers: members.map((m) => m.id) })
					}
					onClearAll={() => onChange({ excludedMembers: [] })}
					searchQuery={memberSearchQuery}
					onSearchChange={onMemberSearchChange ?? (() => undefined)}
					isLoading={membersLoading}
				/>
			) : null}
		</>
	);
}
