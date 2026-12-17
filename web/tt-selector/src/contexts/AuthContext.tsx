import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useState,
} from "react";

import { api } from "../lib/api";

export interface AuthUser {
	id: number;
	discordId: string | null;
	tornId: number | null;
	username: string;
	avatar?: string | null;
	role: string;
}

interface AuthContextValue {
	user: AuthUser | null;
	authenticated: boolean;
	loading: boolean;
	refresh: () => Promise<void>;
	logout: () => Promise<void>;
	loginWithDiscord: () => void;
}

const AuthContext = createContext<AuthContextValue>({
	user: null,
	authenticated: false,
	loading: true,
	refresh: async () => {},
	logout: async () => {},
	loginWithDiscord: () => {},
});

export function AuthProvider({ children }: { children: ReactNode }) {
	const [user, setUser] = useState<AuthUser | null>(null);
	const [loading, setLoading] = useState(true);

	const refresh = useCallback(async () => {
		try {
			// Check if token was passed in URL hash/search during dev cross-subdomain redirect
			const urlObj = new URL(window.location.href);
			let token =
				urlObj.searchParams.get("token") || urlObj.searchParams.get("session");

			if (!token && window.location.hash.includes("token=")) {
				const hashParams = new URLSearchParams(
					window.location.hash.split("?")[1] || "",
				);
				token = hashParams.get("token") || hashParams.get("session");
			}

			if (token) {
				// The server already sets an HttpOnly session cookie on the API
				// host; only fall back to a client-side cookie when none exists,
				// and never leave the token sitting in the address bar.
				const hasSessionCookie = document.cookie
					.split(";")
					.some((part) => part.trim().startsWith("session="));
				if (!hasSessionCookie) {
					const secure =
						window.location.protocol === "https:" ? "; Secure" : "";
					document.cookie = `session=${encodeURIComponent(token)}; path=/; max-age=${7 * 86400}; SameSite=Lax${secure}`;
				}
				const cleanHash = window.location.hash.split("?")[0] || "#/";

				const targetClean = cleanHash === "#/login" ? "#/" : cleanHash;
				window.history.replaceState(null, "", targetClean);
			}

			const res = await api.v2.auth.me.get();
			if (res.data && typeof res.data === "object" && "user" in res.data) {
				const data = res.data as {
					authenticated: boolean;
					user: AuthUser | null;
				};
				setUser(data.user);
			} else {
				setUser(null);
			}
		} catch {
			setUser(null);
		} finally {
			setLoading(false);
		}
	}, []);

	const logout = useCallback(async () => {
		try {
			await api.v2.auth.logout.post();
		} catch {
			// ignore
		}
		setUser(null);
		window.history.pushState(null, "", "/#/login");
		window.dispatchEvent(new Event("popstate"));
	}, []);

	const loginWithDiscord = useCallback(() => {
		const redirectUrl = encodeURIComponent(`${window.location.origin}/#/`);
		window.location.href = `/v2/auth/discord?redirect_to=${redirectUrl}`;
	}, []);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	return (
		<AuthContext.Provider
			value={{
				user,
				authenticated: Boolean(user),
				loading,
				refresh,
				logout,
				loginWithDiscord,
			}}
		>
			{children}
		</AuthContext.Provider>
	);
}

export function useAuth() {
	return useContext(AuthContext);
}
