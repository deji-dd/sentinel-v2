import type { CapitalPerformanceGranularity } from "@sentinel/schemas";

/**
 * Chart preferences persisted across sessions.
 *
 * Storage is best-effort: private mode or a blocked storage partition simply
 * falls back to the defaults, so every read returns a usable value.
 */
const GRANULARITY_KEY = "sentinel-stocks-chart-granularity";
const DETAILS_KEY = "sentinel-stocks-chart-details";
const POSITION_GRANULARITY_KEY = "sentinel-stocks-position-chart-granularity";
const POSITION_DETAILS_KEY = "sentinel-stocks-position-chart-details";

const GRANULARITIES: readonly CapitalPerformanceGranularity[] = [
	"minute",
	"hourly",
	"daily",
];

function read(key: string): string | null {
	try {
		return window.localStorage.getItem(key);
	} catch {
		return null;
	}
}

function write(key: string, value: string): void {
	try {
		window.localStorage.setItem(key, value);
	} catch {
		// Preferences are optional; never let storage break the page.
	}
}

/** The last unit-price granularity the reader picked, hourly by default. */
export function loadChartGranularity(): CapitalPerformanceGranularity {
	const stored = read(GRANULARITY_KEY);
	return GRANULARITIES.includes(stored as CapitalPerformanceGranularity)
		? (stored as CapitalPerformanceGranularity)
		: "hourly";
}

export function saveChartGranularity(
	value: CapitalPerformanceGranularity,
): void {
	write(GRANULARITY_KEY, value);
}

/** Whether the extra chart details are on; off by default. */
export function loadChartDetails(): boolean {
	return read(DETAILS_KEY) === "true";
}

export function saveChartDetails(value: boolean): void {
	write(DETAILS_KEY, value ? "true" : "false");
}

/**
 * Open-position charts keep their own granularity and details preference so
 * changing one chart does not silently change the other. Minutes are the
 * default because that is the finest record the desk can inspect.
 */
export function loadPositionChartGranularity(): CapitalPerformanceGranularity {
	const stored = read(POSITION_GRANULARITY_KEY);
	return GRANULARITIES.includes(stored as CapitalPerformanceGranularity)
		? (stored as CapitalPerformanceGranularity)
		: "minute";
}

export function savePositionChartGranularity(
	value: CapitalPerformanceGranularity,
): void {
	write(POSITION_GRANULARITY_KEY, value);
}

export function loadPositionChartDetails(): boolean {
	return read(POSITION_DETAILS_KEY) === "true";
}

export function savePositionChartDetails(value: boolean): void {
	write(POSITION_DETAILS_KEY, value ? "true" : "false");
}
