import { ErrorBoundary } from "./components/ErrorBoundary";
import { AuthProvider } from "./contexts/AuthContext";
import { ToastProvider } from "./contexts/ToastContext";
import { Router, RouterProvider } from "./router";

export function App() {
	return (
		<AuthProvider>
			<ToastProvider>
				<ErrorBoundary>
					<RouterProvider>
						<Router />
					</RouterProvider>
				</ErrorBoundary>
			</ToastProvider>
		</AuthProvider>
	);
}
