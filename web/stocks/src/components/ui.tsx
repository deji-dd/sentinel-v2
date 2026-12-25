import { ChevronLeft, ChevronRight, Info } from "lucide-react";
import { type ReactNode, useId } from "react";

import { useCoarsePointer } from "@/lib/pointer";
import { cn } from "@/lib/utils";

import { Alert, AlertDescription } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "./ui/card";
import { Checkbox } from "./ui/checkbox";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { Label } from "./ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Spinner as SpinnerIcon } from "./ui/spinner";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "./ui/tooltip";

// Every interactive primitive is a shadcn/ui component. Re-exported here so
// pages import from one place; do not hand-roll buttons, inputs or selects.
export { Button } from "./ui/button";
export { Checkbox } from "./ui/checkbox";
export {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "./ui/dialog";
export { Input } from "./ui/input";
export { Label } from "./ui/label";
export { NumberInput } from "./ui/number-input";
export {
	Select,
	SelectContent,
	SelectItem,
	SelectLabel,
	SelectTrigger,
	SelectValue,
} from "./ui/select";
export {
	Table,
	TableBody,
	TableCaption,
	TableCell,
	TableFooter,
	TableHead,
	TableHeader,
	TableRow,
} from "./ui/table";
export {
	Sheet,
	SheetClose,
	SheetContent,
	SheetDescription,
	SheetFooter,
	SheetHeader,
	SheetTitle,
	SheetTrigger,
} from "./ui/sheet";
export { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";

export function PageShell({ children }: { children: ReactNode }) {
	return (
		<div className="mx-auto w-full min-w-0 max-w-7xl px-4 pb-20 pt-9 sm:px-6 sm:pt-11 lg:px-8">
			{children}
		</div>
	);
}

export function PageHeader({
	title,
	description,
	eyebrow,
	badge,
	actions,
}: {
	title: string;
	description?: ReactNode;
	eyebrow?: string;
	badge?: ReactNode;
	actions?: ReactNode;
}) {
	return (
		<header className="mb-8 flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between">
			<div className="min-w-0">
				{eyebrow ? (
					<p className="mb-3 text-[11px] font-bold uppercase tracking-[0.2em] text-primary">
						{eyebrow}
					</p>
				) : null}
				<div className="flex flex-wrap items-center gap-2">
					<h1 className="font-serif text-[42px] font-normal leading-[0.95] tracking-[-0.04em] sm:text-5xl lg:text-[52px]">
						{title}
					</h1>
					{badge}
				</div>
				{description ? (
					<p className="mt-3 max-w-2xl text-sm leading-6 text-muted-foreground">
						{description}
					</p>
				) : null}
			</div>
			{actions ? (
				<div className="flex shrink-0 flex-wrap items-center gap-2">
					{actions}
				</div>
			) : null}
		</header>
	);
}

export function SectionCard({
	title,
	description,
	actions,
	children,
}: {
	title: ReactNode;
	description?: ReactNode;
	actions?: ReactNode;
	children: ReactNode;
}) {
	return (
		<Card className="gap-4 py-5 sm:py-6">
			<CardHeader className="flex flex-col gap-2 px-5 sm:flex-row sm:items-start sm:justify-between sm:px-6">
				<div className="min-w-0">
					<CardTitle className="font-serif text-xl font-normal leading-none tracking-[-0.02em] sm:text-[22px]">
						{title}
					</CardTitle>
					{description ? (
						<CardDescription className="mt-1.5 max-w-3xl text-xs leading-5">
							{description}
						</CardDescription>
					) : null}
				</div>
				{actions ? (
					<div className="flex flex-wrap items-center gap-2">{actions}</div>
				) : null}
			</CardHeader>
			<CardContent className="px-5 sm:px-6">{children}</CardContent>
		</Card>
	);
}

export function StatCard({
	label,
	value,
	hint,
	tone = "default",
	help,
	featured = false,
}: {
	label: string;
	value: string;
	hint?: string;
	tone?: "default" | "success" | "warning" | "danger" | "info";
	help?: ReactNode;
	featured?: boolean;
}) {
	const toneClass =
		tone === "success"
			? "text-success"
			: tone === "warning"
				? "text-warning"
				: tone === "danger"
					? "text-destructive"
					: tone === "info"
						? "text-info"
						: "text-foreground";
	return (
		<Card className="gap-1.5 py-5">
			<CardContent className="px-5">
				<div className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
					{label}
					{help ? (
						<HelpTip label={`More information about ${label}`}>{help}</HelpTip>
					) : null}
				</div>
				<p
					className={cn(
						"mt-2 font-serif leading-none tracking-[-0.025em] tabular-nums",
						featured ? "text-[40px] sm:text-[44px]" : "text-[28px]",
						toneClass,
					)}
				>
					{value}
				</p>
				{hint ? (
					<p className="mt-1.5 text-xs leading-4 text-muted-foreground">
						{hint}
					</p>
				) : null}
			</CardContent>
		</Card>
	);
}

const BADGE_TONES = {
	neutral: "border-border bg-muted text-muted-foreground",
	primary: "border-primary/30 bg-primary/10 text-primary",
	success: "border-success/30 bg-success/10 text-success",
	warning: "border-warning/30 bg-warning/10 text-warning",
	danger: "border-destructive/30 bg-destructive/10 text-destructive",
	info: "border-info/30 bg-info/10 text-info",
} as const;

export function StatusBadge({
	tone = "neutral",
	children,
}: {
	tone?: keyof typeof BADGE_TONES;
	children: ReactNode;
}) {
	return (
		<Badge
			variant="outline"
			className={cn(
				"text-[11px] font-medium uppercase tracking-[0.08em]",
				BADGE_TONES[tone],
			)}
		>
			{children}
		</Badge>
	);
}

export function EmptyState({
	title,
	description,
}: {
	title: string;
	description?: ReactNode;
}) {
	return (
		<Empty className="p-6 md:p-8">
			<EmptyHeader>
				<EmptyTitle className="text-lg">{title}</EmptyTitle>
				{description ? (
					<EmptyDescription className="text-xs">{description}</EmptyDescription>
				) : null}
			</EmptyHeader>
		</Empty>
	);
}

export function Spinner({ label = "Loading…" }: { label?: string }) {
	return (
		<div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
			<SpinnerIcon />
			{label}
		</div>
	);
}

export function ErrorBanner({ message }: { message: string }) {
	return (
		<Alert variant="destructive" className="mb-4">
			<AlertDescription>{message}</AlertDescription>
		</Alert>
	);
}

export function CheckboxField({
	label,
	checked,
	onCheckedChange,
	disabled = false,
}: {
	label: string;
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	disabled?: boolean;
}) {
	const id = useId();
	return (
		<Label htmlFor={id} className="flex items-center gap-2 text-sm font-normal">
			<Checkbox
				id={id}
				checked={checked}
				disabled={disabled}
				onCheckedChange={(value) => onCheckedChange(value === true)}
			/>
			<span className="text-muted-foreground">{label}</span>
		</Label>
	);
}

export function HelpTip({
	children,
	label = "More information",
}: {
	children: ReactNode;
	label?: string;
}) {
	const coarse = useCoarsePointer();
	// Touch has no hover, so the help opens on tap. Use a portalled Popover
	// rather than an absolutely positioned panel: the portal escapes card
	// clipping and Radix shifts it inside the viewport on narrow screens.
	if (coarse) {
		return (
			<Popover>
				<PopoverTrigger asChild>
					<Button
						type="button"
						variant="ghost"
						size="icon-xs"
						className="text-muted-foreground"
						aria-label={label}
					>
						<Info />
					</Button>
				</PopoverTrigger>
				<PopoverContent>{children}</PopoverContent>
			</Popover>
		);
	}
	return (
		<TooltipProvider>
			<Tooltip>
				<TooltipTrigger asChild>
					<Button
						type="button"
						variant="ghost"
						size="icon-xs"
						className="text-muted-foreground"
						aria-label={label}
					>
						<Info />
					</Button>
				</TooltipTrigger>
				<TooltipContent className="max-w-72 text-xs leading-relaxed">
					{children}
				</TooltipContent>
			</Tooltip>
		</TooltipProvider>
	);
}

/** Compact previous/next pagination for a table footer. */
export function Pagination({
	page,
	pageCount,
	onPageChange,
	label,
	disabled,
}: {
	page: number;
	pageCount: number;
	onPageChange: (page: number) => void;
	label?: ReactNode;
	disabled?: boolean;
}) {
	if (pageCount <= 1) return null;
	return (
		<div className="flex flex-col gap-2 border-t border-border/60 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
			<div className="text-xs text-muted-foreground sm:text-xs">{label}</div>
			<div className="flex items-center justify-between gap-2 sm:justify-end">
				<Button
					type="button"
					variant="outline"
					size="sm"
					disabled={disabled || page <= 1}
					onClick={() => onPageChange(page - 1)}
					className="gap-1.5"
				>
					<ChevronLeft className="size-3.5" />
					Prev
				</Button>
				<span className="px-1 tabular text-xs text-muted-foreground sm:text-xs">
					{page} / {pageCount}
				</span>
				<Button
					type="button"
					variant="outline"
					size="sm"
					disabled={disabled || page >= pageCount}
					onClick={() => onPageChange(page + 1)}
					className="gap-1.5"
				>
					Next
					<ChevronRight className="size-3.5" />
				</Button>
			</div>
		</div>
	);
}
