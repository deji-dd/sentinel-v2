import path from "node:path";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [react(), tailwindcss()],
	resolve: {
		alias: {
			"@": path.resolve(import.meta.dirname, "./src"),
		},
	},
	server: {
		port: 5175,
		proxy: {
			"/api": {
				target: "http://localhost:3000",
				ws: true,
				changeOrigin: true,
			},
			"/v2": {
				target: "http://localhost:3000",
				ws: true,
				changeOrigin: true,
			},
		},
	},
	build: {
		outDir: "dist",
		emptyOutDir: true,
		// Keep the racket PNGs as separately cacheable, content-hashed files.
		// Inlining the small ones would re-download them whenever app JS changes.
		assetsInlineLimit: 0,
	},
});
