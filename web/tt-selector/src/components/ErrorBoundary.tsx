import { Component, type ErrorInfo, type ReactNode } from "react";

interface ErrorBoundaryProps {
	children: ReactNode;
}

interface ErrorBoundaryState {
	error: Error | null;
}

/** Keeps a bad render (e.g. malformed imported data) from leaving a blank app. */
export class ErrorBoundary extends Component<
	ErrorBoundaryProps,
	ErrorBoundaryState
> {
	override state: ErrorBoundaryState = { error: null };

	static getDerivedStateFromError(error: Error): ErrorBoundaryState {
		return { error };
	}

	override componentDidCatch(error: Error, info: ErrorInfo): void {
		console.error(
			"[TT Selector] Uncaught render error:",
			error,
			info.componentStack,
		);
	}

	override render(): ReactNode {
		if (this.state.error) {
			return (
				<div className="w-screen h-screen flex flex-col items-center justify-center gap-4 bg-[#07090e] text-zinc-100 font-sans p-6">
					<h1 className="text-lg font-bold text-amber-400">
						TT Selector hit an unexpected error
					</h1>
					<p className="max-w-md text-center text-xs text-zinc-400 font-mono break-words">
						{this.state.error.message}
					</p>
					<button
						type="button"
						onClick={() => window.location.reload()}
						className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold cursor-pointer"
					>
						Reload
					</button>
				</div>
			);
		}

		return this.props.children;
	}
}
