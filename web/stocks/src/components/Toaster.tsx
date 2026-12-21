import { CircleCheck, Info, OctagonX, X } from "lucide-react";
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";

import { cn } from "../lib/utils";

export type ToastTone = "success" | "error" | "info";

interface ToastItem {
	id: number;
	message: string;
	tone: ToastTone;
}

interface ToastContextValue {
	toast: (message: string, tone?: ToastTone) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const TONE_BORDER: Record<ToastTone, string> = {
	success: "border-success/40",
	error: "border-destructive/40",
	info: "border-border",
};

const TONE_ICON: Record<ToastTone, string> = {
	success: "text-success",
	error: "text-destructive",
	info: "text-primary",
};

function ToastIcon({ tone }: { tone: ToastTone }) {
	if (tone === "success")
		return <CircleCheck className="mt-0.5 size-4 shrink-0" />;
	if (tone === "error") return <OctagonX className="mt-0.5 size-4 shrink-0" />;
	return <Info className="mt-0.5 size-4 shrink-0" />;
}

/** Small global feedback for actions; page data loads stay in the page itself. */
export function ToastProvider({ children }: { children: ReactNode }) {
	const [toasts, setToasts] = useState<ToastItem[]>([]);
	const nextId = useRef(0);
	const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

	const dismiss = useCallback((id: number) => {
		const timer = timers.current.get(id);
		if (timer !== undefined) {
			clearTimeout(timer);
			timers.current.delete(id);
		}
		setToasts((current) => current.filter((item) => item.id !== id));
	}, []);

	const toast = useCallback(
		(message: string, tone: ToastTone = "info") => {
			const id = nextId.current++;
			setToasts((current) => [...current, { id, message, tone }]);
			const timer = setTimeout(
				() => dismiss(id),
				tone === "error" ? 6000 : 4000,
			);
			timers.current.set(id, timer);
		},
		[dismiss],
	);

	useEffect(
		() => () => {
			for (const timer of timers.current.values()) clearTimeout(timer);
			timers.current.clear();
		},
		[],
	);

	const value = useMemo(() => ({ toast }), [toast]);

	return (
		<ToastContext.Provider value={value}>
			{children}
			<div
				aria-live="polite"
				className="pointer-events-none fixed inset-x-0 bottom-4 z-[100] flex flex-col items-center gap-2 px-4 sm:items-end sm:px-6"
			>
				{toasts.map((item) => (
					<div
						key={item.id}
						role={item.tone === "error" ? "alert" : "status"}
						className={cn(
							"pointer-events-auto flex w-full max-w-sm items-start gap-2 rounded-lg border bg-popover px-3 py-2.5 text-sm text-popover-foreground shadow-lg",
							TONE_BORDER[item.tone],
						)}
					>
						<span className={TONE_ICON[item.tone]}>
							<ToastIcon tone={item.tone} />
						</span>
						<p className="min-w-0 flex-1 leading-5">{item.message}</p>
						<button
							type="button"
							aria-label="Dismiss notification"
							className="-mr-1 shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
							onClick={() => dismiss(item.id)}
						>
							<X className="size-4" />
						</button>
					</div>
				))}
			</div>
		</ToastContext.Provider>
	);
}

export function useToast(): ToastContextValue {
	const context = useContext(ToastContext);
	if (!context) throw new Error("useToast must be used within ToastProvider.");
	return context;
}
