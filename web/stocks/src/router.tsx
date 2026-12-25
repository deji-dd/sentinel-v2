import { useEffect, useState } from "react";

import { EmptyState, PageShell, Spinner } from "./components/ui";
import { Button } from "./components/ui/button";
import { useAuth } from "./contexts/AuthContext";
import { DeskPage } from "./pages/DeskPage";
import { PortfolioPage } from "./pages/PortfolioPage";
import { PublicPage } from "./pages/PublicPage";

export function getPath(): string {
	const hash = window.location.hash;
	if (hash.startsWith("#")) return hash.slice(1) || "/";
	return window.location.pathname === "/" ? "/" : window.location.pathname;
}

export function usePath(): string {
	const [path, setPath] = useState(getPath);
	useEffect(() => {
		const update = () => setPath(getPath());
		window.addEventListener("hashchange", update);
		window.addEventListener("popstate", update);
		return () => {
			window.removeEventListener("hashchange", update);
			window.removeEventListener("popstate", update);
		};
	}, []);
	return path;
}

export function LoginPage() {
	const { loginWithDiscord, authenticated } = useAuth();
	return (
		<div className="mx-auto flex min-h-dvh w-full max-w-md flex-col items-center justify-center px-4 text-center">
			<p className="text-[11px] font-bold uppercase tracking-[0.2em] text-primary">
				Blasted Stocks
			</p>
			<h1 className="mt-3 font-serif text-4xl font-normal leading-[0.98] tracking-[-0.035em] sm:text-5xl">
				Sign in to your portfolio
			</h1>
			<p className="mt-2 text-sm text-muted-foreground">
				Discord is used only to identify your account. The public fund page
				never requires login.
			</p>
			<Button className="mt-5" onClick={() => loginWithDiscord("/portfolio")}>
				{authenticated ? "Open portfolio" : "Continue with Discord"}
			</Button>
			<a
				href="#/"
				className="mt-4 text-xs text-muted-foreground underline-offset-4 hover:underline"
			>
				Back to the public fund page
			</a>
		</div>
	);
}

function PrivatePage() {
	return (
		<PageShell>
			<EmptyState
				title="This page is private"
				description="The desk is only available to the fund owner."
			/>
			<div className="mt-4 flex justify-center">
				<Button variant="outline" asChild>
					<a
						href="#/"
						className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
					>
						Back to the fund
					</a>
				</Button>
			</div>
		</PageShell>
	);
}

export function Router({ path, isOwner }: { path: string; isOwner: boolean }) {
	const { loading } = useAuth();
	const isDesk = path === "/desk" || path.startsWith("/desk/");

	if (isDesk && loading) return <Spinner label="Checking access…" />;
	if (isDesk && !isOwner) return <PrivatePage />;

	if (path === "/portfolio") return <PortfolioPage />;
	// The paper/simulation book is retired; old links land on the live pages.
	if (path === "/paper") return <PublicPage />;
	if (path === "/desk" || path === "/desk/") return <DeskPage />;
	if (path === "/desk/paper") return <DeskPage />;
	if (path === "/login") return <LoginPage />;
	return <PublicPage />;
}
