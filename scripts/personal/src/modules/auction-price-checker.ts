// @ts-nocheck
// Ported from TORN Auction Price Checker v6.1.0 by WinterValor [3945658] (MIT).
// Source: https://update.greasyfork.org/scripts/564049/TORN%20Auction%20Price%20Checker.user.js
//
// Safari's Userscripts manager does not expose the legacy GM_addStyle /
// GM_getValue / GM_setValue / GM_deleteValue grants this checker asks for.
// Blasted's scripts/gm-compat.ts supplies the synchronous GM calls, and this
// module injects its stylesheet directly instead of calling GM_addStyle.

const CONFIG = {
	SEARCH_API:
		"https://torn-auction-search.cfeternal.workers.dev/search-auctions",
	BONUS_API: "https://torn-auction-search.cfeternal.workers.dev/itembonuses",
	BONUS_STORE: "ah_item_bonuses_v1",
	BONUS_RETRY: "ah_item_bonuses_retry_at",
	WEAV3R_API: "https://weav3r.dev/api/ranked-weapons",
	CACHE_TTL: 5 * 60 * 1000,
	CACHE_KEY: "ah_search_cache_v2",
	SETTINGS_KEY: "ah_bonus_settings",
	POSITION_KEY: "ah_modal_position",
	PLAYER_NAME_KEY: "ah_confirmed_player_name",
	MAX_CACHE_ENTRIES: 50,
};

// Keep API credentials and auction snapshots in userscript-private storage,
// separate from the existing settings import/export and Torn's localStorage.
const SIMILAR = {
	API_BASE: "https://api.torn.com",
	API_PATH: "/v2/market/auctionhouse",
	FIRST_URL:
		"https://api.torn.com/v2/market/auctionhouse?cat=ongoing&limit=100&sort=asc",
	FORUM_URL:
		"https://www.torn.com/forums.php#/p=threads&f=67&t=16622679&b=0&a=0",
	KEY_STORE: "ah_public_api_key",
	CACHE_STORE: "ah_ongoing_auction_snapshot_v1",
	CACHE_TTL: 30 * 60 * 1000,
	REQUEST_SPACING: 1250,
	MAX_API_PAGES: 250,
	PAGE_SIZE: 20,
	TORN_PAGE_SIZE: 10,
	TARGET_TTL: 3 * 60 * 1000,
};

// Add an entry here whenever the metadata version is bumped.
const SCRIPT_VERSION =
	typeof GM_info !== "undefined" && GM_info.script?.version
		? GM_info.script.version
		: "6.1.0";
const CHANGELOGS = {
	"6.1.0": [
		"New item bonuses are automatically added to the filters when you encounter them. You can also refresh the list in Settings.",
	],
	"6.0.0": ["Added Similar Auctions tab"],
};
const CHANGELOG_STORE = "ah_last_seen_changelog_version";

// Default settings structure
const DEFAULT_SETTINGS = {
	defaults: {
		bonusTolerance: 10, // ±10% for bonus values
		qualityTolerance: 10, // ±10% for quality
		ignoreQuality: false, // Whether to ignore quality by default
	},
	bonuses: {}, // Per-bonus overrides: { [bonusId]: { bonusTolerance, qualityTolerance, ignoreQuality } }
	theme: "system", // 'system', 'light', 'dark'
	market: {
		disableBonusValueFilter: false, // Disable bonus value min/max in market search
		disableQualityFilter: false, // Disable quality min/max in market search
	},
	entryPoints: {
		profile: false,
		displayCase: false,
	},
};

function injectAuctionStyles(css) {
	if (document.getElementById("ah-price-checker-styles")) return;
	const style = document.createElement("style");
	style.id = "ah-price-checker-styles";
	style.textContent = css;
	document.head.appendChild(style);
}

// Settings management
const settingsManager = {
	_settings: null,
	load() {
		try {
			const stored = localStorage.getItem(CONFIG.SETTINGS_KEY);
			const parsed = stored ? JSON.parse(stored) : {};
			this._settings = {
				...DEFAULT_SETTINGS,
				...parsed,
				defaults: { ...DEFAULT_SETTINGS.defaults, ...(parsed.defaults || {}) },
				bonuses: parsed.bonuses || {},
				market: { ...DEFAULT_SETTINGS.market, ...(parsed.market || {}) },
				entryPoints: {
					...DEFAULT_SETTINGS.entryPoints,
					...(parsed.entryPoints || {}),
				},
			};
		} catch {
			this._settings = { ...DEFAULT_SETTINGS };
		}
		return this._settings;
	},
	save() {
		try {
			localStorage.setItem(CONFIG.SETTINGS_KEY, JSON.stringify(this._settings));
		} catch {
			/* quota exceeded */
		}
	},
	get() {
		if (!this._settings) this.load();
		return this._settings;
	},
	getDefaults() {
		return this.get().defaults;
	},
	getBonusSettings(bonusId) {
		const settings = this.get();
		return settings.bonuses[bonusId] || null;
	},
	setBonusSettings(bonusId, config) {
		const settings = this.get();
		if (config === null) {
			delete settings.bonuses[bonusId];
		} else {
			settings.bonuses[bonusId] = config;
		}
		this.save();
	},
	setDefaults(defaults) {
		this._settings.defaults = { ...this._settings.defaults, ...defaults };
		this.save();
	},
	export() {
		return JSON.stringify(this.get(), null, 2);
	},
	import(jsonStr) {
		try {
			const imported = JSON.parse(jsonStr);
			if (imported.defaults && typeof imported.defaults === "object") {
				this._settings = {
					...DEFAULT_SETTINGS,
					...imported,
					defaults: { ...DEFAULT_SETTINGS.defaults, ...imported.defaults },
					bonuses: imported.bonuses || {},
					market: { ...DEFAULT_SETTINGS.market, ...(imported.market || {}) },
					entryPoints: {
						...DEFAULT_SETTINGS.entryPoints,
						...(imported.entryPoints || {}),
					},
				};
				this.save();
				return true;
			}
		} catch (e) {
			console.error("[AH] Import failed:", e);
		}
		return false;
	},
	reset() {
		this._settings = { ...DEFAULT_SETTINGS, bonuses: {} };
		this.save();
	},
	// Get effective tolerance for a bonus (uses per-bonus override or default)
	getEffectiveBonusTolerance(bonusId) {
		const bonusSettings = this.getBonusSettings(bonusId);
		if (bonusSettings && bonusSettings.bonusTolerance !== undefined) {
			return bonusSettings.bonusTolerance;
		}
		return this.getDefaults().bonusTolerance;
	},
	// Get effective quality tolerance for a bonus (uses per-bonus override or default)
	// Returns null if quality should be ignored
	getEffectiveQualityTolerance(bonusId) {
		const bonusSettings = this.getBonusSettings(bonusId);
		if (bonusSettings) {
			if (bonusSettings.ignoreQuality) return null;
			if (bonusSettings.qualityTolerance !== undefined) {
				return bonusSettings.qualityTolerance;
			}
		}
		// Check default ignoreQuality setting
		const defaults = this.getDefaults();
		if (defaults.ignoreQuality) return null;
		return defaults.qualityTolerance;
	},
	// Theme management
	getTheme() {
		return this.get().theme || "system";
	},
	setTheme(theme) {
		this._settings.theme = theme;
		this.save();
		applyTheme(theme);
	},
	// Market settings
	getMarketSettings() {
		const settings = this.get();
		return (
			settings.market || {
				disableBonusValueFilter: false,
				disableQualityFilter: false,
			}
		);
	},
	setMarketSettings(marketSettings) {
		this._settings.market = { ...this.getMarketSettings(), ...marketSettings };
		this.save();
	},
	getEntryPointSettings() {
		return this.get().entryPoints || { ...DEFAULT_SETTINGS.entryPoints };
	},
	setEntryPointSettings(entryPoints) {
		this._settings.entryPoints = {
			...this.getEntryPointSettings(),
			...entryPoints,
		};
		this.save();
	},
};

// Theme application
function getEffectiveTheme(theme) {
	if (theme === "system") {
		return window.matchMedia("(prefers-color-scheme: light)").matches
			? "light"
			: "dark";
	}
	return theme;
}

function applyTheme(theme) {
	const effective = getEffectiveTheme(theme);
	const modal = document.getElementById("ah-modal");
	if (modal) {
		modal.dataset.theme = effective;
	}
}

// Client-side cache using localStorage
const searchCache = {
	_getStore() {
		try {
			return JSON.parse(localStorage.getItem(CONFIG.CACHE_KEY) || "{}");
		} catch {
			return {};
		}
	},
	_setStore(store) {
		try {
			localStorage.setItem(CONFIG.CACHE_KEY, JSON.stringify(store));
		} catch {
			/* quota exceeded - ignore */
		}
	},
	get(key) {
		const store = this._getStore();
		const entry = store[key];
		if (entry && Date.now() - entry.ts < CONFIG.CACHE_TTL) {
			return entry.data;
		}
		if (entry) delete store[key]; // expired
		return null;
	},
	set(key, data) {
		const store = this._getStore();
		// Evict oldest if full
		const keys = Object.keys(store);
		if (keys.length >= CONFIG.MAX_CACHE_ENTRIES) {
			const sorted = keys.sort((a, b) => store[a].ts - store[b].ts);
			sorted.slice(0, 10).forEach((k) => delete store[k]);
		}
		store[key] = { data, ts: Date.now() };
		this._setStore(store);
	},
	clear() {
		localStorage.removeItem(CONFIG.CACHE_KEY);
	},
};

injectAuctionStyles(`
        /* CSS Variables - Dark Theme (default) */
        .ah-modal {
            --ah-bg-primary: #0a0a0a;
            --ah-bg-secondary: #171717;
            --ah-bg-tertiary: #0d0d0d;
            --ah-bg-elevated: #262626;
            --ah-border: #262626;
            --ah-border-hover: #404040;
            --ah-text-primary: #fafafa;
            --ah-text-secondary: #a3a3a3;
            --ah-text-muted: #737373;
            --ah-text-faint: #525252;
            --ah-input-bg: #0a0a0a;
            --ah-input-border: #333;
            --ah-input-border-focus: #525252;
            --ah-btn-primary-bg: #fff;
            --ah-btn-primary-text: #000;
            --ah-btn-primary-hover: #e5e5e5;
            --ah-success: #22c55e;
            --ah-error: #ef4444;
            --ah-link: #60a5fa;
            --ah-spinner-track: #262626;
            --ah-spinner-fill: #fff;
            --ah-shadow: 0 8px 32px rgba(0,0,0,0.5);
        }

        /* Light Theme */
        .ah-modal[data-theme="light"] {
            --ah-bg-primary: #ffffff;
            --ah-bg-secondary: #f5f5f5;
            --ah-bg-tertiary: #fafafa;
            --ah-bg-elevated: #e5e5e5;
            --ah-border: #e5e5e5;
            --ah-border-hover: #d4d4d4;
            --ah-text-primary: #171717;
            --ah-text-secondary: #525252;
            --ah-text-muted: #737373;
            --ah-text-faint: #a3a3a3;
            --ah-input-bg: #ffffff;
            --ah-input-border: #d4d4d4;
            --ah-input-border-focus: #a3a3a3;
            --ah-btn-primary-bg: #171717;
            --ah-btn-primary-text: #fff;
            --ah-btn-primary-hover: #262626;
            --ah-success: #16a34a;
            --ah-error: #dc2626;
            --ah-link: #2563eb;
            --ah-spinner-track: #e5e5e5;
            --ah-spinner-fill: #171717;
            --ah-shadow: 0 8px 32px rgba(0,0,0,0.15);
        }

        .ah-btn {
            position: absolute;
            top: 28px;
            right: 0;
            padding: 4px 10px;
            background: #1a1a1a;
            border: 1px solid #444;
            border-radius: 3px;
            color: #aaa;
            cursor: pointer;
            font-size: 11px;
            font-family: Arial, sans-serif;
            transition: background 0.15s, color 0.15s;
        }
        .ah-btn:hover {
            background: #333;
            color: #fff;
        }

        .ah-page-btn {
            box-sizing: border-box;
            border: 1px solid #555;
            border-radius: 4px;
            background: linear-gradient(#444, #222);
            color: #ddd;
            cursor: pointer;
            font: 600 11px Arial, sans-serif;
            line-height: 1.2;
            text-shadow: 0 1px 1px #000;
        }
        .ah-page-btn:hover {
            border-color: #777;
            color: #fff;
            filter: brightness(1.12);
        }
        /* Compact action beside item names in the two trade columns. */
        .ah-trade-price-check {
            position: static !important;
            float: none !important;
            display: inline-block !important;
            margin: 0 0 0 8px !important;
            padding: 3px 7px !important;
            line-height: 1.2 !important;
            font-size: 10px !important;
            white-space: nowrap;
            vertical-align: middle;
        }

        .ah-displaycase-price-check {
            float: left;
            margin: 2px 0 0 8px;
            padding: 4px 10px;
        }
        .profile-button.ah-profile-price-check {
            width: auto;
            min-width: 90px;
            padding-right: 12px;
            padding-left: 12px;
            align-items: center;
            justify-content: center;
            color: inherit;
            font: 600 12px Arial, sans-serif;
            text-align: center;
            text-decoration: none;
            white-space: nowrap;
        }

        .ah-overlay {
            display: none;
        }
        .ah-overlay.open { display: none; }

        .ah-average-price {
            color: var(--ah-success);
            font-weight: 600;
        }

        .ah-modal {
            position: fixed;
            top: 50%;
            left: 50%;
            transform: translate(-50%, -50%);
            box-sizing: border-box;
            width: 650px;
            height: min(650px, 85vh);
            max-width: calc(100vw - 16px);
            max-height: calc(100vh - 16px);
            background: var(--ah-bg-primary);
            border: 1px solid var(--ah-border);
            border-radius: 8px;
            z-index: 1000000;
            display: none;
            flex-direction: column;
            color: var(--ah-text-primary);
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
            box-shadow: var(--ah-shadow);
            transition: background 0.2s, color 0.2s, border-color 0.2s;
        }
        .ah-modal.open { display: flex; }
        #ah-modal { overflow: hidden; color-scheme: dark; }
        #ah-modal[data-theme="light"] { color-scheme: light; }
        /* Stable flex container: tab renders never replace the changelog overlay. */
        #ah-modal-content {
            display: flex;
            flex-direction: column;
            flex: 1 1 0;
            min-height: 0;
            min-width: 0;
            overflow: hidden;
        }

        /* PC-only: draggable and resizable */
        @media (min-width: 768px) and (pointer: fine) {
            .ah-modal {
                resize: both;
                overflow: hidden;
                min-width: min(400px, calc(100vw - 16px));
                min-height: min(300px, calc(100vh - 16px));
            }
            .ah-modal.dragging {
                user-select: none;
            }
            .ah-header {
                cursor: move;
            }
        }

        .ah-header {
            padding: 16px;
            border-bottom: 1px solid var(--ah-border);
            display: flex;
            justify-content: space-between;
            align-items: center;
        }
        #ah-modal .ah-header { flex-shrink: 0; }
        #ah-modal .ah-title {
            font-size: 14px !important;
            font-weight: 600 !important;
            line-height: 1.4 !important;
            margin: 0 !important;
            color: var(--ah-text-primary);
        }
        .ah-header-actions {
            display: flex;
            align-items: center;
            gap: 12px;
        }
        .ah-close {
            background: none;
            border: none;
            color: var(--ah-text-muted);
            cursor: pointer;
            font-size: 0;
            padding: 0;
            position: relative;
            width: 20px;
            height: 20px;
            flex: 0 0 20px;
        }
        .ah-close::before,
        .ah-close::after {
            content: '';
            position: absolute;
            left: 4px;
            top: 9px;
            width: 12px;
            height: 2px;
            border-radius: 1px;
            background: currentColor;
        }
        .ah-close::before { transform: rotate(45deg); }
        .ah-close::after { transform: rotate(-45deg); }
        .ah-close:hover { color: var(--ah-text-primary); }

        .ah-filters {
            padding: 12px 16px;
            background: var(--ah-bg-secondary);
            border-bottom: 1px solid var(--ah-border);
        }
        .ah-filter-row {
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
            margin-bottom: 8px;
            align-items: flex-end;
        }
        .ah-filter-row:last-child { margin-bottom: 0; }
        .ah-field {
            display: flex;
            flex-direction: column;
            gap: 4px;
        }
        .ah-field.wide { flex: 1; min-width: 200px; }
        .ah-field.medium { width: 130px; }
        .ah-field.small { width: 60px; }
        .ah-field label {
            font-size: 10px;
            color: var(--ah-text-muted);
            text-transform: uppercase;
        }
        .ah-field input, .ah-field select {
            padding: 6px 8px;
            background: var(--ah-input-bg);
            border: 1px solid var(--ah-input-border);
            border-radius: 4px;
            color: var(--ah-text-primary);
            font-size: 12px;
        }
        .ah-field input:focus, .ah-field select:focus {
            outline: none;
            border-color: var(--ah-input-border-focus);
        }
        .ah-search-btn {
            padding: 8px 20px;
            background: var(--ah-btn-primary-bg);
            border: none;
            border-radius: 4px;
            color: var(--ah-btn-primary-text);
            font-size: 12px;
            font-weight: 500;
            cursor: pointer;
            align-self: flex-end;
            margin-top: auto;
        }
        .ah-search-btn:hover { background: var(--ah-btn-primary-hover); }
        .ah-search-btn:disabled,
        .ah-search-btn:disabled:hover {
            background: var(--ah-bg-elevated);
            color: var(--ah-text-faint);
            cursor: not-allowed;
            opacity: 0.65;
        }

        .ah-bonus-row {
            display: flex;
            gap: 6px;
            align-items: flex-end;
            padding: 6px 8px;
            background: var(--ah-bg-tertiary);
            border-radius: 4px;
            flex: 1;
        }
        .ah-bonus-row .ah-field { gap: 2px; }
        .ah-bonus-row .ah-field.bonus-select { width: 110px; }
        .ah-bonus-row .ah-field.bonus-val { width: 50px; }
        .ah-bonus-row label { font-size: 9px; }
        .ah-bonus-row input, .ah-bonus-row select { padding: 4px 6px; font-size: 11px; }
        .ah-bonus-row.quality { flex: none; }
        .ah-stat-filters { align-items: stretch; }
        .ah-stat-row { min-width: 150px; }
        .ah-stat-row .ah-field { flex: 1; min-width: 54px; }
        .ah-mobile-filter-toggle { display: none; }
        .ah-advanced-filters { display: block; }

        @media (max-width: 767px), (pointer: coarse) {
            .ah-mobile-filter-toggle {
                width: 100%;
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 8px 10px;
                margin: 0 0 8px;
                background: var(--ah-bg-tertiary);
                border: 1px solid var(--ah-input-border);
                border-radius: 4px;
                color: var(--ah-text-secondary);
                font-size: 11px;
                font-weight: 500;
                cursor: pointer;
            }
            .ah-mobile-filter-toggle:hover {
                background: var(--ah-bg-elevated);
                color: var(--ah-text-primary);
            }
            .ah-filter-toggle-indicator {
                font-size: 14px;
                line-height: 1;
                color: var(--ah-text-muted);
            }
            .ah-advanced-filters { display: none; }
            .ah-advanced-filters.open { display: block; }
        }

        .ah-results {
            flex: 1 1 0;
            overflow-y: auto;
            padding: 8px;
            max-height: none;
            min-height: 0;
        }

        .ah-item {
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 10px 12px;
            background: var(--ah-bg-secondary);
            border: 1px solid var(--ah-border);
            border-radius: 6px;
            margin-bottom: 6px;
        }
        .ah-item:hover { border-color: var(--ah-border-hover); }
        .ah-item-left { flex: 1; }
        .ah-item-name { font-size: 13px; font-weight: 500; margin: 0 0 2px; color: var(--ah-text-primary); }
        .ah-item-meta { font-size: 11px; color: var(--ah-text-muted); margin: 0; }
        .ah-item-bonuses { margin-top: 4px; }
        .ah-bonus {
            display: inline-block;
            padding: 2px 6px;
            background: var(--ah-bg-elevated);
            border-radius: 3px;
            font-size: 10px;
            color: var(--ah-text-secondary);
            margin-right: 4px;
        }
        .ah-item-right { text-align: right; }
        .ah-price { font-size: 14px; font-weight: 600; color: var(--ah-success); margin: 0; }
        .ah-date { font-size: 10px; color: var(--ah-text-faint); margin: 2px 0 0; }
        .ah-players { font-size: 10px; color: var(--ah-text-muted); margin: 3px 0 0; }
        .ah-players a { color: var(--ah-link); text-decoration: none; }
        .ah-players a:hover { text-decoration: underline; }

        .ah-loading, .ah-empty, .ah-error {
            padding: 40px;
            text-align: center;
            color: var(--ah-text-muted);
            font-size: 13px;
        }
        .ah-error { color: var(--ah-error); }
        .ah-spinner {
            width: 20px;
            height: 20px;
            border: 2px solid var(--ah-spinner-track);
            border-top-color: var(--ah-spinner-fill);
            border-radius: 50%;
            animation: ah-spin 0.6s linear infinite;
            margin: 0 auto 10px;
        }
        @keyframes ah-spin { to { transform: rotate(360deg); } }

        .ah-footer {
            padding: 10px 16px;
            border-top: 1px solid var(--ah-border);
            display: flex;
            justify-content: space-between;
            align-items: center;
            font-size: 11px;
            color: var(--ah-text-muted);
        }
        .ah-nav { display: flex; gap: 4px; }
        .ah-footer-actions { display: flex; align-items: center; gap: 12px; }
        .ah-nav-btn {
            padding: 4px 10px;
            background: var(--ah-bg-secondary);
            border: 1px solid var(--ah-border);
            border-radius: 4px;
            color: var(--ah-text-secondary);
            font-size: 11px;
            cursor: pointer;
        }
        .ah-nav-btn:hover:not(:disabled) { background: var(--ah-bg-elevated); color: var(--ah-text-primary); }
        .ah-nav-btn:disabled { opacity: 0.4; cursor: not-allowed; }

        /* Tabs */
        .ah-tabs {
            display: flex;
            border-bottom: 1px solid var(--ah-border);
        }
        .ah-tab {
            padding: 10px 20px;
            background: none;
            border: none;
            color: var(--ah-text-muted);
            cursor: pointer;
            font-size: 12px;
            border-bottom: 2px solid transparent;
            margin-bottom: -1px;
        }
        .ah-tab:hover { color: var(--ah-text-secondary); }
        .ah-tab.active {
            color: var(--ah-text-primary);
            border-bottom-color: var(--ah-text-primary);
        }

        /* Settings Panel */
        #ah-modal .ah-settings {
            flex: 1 1 0;
            min-height: 0;
            min-width: 0;
            max-height: none;
            box-sizing: border-box;
            padding: 16px;
            overflow-y: auto;
            overflow-x: hidden;
            overscroll-behavior: contain;
        }
        .ah-settings-section {
            margin-bottom: 20px;
        }
        #ah-modal .ah-settings-section > h4 {
            font-size: 12px !important;
            font-weight: 600 !important;
            line-height: 1.4 !important;
            color: var(--ah-text-secondary) !important;
            margin: 0 0 12px !important;
            text-transform: uppercase;
        }
        .ah-settings-row {
            display: flex;
            align-items: center;
            gap: 12px;
            padding: 8px 12px;
            background: var(--ah-bg-secondary);
            border-radius: 4px;
            margin-bottom: 6px;
        }
        .ah-settings-row label {
            font-size: 11px;
            color: var(--ah-text-secondary);
            min-width: 100px;
        }
        .ah-settings-row input[type="number"] {
            width: 60px;
            padding: 4px 8px;
            background: var(--ah-input-bg);
            border: 1px solid var(--ah-input-border);
            border-radius: 4px;
            color: var(--ah-text-primary);
            font-size: 11px;
        }
        .ah-settings-row select {
            padding: 4px 8px;
            background: var(--ah-input-bg);
            border: 1px solid var(--ah-input-border);
            border-radius: 4px;
            color: var(--ah-text-primary);
            font-size: 11px;
            min-width: 120px;
        }
        .ah-settings-row .ah-unit {
            font-size: 10px;
            color: var(--ah-text-faint);
        }
        .ah-settings-row input[type="checkbox"] {
            width: 14px;
            height: 14px;
            accent-color: var(--ah-link);
        }

        /* Bonus settings list */
        .ah-bonus-settings-item {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 8px 12px;
            background: var(--ah-bg-secondary);
            border-radius: 4px;
            margin-bottom: 4px;
            flex-wrap: wrap;
        }
        .ah-bonus-settings-item .ah-bonus-name {
            font-size: 12px;
            color: var(--ah-text-primary);
            min-width: 120px;
            flex-shrink: 0;
        }
        .ah-bonus-settings-item .ah-field-group {
            display: flex;
            align-items: center;
            gap: 4px;
        }
        .ah-bonus-settings-item .ah-field-label {
            font-size: 10px;
            color: var(--ah-text-muted);
        }
        .ah-bonus-settings-item input[type="number"] {
            width: 50px;
            padding: 3px 6px;
            background: var(--ah-input-bg);
            border: 1px solid var(--ah-input-border);
            border-radius: 3px;
            color: var(--ah-text-primary);
            font-size: 10px;
        }
        .ah-bonus-settings-item input[type="checkbox"] {
            width: 12px;
            height: 12px;
            accent-color: var(--ah-link);
        }
        .ah-bonus-settings-item .ah-remove-btn {
            background: #7f1d1d;
            border: none;
            color: #fca5a5;
            padding: 2px 6px;
            border-radius: 3px;
            cursor: pointer;
            font-size: 10px;
            margin-left: auto;
        }
        .ah-bonus-settings-item .ah-remove-btn:hover {
            background: #991b1b;
        }

        /* Add bonus dropdown */
        .ah-add-bonus-row {
            display: flex;
            gap: 8px;
            align-items: center;
            margin-top: 8px;
        }
        .ah-add-bonus-row select {
            flex: 1;
            padding: 6px 8px;
            background: var(--ah-input-bg);
            border: 1px solid var(--ah-input-border);
            border-radius: 4px;
            color: var(--ah-text-primary);
            font-size: 11px;
        }
        .ah-add-btn {
            padding: 6px 12px;
            background: #166534;
            border: none;
            border-radius: 4px;
            color: #fff;
            font-size: 11px;
            cursor: pointer;
        }
        .ah-add-btn:hover { background: #15803d; }

        /* Import/Export */
        .ah-import-export {
            display: flex;
            gap: 8px;
            margin-top: 16px;
            padding-top: 16px;
            border-top: 1px solid var(--ah-border);
            flex-wrap: wrap;
        }
        .ah-import-export button {
            padding: 6px 12px;
            background: var(--ah-bg-secondary);
            border: 1px solid var(--ah-input-border);
            border-radius: 4px;
            color: var(--ah-text-secondary);
            font-size: 11px;
            cursor: pointer;
        }
        .ah-import-export button:hover {
            background: var(--ah-bg-elevated);
            color: var(--ah-text-primary);
        }
        .ah-import-export .ah-reset-btn {
            margin-left: auto;
            background: #7f1d1d;
            border-color: #7f1d1d;
            color: #fca5a5;
        }
        .ah-import-export .ah-reset-btn:hover {
            background: #991b1b;
        }

        /* Theme selector */
        .ah-theme-row {
            display: flex;
            gap: 8px;
        }
        .ah-theme-btn {
            padding: 6px 14px;
            background: var(--ah-bg-tertiary);
            border: 1px solid var(--ah-input-border);
            border-radius: 4px;
            color: var(--ah-text-secondary);
            font-size: 11px;
            cursor: pointer;
            transition: all 0.15s;
        }
        .ah-theme-btn:hover {
            background: var(--ah-bg-elevated);
            color: var(--ah-text-primary);
        }
        .ah-theme-btn.active {
            background: var(--ah-btn-primary-bg);
            color: var(--ah-btn-primary-text);
            border-color: var(--ah-btn-primary-bg);
        }

        /* Similar Auctions and API settings */
        .ah-tabs { flex-wrap: wrap; flex-shrink: 0; }
        @media (max-width: 767px), (pointer: coarse) {
            .ah-tab { flex: 1 1 auto; padding: 9px 6px; font-size: 11px; }
        }
        .ah-similar-toolbar {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 6px 12px;
            padding: 8px 16px;
            border-bottom: 1px solid var(--ah-border);
            color: var(--ah-text-muted);
            font-size: 11px;
            flex-shrink: 0;
        }
        .ah-similar-toolbar p { margin: 0; line-height: 1.4; }
        .ah-similar-toolbar a, .ah-similar-link {
            color: var(--ah-link);
            text-decoration: none;
        }
        .ah-similar-toolbar a:hover, .ah-similar-link:hover { text-decoration: underline; }
        .ah-similar-status-row {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            width: 100%;
        }
        .ah-similar-status-row span { flex: 1; min-width: 0; }
        .ah-similar-item .ah-item-right { flex-shrink: 0; margin-left: 8px; }
        .ah-similar-item .ah-item-left { min-width: 0; overflow-wrap: anywhere; }
        .ah-similar-item .ah-date { line-height: 1.4; }
        .ah-similar-item .ah-similar-link { display: inline-block; margin-top: 5px; font-size: 11px; }
        .ah-similar-item[data-rarity="yellow"] { border-left: 3px solid #b9b441; }
        .ah-similar-item[data-rarity="orange"] { border-left: 3px solid #c48632; }
        .ah-similar-item[data-rarity="red"] { border-left: 3px solid #b94747; }
        .ah-similar-warning { padding: 10px; color: var(--ah-error); font-size: 11px; overflow-wrap: anywhere; }
        #ah-similar-footer { gap: 8px; flex-wrap: wrap; flex-shrink: 0; }
        #ah-similar-footer .ah-nav { margin-left: auto; }
        .ah-similar-bid-label { color: var(--ah-text-muted); font-size: 10px; margin: 0 0 2px; }
        .ah-highlight-auction { outline: 3px solid #e1ab38 !important; outline-offset: -3px; }
        .ah-api-key-row { flex-wrap: wrap; }
        .ah-api-key-row input[type="text"] {
            flex: 1 1 150px;
            min-width: 0;
            padding: 6px 8px;
            background: var(--ah-input-bg);
            border: 1px solid var(--ah-input-border);
            border-radius: 4px;
            color: var(--ah-text-primary);
            font-size: 12px;
        }
        .ah-api-key-row input:focus { outline: none; border-color: var(--ah-input-border-focus); }
        .ah-api-help { font-size: 11px; line-height: 1.5; color: var(--ah-text-muted); margin: 6px 0 0; }
        .ah-api-help[data-error="true"] { color: var(--ah-error); }

        /* Version-gated dialog, contained entirely inside the Price Checker. */
        #ah-modal .ah-changelog-backdrop {
            position: absolute;
            inset: 0;
            z-index: 2;
            display: flex;
            align-items: center;
            justify-content: center;
            box-sizing: border-box;
            padding: 12px;
            border-radius: inherit;
            overflow: hidden;
            background: rgba(0,0,0,0.55);
        }
        #ah-modal .ah-changelog {
            display: flex;
            flex-direction: column;
            box-sizing: border-box;
            width: 380px;
            max-width: 100%;
            max-height: 100%;
            min-width: 0;
            overflow: auto;
            padding: 20px;
            gap: 12px;
            border: 1px solid var(--ah-border-hover);
            border-radius: 8px;
            background: var(--ah-bg-primary);
            color: var(--ah-text-primary);
            box-shadow: var(--ah-shadow);
        }
        .ah-changelog > * { flex-shrink: 0; }
        .ah-changelog-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
        #ah-modal .ah-changelog h3 { font-size: 16px !important; font-weight: 600 !important; line-height: 1.4 !important; color: var(--ah-text-primary); margin: 0 !important; }
        .ah-changelog-version { font-size: 11px; color: var(--ah-text-muted); margin: 0; }
        .ah-changelog ul { margin: 0; padding: 12px 12px 12px 28px; border-radius: 5px; background: var(--ah-bg-secondary); font-size: 13px; color: var(--ah-text-primary); list-style: disc; }
        .ah-changelog li { margin: 3px 0; list-style: disc; }
        .ah-changelog .ah-search-btn { align-self: flex-end; margin-top: 2px; }

        /* Hidden file input */
        .ah-hidden { display: none; }
    `);

let state = {
	open: false,
	activeTab: "search", // 'search', 'market', 'similar', or 'settings'
	mobileFiltersExpanded: false,
	loading: false,
	error: null,
	results: [],
	hasMore: false,
	offset: 0,
	filters: {
		itemName: "",
		bonus1Id: "",
		bonus1Min: "",
		bonus1Max: "",
		bonus2Id: "",
		bonus2Min: "",
		bonus2Max: "",
		qualityMin: "",
		qualityMax: "",
		damageMin: "",
		damageMax: "",
		accuracyMin: "",
		accuracyMax: "",
	},
	// Market tab state
	marketLoading: false,
	marketError: null,
	marketResults: [],
	marketTotal: 0,
	marketOffset: 0,
	// Item type: 'weapon' or 'armor'
	itemType: "weapon",
	// Track last searched item for auto-search
	lastSearchedItem: "",
	lastMarketSearchedItem: "",
	// Empty page entry points must only search after an explicit button click.
	manualSearchOnly: false,
	searchRequestId: 0,
	marketSearchRequestId: 0,
	bonusList: [],
	bonusMap: Object.create(null),
	itemBonuses: new Map(),
	itemSpecificBonuses: new Set(),
	catalogSavedAt: 0,
};

const similarState = {
	records: new Map(),
	keyId: "",
	cacheSavedAt: 0,
	snapshot: null,
	scanning: false,
	progress: 0,
	error: "",
	requestToken: 0,
	lastFetch: 0,
	query: null,
	offset: 0,
	exactItemName: "",
};

// Torn uses CSS modules: the local class prefix is stable, but the hash after ___ changes.
function cssModuleSelector(localName, element = "") {
	return `${element}[class^="${localName}___"], ${element}[class*=" ${localName}___"]`;
}

function queryCssModule(root, localName, element = "") {
	return root.querySelector(cssModuleSelector(localName, element));
}

function queryCssModuleAll(root, localName, element = "") {
	return root.querySelectorAll(cssModuleSelector(localName, element));
}

function parseQualityText(text) {
	const match =
		text?.match(/([\d.]+)%?\s*Quality/i) ||
		text?.match(/Quality:?\s*([\d.]+)%?/i) ||
		text?.match(/([\d.]+)%/);
	return match ? parseFloat(match[1]) : null;
}

function normalizeBonusNameKey(name) {
	return name.toLowerCase().replace(/[\s-]/g, "");
}

function normalizeItemNameKey(name) {
	return (name || "")
		.replace(/^The\s+/i, "")
		.replace(/[’`]/g, "'")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}

const ITEM_BONUS_ID_OVERRIDES = {
	"spectre helmet": { imperceptible: 129 },
	"spectre body": { imperceptible: 130 },
	"spectre pants": { imperceptible: 131 },
	"spectre boots": { imperceptible: 132 },
	"spectre gloves": { imperceptible: 133 },
	"sentinel helmet": { immutable: 115 },
	"sentinel apron": { immutable: 116 },
	"sentinel pants": { immutable: 117 },
	"sentinel boots": { immutable: 118 },
	"sentinel gloves": { immutable: 119 },
	"vanguard respirator": { irrepressible: 121 },
	"vanguard body": { irrepressible: 122 },
	"vanguard pants": { irrepressible: 123 },
	"vanguard boots": { irrepressible: 124 },
	"vanguard gloves": { irrepressible: 125 },
	"marauder face mask": { imperviable: 22 },
	"marauder body": { imperviable: 97 },
	"marauder pants": { imperviable: 98 },
	"marauder boots": { imperviable: 99 },
	"marauder gloves": { imperviable: 100 },
	"delta gas mask": { invulnerable: 91 },
	"delta body": { invulnerable: 93 },
	"delta pants": { invulnerable: 94 },
	"delta boots": { invulnerable: 95 },
	"delta gloves": { invulnerable: 96 },
	"m'aol spathe": { kinetokinesis: 110 },
	"m'aol hooves": { kinetokinesis: 112 },
	"m'aol clawshields": { kinetokinesis: 113 },
	"m'aol visage": { kinetokinesis: 114 },
};

const LEGACY_BONUS_SEARCH_IDS = {
	116: [116, 115],
	117: [117, 115],
	118: [118, 115],
	119: [119, 115],
	122: [122, 121],
	123: [123, 121],
	124: [124, 121],
	125: [125, 121],
	97: [97, 22],
	98: [98, 22],
	99: [99, 22],
	100: [100, 22],
	93: [93, 91],
	94: [94, 91],
	95: [95, 91],
	96: [96, 91],
	113: [113, 112],
	114: [114, 112],
};

function resolveBonusId(bonusName, itemName = "") {
	const bonusKey = normalizeBonusNameKey(bonusName);
	const itemKey = normalizeItemNameKey(itemName);
	const specific = state.itemBonuses.get(itemKey)?.get(bonusKey);
	if (specific) return specific;
	// A new piece can share a name with an old helmet but have a different ID.
	if (itemKey && state.itemSpecificBonuses.has(bonusKey)) return undefined;
	return state.bonusMap[bonusKey];
}

function getEquivalentBonusIds(bonusId) {
	const parsedId = parseInt(bonusId);
	if (!parsedId) return [];
	return LEGACY_BONUS_SEARCH_IDS[parsedId] || [parsedId];
}

function parseBonusText(text) {
	const normalizedText = (text || "").replace(/\s+/g, " ").trim();
	if (!normalizedText) return null;

	const label = normalizedText
		.replace(/^Bonus:\s*/i, "")
		.replace(/\s+Bonus$/i, "")
		.trim();
	if (!label) return null;

	let bonusValue = null;
	let bonusName = null;

	const matchWithValue = label.match(/^([\d.]+)\s*(%|T)?\s+(.+)$/i);
	if (matchWithValue) {
		bonusValue = parseFloat(matchWithValue[1]);
		bonusName = matchWithValue[3].trim();
	} else if (!/^\d/.test(label)) {
		bonusName = label;
	}

	return bonusName ? { name: bonusName, value: bonusValue } : null;
}

function addBonusFromText(parsedBonuses, text, seenBonusLabels = null) {
	const parsed = parseBonusText(text);
	if (!parsed) return;

	const seenKey = `${parsed.name.toLowerCase()}|${parsed.value ?? ""}`;
	if (seenBonusLabels?.has(seenKey)) return;
	seenBonusLabels?.add(seenKey);

	// Keep the original name and roll until the catalog lookup has completed.
	parsedBonuses.push(parsed);
}

function getPropertyTitle(prop) {
	const titleEl =
		queryCssModule(prop, "title") || prop.querySelector('[class*="title"]');
	return titleEl?.textContent.trim() || "";
}

function getPropertyValueTexts(prop, label) {
	const texts = [];
	const valueEls = queryCssModuleAll(prop, "valueWrapper");
	for (const valueEl of valueEls) {
		texts.push(valueEl.getAttribute("aria-label") || valueEl.textContent);
	}

	const ariaEls = prop.querySelectorAll(`[aria-label*="${label}"]`);
	for (const ariaEl of ariaEls) {
		texts.push(ariaEl.getAttribute("aria-label") || ariaEl.textContent);
	}

	if (texts.length === 0) {
		const title = getPropertyTitle(prop);
		const fallback = prop.textContent.replace(title, "").trim();
		if (fallback) texts.push(fallback);
	}

	return texts;
}

function parseExpandedProperties(
	container,
	parsedBonuses,
	seenBonusLabels = new Set(),
) {
	let quality = null;
	let itemType = null;
	const properties = queryCssModuleAll(container, "propertyWrapper", "li");

	for (const prop of properties) {
		const title = getPropertyTitle(prop);

		if (/^Damage:?$/i.test(title)) {
			itemType = "weapon";
		} else if (/^Armor:?$/i.test(title)) {
			itemType = "armor";
		}

		if (/^Quality:?$/i.test(title)) {
			for (const valueText of getPropertyValueTexts(prop, "Quality")) {
				quality = quality || parseQualityText(valueText);
			}
		}

		if (/^Bonus:?$/i.test(title)) {
			for (const valueText of getPropertyValueTexts(prop, "Bonus")) {
				addBonusFromText(parsedBonuses, valueText, seenBonusLabels);
			}
		}
	}

	return { quality, itemType };
}

// Check if we're on a PC (not mobile/touch device)
function isPC() {
	return window.matchMedia("(min-width: 768px) and (pointer: fine)").matches;
}

// Drag state
let isDragging = false;
let dragOffsetX = 0;
let dragOffsetY = 0;

const MODAL_VIEWPORT_MARGIN = 8;

// Position management
const positionManager = {
	load() {
		try {
			const stored = localStorage.getItem(CONFIG.POSITION_KEY);
			return stored ? JSON.parse(stored) : null;
		} catch {
			return null;
		}
	},
	save(pos) {
		try {
			localStorage.setItem(CONFIG.POSITION_KEY, JSON.stringify(pos));
		} catch {
			/* ignore */
		}
	},
	clear() {
		localStorage.removeItem(CONFIG.POSITION_KEY);
	},
};

function hasPixelPosition(pos) {
	const px = /^-?\d+(?:\.\d+)?px$/;
	return Boolean(pos && px.test(pos.top || "") && px.test(pos.left || ""));
}

function constrainModalToViewport(modal) {
	if (!modal || !state.open) return;
	// A desktop modal may still have absolute pixel offsets after narrowing the window.
	if (!isPC()) {
		if (modal.style.transform === "none") {
			modal.style.width = modal.style.height = "";
			modal.style.transform = "translate(-50%, -50%)";
			modal.style.top = modal.style.left = "50%";
		}
		return;
	}

	const margin = MODAL_VIEWPORT_MARGIN;
	let rect = modal.getBoundingClientRect();
	if (!rect.width || !rect.height) return;

	// Convert centered/transformed positioning to concrete viewport pixels.
	// This also migrates old saved geometry away from percentage positions.
	if (modal.style.transform && modal.style.transform !== "none") {
		modal.style.transform = "none";
		modal.style.left = `${Math.round(rect.left)}px`;
		modal.style.top = `${Math.round(rect.top)}px`;
		rect = modal.getBoundingClientRect();
	}

	const maxWidth = Math.max(1, window.innerWidth - margin * 2);
	const maxHeight = Math.max(1, window.innerHeight - margin * 2);

	// A saved size from a larger monitor must never make an edge unreachable.
	if (rect.width > maxWidth) modal.style.width = `${Math.floor(maxWidth)}px`;
	if (rect.height > maxHeight)
		modal.style.height = `${Math.floor(maxHeight)}px`;

	rect = modal.getBoundingClientRect();

	const maxLeft = Math.max(margin, window.innerWidth - margin - rect.width);
	const maxTop = Math.max(margin, window.innerHeight - margin - rect.height);
	const left = Math.min(Math.max(rect.left, margin), maxLeft);
	const top = Math.min(Math.max(rect.top, margin), maxTop);

	modal.style.left = `${Math.round(left)}px`;
	modal.style.top = `${Math.round(top)}px`;
}

function createModal() {
	const overlay = document.createElement("div");
	overlay.id = "ah-overlay";
	overlay.className = "ah-overlay";
	// No click handler - modal only closes via X button

	const modal = document.createElement("div");
	modal.id = "ah-modal";
	modal.className = "ah-modal";

	// Keep tab content separate from transient modal-local overlays.
	const content = document.createElement("div");
	content.id = "ah-modal-content";
	modal.appendChild(content);

	document.body.appendChild(overlay);
	document.body.appendChild(modal);

	// Apply saved theme
	applyTheme(settingsManager.getTheme());

	// Listen for system theme changes (when theme is set to 'system')
	window
		.matchMedia("(prefers-color-scheme: light)")
		.addEventListener("change", () => {
			if (settingsManager.getTheme() === "system") {
				applyTheme("system");
			}
		});

	// Set up drag handlers for PC only
	if (isPC()) {
		setupDragHandlers(modal);
	}
}

function saveModalPosition(modal) {
	if (!modal || !state.open) return;
	const rect = modal.getBoundingClientRect();
	if (!rect.width || !rect.height) return;

	// Save the actual on-screen border-box geometry, not CSS percentages or
	// offsetWidth/offsetHeight. That prevents a border-sized growth on reopen.
	positionManager.save({
		top: `${Math.round(rect.top)}px`,
		left: `${Math.round(rect.left)}px`,
		width: Math.round(rect.width),
		height: Math.round(rect.height),
	});
}

function setupDragHandlers(modal) {
	document.addEventListener("mousedown", (e) => {
		const header = e.target.closest(".ah-header");
		if (!header || !state.open) return;
		// Don't drag if clicking an action in the header.
		if (e.target.closest(".ah-header-actions")) return;

		isDragging = true;
		modal.classList.add("dragging");

		// If modal still has transform, convert to absolute positioning
		const rect = modal.getBoundingClientRect();
		if (modal.style.transform && modal.style.transform !== "none") {
			modal.style.transform = "none";
			modal.style.top = rect.top + "px";
			modal.style.left = rect.left + "px";
		}

		dragOffsetX = e.clientX - rect.left;
		dragOffsetY = e.clientY - rect.top;
	});

	document.addEventListener("mousemove", (e) => {
		if (!isDragging) return;

		const newX = e.clientX - dragOffsetX;
		const newY = e.clientY - dragOffsetY;

		// Keep the whole modal visible, including its resize corner.
		const margin = MODAL_VIEWPORT_MARGIN;
		const maxX = Math.max(
			margin,
			window.innerWidth - margin - modal.offsetWidth,
		);
		const maxY = Math.max(
			margin,
			window.innerHeight - margin - modal.offsetHeight,
		);

		modal.style.left = Math.max(margin, Math.min(newX, maxX)) + "px";
		modal.style.top = Math.max(margin, Math.min(newY, maxY)) + "px";
	});

	document.addEventListener("mouseup", () => {
		if (isDragging) {
			isDragging = false;
			modal.classList.remove("dragging");
			// Save position after drag ends
			saveModalPosition(modal);
		}
	});

	// Keep native resizing inside the current viewport and save only the
	// corrected geometry. requestAnimationFrame avoids ResizeObserver churn.
	let geometryFrame = null;
	const syncGeometry = () => {
		if (!state.open || isDragging || geometryFrame !== null) return;
		geometryFrame = requestAnimationFrame(() => {
			geometryFrame = null;
			constrainModalToViewport(modal);
			saveModalPosition(modal);
		});
	};

	const resizeObserver = new ResizeObserver(syncGeometry);
	resizeObserver.observe(modal);
	window.addEventListener("resize", syncGeometry);
}

let searchRetryAt = 0;

function searchApiRequest(body) {
	return new Promise((resolve, reject) => {
		const remaining = Math.ceil((searchRetryAt - Date.now()) / 1000);
		if (remaining > 0) {
			reject(
				new Error(`Please wait ${remaining} seconds before searching again.`),
			);
			return;
		}

		GM_xmlhttpRequest({
			method: "POST",
			url: CONFIG.SEARCH_API,
			headers: {
				"Content-Type": "application/json",
			},
			data: body ? JSON.stringify(body) : undefined,
			timeout: 15000,
			onload: function (response) {
				try {
					const data = JSON.parse(response.responseText);
					if (response.status >= 200 && response.status < 300) {
						resolve(data);
					} else {
						const retryAfter = Number(data.retry_after);
						if (
							(response.status === 429 || response.status === 503) &&
							Number.isFinite(retryAfter) &&
							retryAfter > 0
						) {
							const seconds = Math.min(Math.ceil(retryAfter), 86400);
							searchRetryAt = Date.now() + seconds * 1000;
							reject(
								new Error(
									`${data.error || "Search is busy."} Retry in ${seconds} seconds.`,
								),
							);
						} else {
							reject(new Error(data.error || "API error"));
						}
					}
				} catch (e) {
					reject(new Error("Parse error"));
				}
			},
			onerror: () => reject(new Error("Network error")),
			ontimeout: () => reject(new Error("Request timeout")),
		});
	});
}

const BONUS_DATA = [
	{ id: 50, title: "Achilles" },
	{ id: 72, title: "Assassinate" },
	{ id: 52, title: "Backstab" },
	{ id: 54, title: "Berserk" },
	{ id: 57, title: "Bleed" },
	{ id: 33, title: "Blindfire" },
	{ id: 51, title: "Blindside" },
	{ id: 85, title: "Bloodlust" },
	{ id: 67, title: "Comeback" },
	{ id: 55, title: "Conserve" },
	{ id: 45, title: "Cripple" },
	{ id: 49, title: "Crusher" },
	{ id: 47, title: "Cupid" },
	{ id: 63, title: "Deadeye" },
	{ id: 62, title: "Deadly" },
	{ id: 36, title: "Demoralize" },
	{ id: 86, title: "Disarm" },
	{ id: 105, title: "Double Tap" },
	{ id: 74, title: "Double-edged" },
	{ id: 87, title: "Empower" },
	{ id: 56, title: "Eviscerate" },
	{ id: 75, title: "Execute" },
	{ id: 1, title: "Expose" },
	{ id: 82, title: "Finale" },
	{ id: 79, title: "Focus" },
	{ id: 38, title: "Freeze" },
	{ id: 80, title: "Frenzy" },
	{ id: 64, title: "Fury" },
	{ id: 53, title: "Grace" },
	{ id: 34, title: "Hazardous" },
	{ id: 83, title: "Home run" },
	{ id: 115, title: "Immutable", label: "Immutable (Helmet)" },
	{
		id: 26,
		title: "Impassable",
		items: ["EOD Helmet", "EOD Apron", "EOD Pants", "EOD Boots", "EOD Gloves"],
	},
	{
		id: 17,
		title: "Impenetrable",
		items: [
			"Assault Helmet",
			"Assault Body",
			"Assault Pants",
			"Assault Boots",
			"Assault Gloves",
		],
	},
	{ id: 129, title: "Imperceptible", label: "Imperceptible (Helmet)" },
	{ id: 22, title: "Imperviable", label: "Imperviable (Face Mask)" },
	{
		id: 15,
		title: "Impregnable",
		items: [
			"Riot Helmet",
			"Riot Body",
			"Riot Pants",
			"Riot Boots",
			"Riot Gloves",
		],
	},
	{
		id: 92,
		title: "Insurmountable",
		items: [
			"Dune Helmet",
			"Dune Vest",
			"Dune Pants",
			"Dune Boots",
			"Dune Gloves",
		],
	},
	{ id: 91, title: "Invulnerable", label: "Invulnerable (Gas Mask)" },
	{ id: 102, title: "Irradiate" },
	{ id: 121, title: "Irrepressible", label: "Irrepressible (Respirator)" },
	{ id: 112, title: "Kinetokinesis", label: "Kinetokinesis (Hooves)" },
	{ id: 89, title: "Lacerate" },
	{ id: 61, title: "Motivation" },
	{ id: 59, title: "Paralyze" },
	{ id: 84, title: "Parry" },
	{ id: 101, title: "Penetrate" },
	{ id: 21, title: "Plunder" },
	{ id: 68, title: "Powerful" },
	{ id: 14, title: "Proficience" },
	{ id: 66, title: "Puncture" },
	{ id: 88, title: "Quicken" },
	{ id: 90, title: "Radiation Protection" },
	{ id: 65, title: "Rage" },
	{ id: 41, title: "Revitalize" },
	{ id: 43, title: "Roshambo" },
	{ id: 120, title: "Shock" },
	{ id: 44, title: "Slow" },
	{ id: 104, title: "Smash" },
	{ id: 73, title: "Smurf" },
	{ id: 71, title: "Specialist" },
	{ id: 35, title: "Spray" },
	{ id: 37, title: "Storage" },
	{ id: 20, title: "Stricken" },
	{ id: 58, title: "Stun" },
	{ id: 60, title: "Suppress" },
	{ id: 78, title: "Sure Shot" },
	{ id: 48, title: "Throttle" },
	{ id: 103, title: "Toxin" },
	{ id: 81, title: "Warlord" },
	{ id: 46, title: "Weaken" },
	{ id: 76, title: "Wind-up" },
	{ id: 42, title: "Wither" },
];

const BONUS_ID_ALIASES = [
	{ id: 130, title: "Imperceptible", label: "Imperceptible (Body)" },
	{ id: 131, title: "Imperceptible", label: "Imperceptible (Pants)" },
	{ id: 132, title: "Imperceptible", label: "Imperceptible (Boots)" },
	{ id: 133, title: "Imperceptible", label: "Imperceptible (Gloves)" },
	{ id: 116, title: "Immutable", label: "Immutable (Apron)" },
	{ id: 117, title: "Immutable", label: "Immutable (Pants)" },
	{ id: 118, title: "Immutable", label: "Immutable (Boots)" },
	{ id: 119, title: "Immutable", label: "Immutable (Gloves)" },
	{ id: 97, title: "Imperviable", label: "Imperviable (Body)" },
	{ id: 98, title: "Imperviable", label: "Imperviable (Pants)" },
	{ id: 99, title: "Imperviable", label: "Imperviable (Boots)" },
	{ id: 100, title: "Imperviable", label: "Imperviable (Gloves)" },
	{ id: 122, title: "Irrepressible", label: "Irrepressible (Body)" },
	{ id: 123, title: "Irrepressible", label: "Irrepressible (Pants)" },
	{ id: 124, title: "Irrepressible", label: "Irrepressible (Boots)" },
	{ id: 125, title: "Irrepressible", label: "Irrepressible (Gloves)" },
	{ id: 93, title: "Invulnerable", label: "Invulnerable (Body)" },
	{ id: 94, title: "Invulnerable", label: "Invulnerable (Pants)" },
	{ id: 95, title: "Invulnerable", label: "Invulnerable (Boots)" },
	{ id: 96, title: "Invulnerable", label: "Invulnerable (Gloves)" },
	{ id: 110, title: "Kinetokinesis", label: "Kinetokinesis (Spathe)" },
	{ id: 113, title: "Kinetokinesis", label: "Kinetokinesis (Clawshields)" },
	{ id: 114, title: "Kinetokinesis", label: "Kinetokinesis (Visage)" },
];

function validBonusCatalog(data) {
	const positiveId = (id) => Number.isSafeInteger(id) && id > 0;
	const validName = (name) =>
		typeof name === "string" && name.trim() && name.length <= 150;
	const entries = data?.itembonuses;
	return (
		Array.isArray(entries) &&
		entries.length > 0 &&
		entries.length <= 5000 &&
		data.itemNames &&
		typeof data.itemNames === "object" &&
		!Array.isArray(data.itemNames) &&
		Object.values(data.itemNames).every(validName) &&
		entries.every(
			(b) =>
				positiveId(b?.id) &&
				validName(b.name) &&
				Array.isArray(b.items) &&
				b.items.every(positiveId),
		) &&
		new Set(entries.map((b) => b.id)).size === entries.length
	);
}

function loadBonuses(catalog = null) {
	const byId = new Map(
		[...BONUS_DATA, ...BONUS_ID_ALIASES].map((b) => [b.id, { ...b }]),
	);
	const itemBonuses = new Map();
	const itemSpecific = new Set();
	const mapItem = (name, key, id) => {
		const item = normalizeItemNameKey(name);
		if (!itemBonuses.has(item)) itemBonuses.set(item, new Map());
		itemBonuses.get(item).set(key, id);
	};
	for (const [item, overrides] of Object.entries(ITEM_BONUS_ID_OVERRIDES)) {
		for (const [key, id] of Object.entries(overrides)) mapItem(item, key, id);
	}
	for (const b of BONUS_DATA) {
		if (!b.items) continue;
		const key = normalizeBonusNameKey(b.title);
		itemSpecific.add(key);
		for (const name of b.items) mapItem(name, key, b.id);
	}
	for (const b of catalog?.itembonuses || []) {
		const title = b.name.trim();
		const names = b.items.map((id) => catalog.itemNames[id]).filter(Boolean);
		const key = normalizeBonusNameKey(title);
		if (b.type === "Armor" && b.items.length) itemSpecific.add(key);
		for (const name of names) mapItem(name, key, b.id);
		const old = byId.get(b.id);
		byId.set(b.id, {
			id: b.id,
			title,
			label: old?.title === title ? old.label : null,
			item: names[0],
		});
	}

	const map = Object.create(null);
	const shared = new Set();
	for (const b of byId.values()) {
		const key = normalizeBonusNameKey(b.title);
		map[b.id] = b.title;
		if (map[key]) shared.add(key);
		else map[key] = b.id;
	}
	const list = [...byId.values()];
	for (const b of list) {
		if (!b.label && shared.has(normalizeBonusNameKey(b.title))) {
			b.label = b.title + " (" + (b.item || "#" + b.id) + ")";
		}
	}
	state.bonusList = list.sort((a, b) =>
		getBonusOptionLabel(a).localeCompare(getBonusOptionLabel(b)),
	);
	state.bonusMap = map;
	state.itemBonuses = itemBonuses;
	state.itemSpecificBonuses = new Set([...shared, ...itemSpecific]);
}

function restoreBonusCatalog() {
	try {
		const saved = GM_getValue(CONFIG.BONUS_STORE, null);
		if (saved?.savedAt > state.catalogSavedAt && validBonusCatalog(saved)) {
			loadBonuses(saved);
			state.catalogSavedAt = saved.savedAt;
			return true;
		}
	} catch {
		/* Bundled definitions still work without storage. */
	}
	return false;
}

function fetchBonusCatalog() {
	return new Promise((resolve, reject) => {
		const fail = () => reject(new Error("Bonus catalog unavailable"));
		GM_xmlhttpRequest({
			method: "GET",
			url: CONFIG.BONUS_API,
			anonymous: true,
			timeout: 6500,
			onerror: fail,
			ontimeout: fail,
			onabort: fail,
			onload(response) {
				try {
					if (response.status !== 200) return fail();
					const data = JSON.parse(response.responseText);
					if (!validBonusCatalog(data)) return fail();
					resolve(data);
				} catch {
					fail();
				}
			},
		});
	});
}

let catalogRequest = null;
let catalogRetryAt = 0;

function refreshBonusCatalog(manual = false) {
	if (catalogRequest) return catalogRequest;
	if (!manual) {
		if (restoreBonusCatalog()) return Promise.resolve("saved");
		try {
			catalogRetryAt = Math.max(
				catalogRetryAt,
				Number(GM_getValue(CONFIG.BONUS_RETRY, 0)) || 0,
			);
		} catch {
			/* Use the in-memory cooldown. */
		}
		if (Date.now() < catalogRetryAt) return Promise.resolve("cooldown");
	}

	// A new release may not have reached the next half-hourly sync yet.
	catalogRetryAt = Date.now() + 30 * 60 * 1000;
	try {
		GM_setValue(CONFIG.BONUS_RETRY, catalogRetryAt);
	} catch {
		/* In-memory only. */
	}
	catalogRequest = fetchBonusCatalog()
		.then((data) => {
			loadBonuses(data);
			const savedAt = Date.now();
			try {
				GM_setValue(CONFIG.BONUS_STORE, { ...data, savedAt });
				state.catalogSavedAt = savedAt;
				return "saved";
			} catch {
				return "memory";
			}
		})
		.catch(() => "failed")
		.finally(() => {
			catalogRequest = null;
		});
	return catalogRequest;
}

function unknownBonus(id, name, itemName) {
	if (id) return !state.bonusMap[id];
	return Boolean(name && !resolveBonusId(name, itemName));
}

function refreshBonusOptions() {
	const configured = new Set(
		Object.keys(settingsManager.get().bonuses).map(Number),
	);
	for (const id of ["ah-bonus1", "ah-bonus2", "ah-add-bonus-select"]) {
		const select = document.getElementById(id);
		if (!select) continue;
		const value = select.value;
		const choices = state.bonusList.filter(
			(b) => id !== "ah-add-bonus-select" || !configured.has(b.id),
		);
		select.replaceChildren(
			select.options[0],
			...choices.map((b) => new Option(getBonusOptionLabel(b), b.id)),
		);
		select.value = value;
	}
	document.querySelectorAll(".ah-bonus-settings-item").forEach((row) => {
		row.querySelector(".ah-bonus-name").textContent = getBonusOptionLabelById(
			Number(row.dataset.bonusId),
		);
	});
}

function bindBonusRefresh(modal) {
	const button = modal.querySelector("#ah-refresh-bonuses");
	const status = modal.querySelector("#ah-bonus-status");
	button.onclick = async () => {
		button.disabled = true;
		status.textContent = "Refreshing...";
		status.dataset.error = "false";
		const result = await refreshBonusCatalog(true);
		button.disabled = false;
		if (result === "failed") {
			status.textContent = "Refresh failed. Keeping current definitions.";
			status.dataset.error = "true";
			return;
		}
		refreshBonusOptions();
		status.textContent =
			result === "saved"
				? state.bonusList.length + " definitions available. Saved locally."
				: "Updated for this tab. Local storage unavailable.";
	};
}

function getBonusOptionLabel(bonus) {
	return bonus.label || bonus.title;
}

function getBonusOptionLabelById(id) {
	const bonus = state.bonusList.find((b) => b.id === id);
	return bonus ? getBonusOptionLabel(bonus) : getBonusName(id);
}

function formatPrice(p) {
	if (p >= 1e9) return "$" + (p / 1e9).toFixed(2) + "B";
	if (p >= 1e6) return "$" + (p / 1e6).toFixed(2) + "M";
	if (p >= 1e3) return "$" + (p / 1e3).toFixed(1) + "K";
	return "$" + p.toLocaleString();
}

function getAveragePrice(items) {
	const prices = (Array.isArray(items) ? items : [])
		.map((item) => Number(item?.price))
		.filter((price) => Number.isFinite(price) && price >= 0);

	if (!prices.length) return null;

	return prices.reduce((sum, price) => sum + price, 0) / prices.length;
}

function formatDate(ts) {
	const d = new Date(ts * 1000);
	const now = new Date();
	const diff = Math.floor((now - d) / 86400000);
	if (diff === 0) return "Today";
	if (diff === 1) return "Yesterday";
	if (diff < 7) return diff + "d ago";
	return d.toLocaleDateString("en-US", {
		month: "short",
		day: "numeric",
		year: "numeric",
	});
}

function getBonusName(id) {
	return state.bonusMap[id] || "Bonus #" + id;
}

function positiveFilterValue(value) {
	const parsed = parseFloat(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function setPositiveFilter(target, key, value) {
	const parsed = positiveFilterValue(value);
	if (parsed !== null) target[key] = parsed;
}

async function doSearch() {
	const requestId = ++state.searchRequestId;
	state.mobileFiltersExpanded = false;
	state.loading = true;
	state.error = null;
	render();

	try {
		const body = {
			limit: 20,
			offset: state.offset,
			sort_by: "timestamp",
			sort_order: "desc",
		};

		const f = state.filters;
		const marketSettings = settingsManager.getMarketSettings();

		if (f.itemName) body.item_name = f.itemName;

		// Bonus 1 with its own value range (unless disabled)
		if (f.bonus1Id) {
			const bonus1Ids = getEquivalentBonusIds(f.bonus1Id);
			body.bonus1_ids = bonus1Ids;
			if (!marketSettings.disableBonusValueFilter) {
				body.bonus1_id = parseInt(f.bonus1Id);
				if (f.bonus1Min) body.bonus1_value_min = parseFloat(f.bonus1Min);
				if (f.bonus1Max) body.bonus1_value_max = parseFloat(f.bonus1Max);
			}
		}

		// Bonus 2 with its own value range (unless disabled)
		if (f.bonus2Id) {
			const bonus2Ids = getEquivalentBonusIds(f.bonus2Id);
			body.bonus2_ids = bonus2Ids;
			if (!marketSettings.disableBonusValueFilter) {
				body.bonus2_id = parseInt(f.bonus2Id);
				if (f.bonus2Min) body.bonus2_value_min = parseFloat(f.bonus2Min);
				if (f.bonus2Max) body.bonus2_value_max = parseFloat(f.bonus2Max);
			}
		}

		// Quality range (unless disabled)
		if (!marketSettings.disableQualityFilter) {
			if (f.qualityMin) body.quality_min = parseFloat(f.qualityMin);
			if (f.qualityMax) body.quality_max = parseFloat(f.qualityMax);
		}

		setPositiveFilter(body, "damage_min", f.damageMin);
		setPositiveFilter(body, "damage_max", f.damageMax);
		setPositiveFilter(body, "accuracy_min", f.accuracyMin);
		setPositiveFilter(body, "accuracy_max", f.accuracyMax);

		// Check client-side cache first
		const cacheKey = JSON.stringify(body);
		const cached = searchCache.get(cacheKey);
		if (cached) {
			state.results = cached.auctions || [];
			state.hasMore = Boolean(cached.has_more);
		} else {
			const data = await searchApiRequest(body);
			if (requestId !== state.searchRequestId) return;
			state.results = data.auctions || [];
			state.hasMore = Boolean(data.has_more);
			searchCache.set(cacheKey, data);
		}
		if (
			state.results.some(
				(a) =>
					a.bonus_ids?.some((id) => unknownBonus(id)) ||
					a.bonus_values?.some((b) => unknownBonus(b.bonus_id)),
			)
		) {
			await refreshBonusCatalog();
		}
	} catch (e) {
		if (requestId !== state.searchRequestId) return;
		console.error("[AH] Search error:", e);
		state.error = e.message;
		state.results = [];
		state.hasMore = false;
	}

	if (requestId !== state.searchRequestId) return;

	state.loading = false;
	state.lastSearchedItem = state.filters.itemName;
	if (state.activeTab === "search") render();
}

// Helper to make market API request
function marketApiRequest(url) {
	return new Promise((resolve, reject) => {
		GM_xmlhttpRequest({
			method: "GET",
			url: url,
			timeout: 15000,
			onload: function (response) {
				try {
					if (response.status >= 200 && response.status < 300) {
						resolve(JSON.parse(response.responseText));
					} else {
						reject(new Error(`API error: ${response.status}`));
					}
				} catch (e) {
					reject(new Error("Parse error"));
				}
			},
			onerror: () => reject(new Error("Network error")),
			ontimeout: () => reject(new Error("Request timeout")),
		});
	});
}

// Build market search params (without tab - that's added separately)
function buildMarketParams() {
	const f = state.filters;
	const marketSettings = settingsManager.getMarketSettings();
	const params = new URLSearchParams();

	// Item name filter: weaponName for weapons, armorPiece for armor
	if (f.itemName) {
		if (state.itemType === "armor") {
			params.set("armorPiece", f.itemName);
		} else {
			params.set("weaponName", f.itemName);
		}
	}

	// Bonus 1 (name, not ID)
	if (f.bonus1Id) {
		const bonusName = state.bonusMap[f.bonus1Id];
		if (bonusName) params.set("bonus1", bonusName);

		// Bonus value range (unless disabled)
		if (!marketSettings.disableBonusValueFilter) {
			if (f.bonus1Min) params.set("minBonus1Value", f.bonus1Min);
			if (f.bonus1Max) params.set("maxBonus1Value", f.bonus1Max);
		}
	}

	// Bonus 2 (name, not ID)
	if (f.bonus2Id) {
		const bonusName = state.bonusMap[f.bonus2Id];
		if (bonusName) params.set("bonus2", bonusName);

		// Bonus value range (unless disabled)
		if (!marketSettings.disableBonusValueFilter) {
			if (f.bonus2Min) params.set("minBonus2Value", f.bonus2Min);
			if (f.bonus2Max) params.set("maxBonus2Value", f.bonus2Max);
		}
	}

	// Quality range (unless disabled)
	if (!marketSettings.disableQualityFilter) {
		if (f.qualityMin) params.set("minQuality", f.qualityMin);
		if (f.qualityMax) params.set("maxQuality", f.qualityMax);
	}

	if (state.itemType !== "armor") {
		const statParams = {};
		setPositiveFilter(statParams, "minDamage", f.damageMin);
		setPositiveFilter(statParams, "maxDamage", f.damageMax);
		setPositiveFilter(statParams, "minAccuracy", f.accuracyMin);
		setPositiveFilter(statParams, "maxAccuracy", f.accuracyMax);
		Object.entries(statParams).forEach(([key, value]) =>
			params.set(key, value),
		);
	}

	// Sort by price ascending
	params.set("sortField", "price");
	params.set("sortDirection", "asc");
	params.set("limit", "20");
	params.set("offset", state.marketOffset.toString());

	return params;
}

async function doMarketSearch() {
	const requestId = ++state.marketSearchRequestId;
	state.mobileFiltersExpanded = false;
	state.marketLoading = true;
	state.marketError = null;
	render();

	try {
		const params = buildMarketParams();

		// Use detected item type (weapon or armor)
		const tab = state.itemType === "armor" ? "armor" : "weapons";
		params.set("tab", tab);

		const url = `${CONFIG.WEAV3R_API}?${params.toString()}`;

		const data = await marketApiRequest(url);
		if (requestId !== state.marketSearchRequestId) return;
		state.marketResults = data.weapons || [];
		state.marketTotal = data.total_count || 0;
		if (
			state.marketResults.some((item) =>
				Object.values(item.bonuses || {}).some((b) =>
					unknownBonus(null, b?.bonus, item.itemName),
				),
			)
		) {
			await refreshBonusCatalog();
		}
	} catch (e) {
		if (requestId !== state.marketSearchRequestId) return;
		console.error("[AH] Market search error:", e);
		state.marketError = e.message;
		state.marketResults = [];
		state.marketTotal = 0;
	}

	if (requestId !== state.marketSearchRequestId) return;

	state.marketLoading = false;
	state.lastMarketSearchedItem = state.filters.itemName;
	if (state.activeTab === "market") render();
}

// Ongoing-auction API, pagination and bounds matching adapted from the
// author's Torn Auction Finder (v1.2.0). No separate script is required.
function escapeSimilarHtml(value) {
	return String(value ?? "").replace(
		/[&<>"']/g,
		(ch) =>
			({
				"&": "&amp;",
				"<": "&lt;",
				">": "&gt;",
				'"': "&quot;",
				"'": "&#39;",
			})[ch],
	);
}

function getSimilarApiKey() {
	return String(GM_getValue(SIMILAR.KEY_STORE, "") || "").trim();
}

function similarKeyId(key) {
	let hash = 2166136261;
	for (let i = 0; i < key.length; i++) {
		hash ^= key.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return `${key.length}:${(hash >>> 0).toString(16)}`;
}

function clearSimilarSnapshot() {
	similarState.requestToken++;
	similarState.records = new Map();
	similarState.cacheSavedAt = 0;
	similarState.snapshot = null;
	similarState.keyId = "";
	similarState.scanning = false;
	similarState.progress = 0;
	similarState.error = "";
	similarState.offset = 0;
}

function setSimilarApiKey(key) {
	if (key === getSimilarApiKey()) return;
	if (key) GM_setValue(SIMILAR.KEY_STORE, key);
	else GM_deleteValue(SIMILAR.KEY_STORE);
	GM_deleteValue(SIMILAR.CACHE_STORE);
	clearSimilarSnapshot();
}

function bindSimilarKeySettings() {
	const input = document.getElementById("ah-public-api-token");
	const save = document.getElementById("ah-save-api-key");
	const forget = document.getElementById("ah-forget-api-key");
	const status = document.getElementById("ah-api-key-status");
	save.onclick = () => {
		const key = input.value.trim();
		if (!/^[A-Za-z0-9]{16}$/.test(key)) {
			status.dataset.error = "true";
			status.textContent = "Enter a valid 16-character Torn public API key.";
			input.focus();
			return;
		}
		try {
			setSimilarApiKey(key);
			render();
			const message = document.getElementById("ah-api-key-status");
			message.textContent =
				"Key saved. Open Similar Auctions to search. The key is not included in settings exports.";
		} catch {
			status.dataset.error = "true";
			status.textContent = "Could not save the API key in userscript storage.";
		}
	};
	input.onkeydown = (e) => {
		if (e.key === "Enter") {
			e.preventDefault();
			save.click();
		}
	};
	forget.onclick = () => {
		setSimilarApiKey("");
		render();
	};
}

function validatedSimilarUrl(rawUrl) {
	const u = new URL(rawUrl, SIMILAR.API_BASE);
	if (
		u.origin !== SIMILAR.API_BASE ||
		u.pathname !== SIMILAR.API_PATH ||
		u.username ||
		u.password ||
		(u.searchParams.has("cat") && u.searchParams.get("cat") !== "ongoing")
	) {
		throw new Error("Unexpected pagination URL from the Torn API.");
	}
	u.searchParams.set("cat", "ongoing");
	u.searchParams.delete("key");
	u.hash = "";
	u.searchParams.sort();
	return u.toString();
}

function requestSimilarAuctions(url, key) {
	return new Promise((resolve, reject) => {
		GM_xmlhttpRequest({
			method: "GET",
			url: validatedSimilarUrl(url),
			timeout: 22000,
			anonymous: true,
			redirect: "error",
			headers: { Authorization: `ApiKey ${key}`, Accept: "application/json" },
			onload: (res) => {
				let data;
				try {
					data = JSON.parse(res.responseText);
				} catch {
					reject(new Error(`Unexpected response (HTTP ${res.status}).`));
					return;
				}
				if (data?.error)
					reject(
						new Error(data.error.error || `Torn API error ${data.error.code}`),
					);
				else if (res.status < 200 || res.status >= 300)
					reject(new Error(`Torn API HTTP ${res.status}.`));
				else resolve(data);
			},
			onerror: () => reject(new Error("Unable to connect to the Torn API.")),
			ontimeout: () => reject(new Error("The Torn API request timed out.")),
			onabort: () => reject(new Error("The Torn API request was cancelled.")),
		});
	});
}

function isSimilarCacheFresh(savedAt) {
	return (
		Number.isFinite(savedAt) &&
		savedAt > 0 &&
		Date.now() >= savedAt &&
		Date.now() - savedAt < SIMILAR.CACHE_TTL
	);
}

function restoreSimilarSnapshot(keyId) {
	if (
		similarState.keyId === keyId &&
		isSimilarCacheFresh(similarState.cacheSavedAt)
	)
		return true;
	let cached;
	try {
		cached = GM_getValue(SIMILAR.CACHE_STORE, null);
	} catch {
		return false;
	}
	if (
		!cached ||
		cached.version !== 1 ||
		cached.keyId !== keyId ||
		!isSimilarCacheFresh(cached.savedAt) ||
		!Array.isArray(cached.auctions)
	)
		return false;
	similarState.records = new Map(
		cached.auctions
			.filter((a) => a?.item && a.id != null)
			.map((a) => [String(a.id), a]),
	);
	similarState.keyId = keyId;
	similarState.cacheSavedAt = cached.savedAt;
	similarState.snapshot = cached.snapshot ?? null;
	similarState.error = "";
	return true;
}

async function ensureSimilarSnapshot(force = false) {
	const key = getSimilarApiKey();
	const keyId = key ? similarKeyId(key) : "";
	// A key may have been changed in another Torn tab.
	if (similarState.keyId !== keyId) clearSimilarSnapshot();
	if (!key || !similarState.query) {
		renderSimilarResults();
		return;
	}
	if (similarState.scanning) {
		renderSimilarResults();
		return;
	}
	similarState.keyId = keyId;
	const restored = restoreSimilarSnapshot(keyId);
	if (!force && restored) {
		similarState.error = "";
		renderSimilarResults();
		checkSimilarBonuses();
		return;
	}

	similarState.scanning = true;
	similarState.error = "";
	similarState.progress = 0;
	const token = ++similarState.requestToken;
	const records = new Map();
	const seen = new Set();
	let next = SIMILAR.FIRST_URL;
	let pages = 0;
	let snapshot = null;
	const isCurrent = () =>
		token === similarState.requestToken && getSimilarApiKey() === key;
	renderSimilarResults();
	try {
		while (next && isCurrent()) {
			if (pages >= SIMILAR.MAX_API_PAGES)
				throw new Error("Stopped at the safety limit for API pages.");
			const url = validatedSimilarUrl(next);
			if (seen.has(url)) throw new Error("The API repeated a pagination link.");
			seen.add(url);
			const elapsed = Date.now() - similarState.lastFetch;
			if (similarState.lastFetch && elapsed < SIMILAR.REQUEST_SPACING) {
				await new Promise((resolve) =>
					setTimeout(resolve, SIMILAR.REQUEST_SPACING - elapsed),
				);
			}
			if (!isCurrent()) return;
			similarState.lastFetch = Date.now();
			const data = await requestSimilarAuctions(url, key);
			if (!isCurrent()) return;
			if (!Array.isArray(data?.auctionhouse))
				throw new Error("The auction list was missing from the response.");
			for (const a of data.auctionhouse) {
				if (a?.item && a.id != null) records.set(String(a.id), a);
			}
			pages++;
			snapshot = data.auctionhouse_timestamp ?? snapshot;
			next = data._metadata?.links?.next || null;
			similarState.progress = records.size;
			updateSimilarStatus();
		}
		if (!isCurrent()) return;
		similarState.records = records;
		checkSimilarBonuses();
		similarState.cacheSavedAt = Date.now();
		similarState.snapshot = snapshot;
		similarState.offset = 0;
		try {
			GM_setValue(SIMILAR.CACHE_STORE, {
				version: 1,
				keyId,
				savedAt: similarState.cacheSavedAt,
				snapshot,
				pages,
				auctions: [...records.values()],
			});
		} catch {
			/* Storage quota: in-memory results remain available. */
		}
	} catch (err) {
		if (isCurrent()) {
			// Do not surface the key, even if a remote error echoes it.
			similarState.error = String(err.message || err)
				.split(key)
				.join("[redacted]");
		}
	} finally {
		if (token === similarState.requestToken) {
			if (!isCurrent()) clearSimilarSnapshot();
			else {
				similarState.scanning = false;
				similarState.progress = 0;
			}
			renderSimilarResults();
		}
	}
}

async function checkSimilarBonuses() {
	for (const { item } of similarState.records.values()) {
		if (
			!Array.isArray(item?.bonuses) ||
			!item.bonuses.some((b) => unknownBonus(b?.id, b?.title, item.name))
		)
			continue;
		const result = await refreshBonusCatalog();
		if (result === "saved" || result === "memory") {
			refreshBonusOptions();
			if (state.open && state.activeTab === "similar") renderSimilarResults();
		}
		break;
	}
}

function similarFinite(value) {
	return value !== "" && value != null && Number.isFinite(Number(value));
}

function similarBounds(value, min, max) {
	if (min === "" && max === "") return true;
	if (!similarFinite(value)) return false;
	if (
		(min !== "" && !similarFinite(min)) ||
		(max !== "" && !similarFinite(max))
	)
		return false;
	return (
		(min === "" || Number(value) >= Number(min)) &&
		(max === "" || Number(value) <= Number(max))
	);
}

function buildSimilarQuery() {
	const f = state.filters;
	const m = settingsManager.getMarketSettings();
	const itemName = normalizeItemNameKey(f.itemName);
	const query = {
		itemName,
		exactName: Boolean(itemName && itemName === similarState.exactItemName),
		bonus1Id: f.bonus1Id,
		bonus2Id: f.bonus2Id,
		bonus1Min: m.disableBonusValueFilter ? "" : f.bonus1Min,
		bonus1Max: m.disableBonusValueFilter ? "" : f.bonus1Max,
		bonus2Min: m.disableBonusValueFilter ? "" : f.bonus2Min,
		bonus2Max: m.disableBonusValueFilter ? "" : f.bonus2Max,
		qualityMin: m.disableQualityFilter ? "" : f.qualityMin,
		qualityMax: m.disableQualityFilter ? "" : f.qualityMax,
		damageMin: state.itemType === "armor" ? "" : f.damageMin,
		damageMax: state.itemType === "armor" ? "" : f.damageMax,
		accuracyMin: state.itemType === "armor" ? "" : f.accuracyMin,
		accuracyMax: state.itemType === "armor" ? "" : f.accuracyMax,
	};
	return query;
}

function similarBonusPass(bonuses, itemName, id, min, max) {
	if (!id) return true; // A value range belongs to the selected bonus.
	const ids = getEquivalentBonusIds(id);
	const expectedTitle = state.bonusMap[id];
	return bonuses.some((b) => {
		const title = typeof b?.title === "string" ? b.title : "";
		// Prefer the existing item-specific armor aliases where applicable.
		const resolved = title ? resolveBonusId(title, itemName) : null;
		const directId = Number(b?.id) || 0;
		const actualId = resolved || directId;
		const sameBonus = actualId
			? ids.includes(Number(actualId))
			: Boolean(
					expectedTitle &&
					title &&
					normalizeBonusNameKey(title) === normalizeBonusNameKey(expectedTitle),
				);
		return sameBonus && similarBounds(b?.value, min, max);
	});
}

function matchesSimilarAuction(a, q) {
	const item = a.item || {},
		stats = item.stats || {};
	const name = normalizeItemNameKey(item.name);
	if (
		q.itemName &&
		(q.exactName ? name !== q.itemName : !name.includes(q.itemName))
	)
		return false;
	const bonuses = Array.isArray(item.bonuses) ? item.bonuses : [];
	// Like Auction Finder, each selected bonus can match either API slot.
	if (
		!similarBonusPass(
			bonuses,
			item.name || "",
			q.bonus1Id,
			q.bonus1Min,
			q.bonus1Max,
		)
	)
		return false;
	if (
		!similarBonusPass(
			bonuses,
			item.name || "",
			q.bonus2Id,
			q.bonus2Min,
			q.bonus2Max,
		)
	)
		return false;
	return ["quality", "damage", "accuracy"].every((stat) =>
		similarBounds(stats[stat], q[`${stat}Min`], q[`${stat}Max`]),
	);
}

function similarActiveAuctions() {
	const now = Date.now() / 1000;
	return [...similarState.records.values()]
		.filter((a) => similarFinite(a.timestamp) && Number(a.timestamp) > now)
		.sort(
			(a, b) =>
				Number(a.timestamp) - Number(b.timestamp) ||
				Number(a.id) - Number(b.id),
		);
}

function similarAuctionPositions(ordered) {
	const counts = { weapons: 0, armor: 0, items: 0 };
	const destinations = new Map();
	for (const a of ordered) {
		const type = String(a.item?.type || "")
			.toLowerCase()
			.trim();
		const tab =
			type === "weapon" ? "weapons" : type === "armor" ? "armor" : "items";
		const rank = counts[tab]++;
		const offset =
			Math.floor(rank / SIMILAR.TORN_PAGE_SIZE) * SIMILAR.TORN_PAGE_SIZE;
		destinations.set(String(a.id), {
			tab,
			offset,
			url: `https://www.torn.com/amarket.php#itemtab=${tab}${offset ? `&start=${offset}` : ""}`,
		});
	}
	return destinations;
}

function similarNavigationStore(tab, offset) {
	return `ah-similar-nav-${tab}-${offset}`;
}

function highlightSimilarAuctionTarget() {
	if (!window.location.pathname.endsWith("/amarket.php")) return;
	const params = new URLSearchParams(window.location.hash.replace(/^#/, ""));
	const tab = params.get("itemtab");
	if (!["weapons", "armor", "items"].includes(tab)) return;
	const offset = Number(params.get("start") || 0);
	if (
		!Number.isInteger(offset) ||
		offset < 0 ||
		offset % SIMILAR.TORN_PAGE_SIZE !== 0
	)
		return;
	const store = similarNavigationStore(tab, offset);
	const target = GM_getValue(store, null);
	if (!target?.id) return;
	if (Date.now() - Number(target.created) > SIMILAR.TARGET_TTL) {
		GM_deleteValue(store);
		return;
	}
	const area = document.querySelector(
		`#auction-house-tabs [data-itemtype="${tab}"]`,
	);
	if (!area || area.getAttribute("aria-hidden") === "true") return;
	const active = area.querySelector(".pagination .page-number.active");
	const activePage = Number(
		active?.getAttribute("page") || active?.textContent?.trim() || NaN,
	);
	if (activePage !== offset / SIMILAR.TORN_PAGE_SIZE + 1) return;
	const row = [...area.querySelectorAll(".items-list > li[id]")].find(
		(li) => li.id === String(target.id),
	);
	if (row) {
		row.classList.add("ah-highlight-auction");
		GM_deleteValue(store);
	}
}

function similarNumber(value) {
	return Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function similarEndTime(timestamp) {
	return new Date(Number(timestamp) * 1000).toLocaleString("en-GB", {
		day: "numeric",
		month: "short",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
		timeZone: "UTC",
	});
}

function similarAuctionCard(a, destination) {
	const item = a.item || {},
		stats = item.stats || {};
	const rarity = String(item.rarity || "").toLowerCase();
	const bonuses = Array.isArray(item.bonuses) ? item.bonuses : [];
	const bonusHtml = bonuses
		.map(
			(b) =>
				`<span class="ah-bonus" title="${escapeSimilarHtml(b.description)}">${similarFinite(b.value) ? `${similarNumber(b.value)}% ` : ""}${escapeSimilarHtml(b.title || "Bonus")}</span>`,
		)
		.join("");
	const statHtml = [
		["quality", "Quality"],
		["damage", "DMG"],
		["accuracy", "ACC"],
		["armor", "Armor"],
	]
		.filter(([key]) => similarFinite(stats[key]))
		.map(
			([key, label]) =>
				`${label}: ${similarNumber(stats[key])}${key === "quality" ? "%" : ""}`,
		)
		.join(" · ");
	const sellerId = Number(a.seller?.id);
	const sellerName = escapeSimilarHtml(a.seller?.name || "Unknown");
	const seller =
		Number.isSafeInteger(sellerId) && sellerId > 0
			? `<a href="https://www.torn.com/profiles.php?XID=${sellerId}" target="_blank" rel="noopener noreferrer">${sellerName}</a>`
			: sellerName;
	const view = destination
		? `<a class="ah-similar-link ah-similar-view" href="${escapeSimilarHtml(destination.url)}" target="_blank" rel="noopener noreferrer" data-auction-id="${escapeSimilarHtml(a.id)}" data-auction-tab="${destination.tab}" data-auction-offset="${destination.offset}" title="Open the estimated auction page. Its position may change as auctions end.">View auction ↗</a>`
		: "";
	return `
            <div class="ah-item ah-similar-item" data-rarity="${escapeSimilarHtml(rarity)}">
                <div class="ah-item-left">
                    <p class="ah-item-name">${escapeSimilarHtml(item.name || "Unknown item")}</p>
                    <p class="ah-item-meta">${statHtml}${statHtml && rarity ? " · " : ""}${escapeSimilarHtml(item.rarity || "")}</p>
                    ${bonusHtml ? `<div class="ah-item-bonuses">${bonusHtml}</div>` : ""}
                    <p class="ah-players">Seller: ${seller}</p>
                </div>
                <div class="ah-item-right">
                    <p class="ah-similar-bid-label">Current bid</p>
                    <p class="ah-price" title="${similarFinite(a.price) ? "$" + similarNumber(a.price) : ""}">${similarFinite(a.price) ? formatPrice(Number(a.price)) : "—"}</p>
                    <p class="ah-date">Ends ${similarEndTime(a.timestamp)} TCT</p>
                    ${view}
                </div>
            </div>`;
}

function updateSimilarStatus() {
	if (!state.open || state.activeTab !== "similar") return;
	const status = document.getElementById("ah-similar-status");
	const refresh = document.getElementById("ah-similar-refresh");
	if (!status || !refresh) return;
	const key = getSimilarApiKey();
	refresh.disabled = !key || !similarState.query || similarState.scanning;
	if (!key) status.textContent = "Public API key required.";
	else if (!similarState.query) status.textContent = "Ready to search.";
	else if (similarState.scanning)
		status.textContent = `Scanning auctions… ${similarState.progress.toLocaleString()} found`;
	else if (
		similarState.cacheSavedAt &&
		similarState.keyId === similarKeyId(key)
	) {
		const dataTime =
			Number(similarState.snapshot) > 0
				? Number(similarState.snapshot) * 1000
				: similarState.cacheSavedAt;
		const age = Math.max(0, Math.floor((Date.now() - dataTime) / 60000));
		status.textContent = `${similarActiveAuctions().length.toLocaleString()} ongoing auctions in snapshot · ${age}m API data age${similarState.error ? " · Refresh failed" : ""}`;
	} else
		status.textContent = similarState.error
			? "Could not load auction data."
			: "Ready to search.";
}

function renderSimilarResults() {
	if (!state.open || state.activeTab !== "similar") return;
	const results = document.getElementById("ah-similar-results");
	const footer = document.getElementById("ah-similar-footer");
	if (!results || !footer) return;
	const key = getSimilarApiKey();
	const keyMatches = key && similarState.keyId === similarKeyId(key);
	const query = similarState.query;
	const available = keyMatches && similarState.cacheSavedAt > 0;
	const active = available ? similarActiveAuctions() : [];
	const matches = query
		? active.filter((a) => matchesSimilarAuction(a, query))
		: [];
	const size = SIMILAR.PAGE_SIZE;
	similarState.offset = Math.min(
		similarState.offset,
		Math.max(0, Math.floor((matches.length - 1) / size) * size),
	);
	const rows = matches.slice(similarState.offset, similarState.offset + size);
	const warning = similarState.error
		? `<div class="ah-similar-warning">${escapeSimilarHtml(similarState.error)}${available ? " · Previous snapshot shown. Use Refresh to retry." : " · Try searching again or check your API key in Settings."}</div>`
		: "";
	let html;
	if (!key) {
		html = `<div class="ah-empty"><p>Add a public Torn API key in Settings to find ongoing auctions.</p><button type="button" class="ah-search-btn" id="ah-similar-open-settings">Open Settings</button></div>`;
	} else if (!query) {
		html =
			'<div class="ah-empty">Enter an item name, select a bonus, or set a stat range, then search for similar auctions.</div>';
	} else if (similarState.scanning && !available) {
		html =
			'<div class="ah-loading"><div class="ah-spinner"></div>Scanning ongoing auctions…</div>';
	} else if (similarState.error && !available) {
		html = `<div class="ah-error">${escapeSimilarHtml(similarState.error)}<p>Check your public API key or try searching again.</p></div>`;
	} else if (!available) {
		html = '<div class="ah-empty">Search to load ongoing auctions.</div>';
	} else if (!matches.length) {
		html =
			warning +
			'<div class="ah-empty">No similar ongoing auctions found. Try widening your filters.</div>';
	} else {
		const destinations = similarAuctionPositions(active);
		html =
			warning +
			rows
				.map((a) => similarAuctionCard(a, destinations.get(String(a.id))))
				.join("");
	}
	if (results.innerHTML !== html) results.innerHTML = html;
	footer.innerHTML = `
            <span>${available && query ? `${matches.length.toLocaleString()} matching auction${matches.length === 1 ? "" : "s"}${matches.length ? ` · Page ${Math.floor(similarState.offset / size) + 1} of ${Math.ceil(matches.length / size)}` : ""}` : "Ongoing auctions"}
            ${rows.length && getAveragePrice(rows.filter((a) => similarFinite(a.price))) !== null ? ` · Average bid shown: <strong class="ah-average-price">${formatPrice(getAveragePrice(rows.filter((a) => similarFinite(a.price))))}</strong>` : ""}</span>
            <div class="ah-nav">
                <button type="button" class="ah-nav-btn" id="ah-similar-prev" ${similarState.offset === 0 ? "disabled" : ""}>Prev</button>
                <button type="button" class="ah-nav-btn" id="ah-similar-next" ${similarState.offset + size >= matches.length ? "disabled" : ""}>Next</button>
            </div>`;
	const settingsButton = document.getElementById("ah-similar-open-settings");
	if (settingsButton)
		settingsButton.onclick = () => switchPriceCheckTab("settings");
	document.getElementById("ah-similar-prev").onclick = () => {
		similarState.offset = Math.max(0, similarState.offset - size);
		results.scrollTop = 0;
		renderSimilarResults();
	};
	document.getElementById("ah-similar-next").onclick = () => {
		similarState.offset += size;
		results.scrollTop = 0;
		renderSimilarResults();
	};
	results.querySelectorAll(".ah-similar-view").forEach((link) => {
		const remember = () => {
			const { auctionTab, auctionOffset, auctionId } = link.dataset;
			GM_setValue(similarNavigationStore(auctionTab, Number(auctionOffset)), {
				id: auctionId,
				created: Date.now(),
			});
		};
		link.onclick = remember;
		link.onauxclick = (e) => {
			if (e.button === 1) remember();
		};
	});
	updateSimilarStatus();
}

function doSimilarSearch(force = false) {
	similarState.query = buildSimilarQuery();
	similarState.offset = 0;
	state.mobileFiltersExpanded = false;
	render();
	ensureSimilarSnapshot(force);
}

function switchPriceCheckTab(newTab) {
	if (newTab === state.activeTab) return;
	captureFilterInputs();
	state.activeTab = newTab;
	render();
	if (
		!state.manualSearchOnly &&
		newTab === "market" &&
		state.marketResults.length === 0 &&
		!state.marketLoading
	) {
		doMarketSearch();
	}
	if (newTab === "similar") {
		const hasCriteria = hasManualSearchCriteria();
		const sameQuery =
			similarState.query &&
			JSON.stringify(similarState.query) ===
				JSON.stringify(buildSimilarQuery());
		if (hasCriteria && !state.manualSearchOnly && !sameQuery) doSimilarSearch();
		else if (hasCriteria && sameQuery) ensureSimilarSnapshot();
		else {
			// Empty entry points remain manual. Never show results from
			// a previous item's filters when opening a different query.
			similarState.query = null;
			similarState.offset = 0;
			renderSimilarResults();
		}
	}
}

function bindTabSwitching(modal) {
	modal.querySelectorAll(".ah-tab").forEach((tab) => {
		tab.onclick = () => switchPriceCheckTab(tab.dataset.tab);
	});
}

function renderSimilarTab(modal) {
	const f = state.filters;
	const m = settingsManager.getMarketSettings();
	const activeFilterCount = getActiveAdvancedFilterCount(
		f,
		m,
		state.itemType !== "armor",
	);
	const bonusOptions = state.bonusList
		.map(
			(b) =>
				`<option value="${b.id}">${escapeSimilarHtml(getBonusOptionLabel(b))}</option>`,
		)
		.join("");
	modal.innerHTML = `
            <div class="ah-header">
                <h3 class="ah-title">Price History</h3>
                <div class="ah-header-actions">
                    <button class="ah-close" id="ah-close" aria-label="Close">&times;</button>
                </div>
            </div>
            <div class="ah-tabs">
                <button class="ah-tab" data-tab="search">History</button>
                <button class="ah-tab" data-tab="market">Market &amp; Bazaar</button>
                <button class="ah-tab active" data-tab="similar">Similar Auctions</button>
                <button class="ah-tab" data-tab="settings">Settings</button>
            </div>
            ${marketFilterHtml(f, m, activeFilterCount, bonusOptions, "ah-do-similar-search", "Search Auctions")}
            <div class="ah-similar-toolbar">
                <p>Why stop at similar? <a href="${SIMILAR.FORUM_URL}" target="_blank" rel="noopener noreferrer">Get Auction Finder</a> and filter the entire Auction House without opening this tab.</p>
                <div class="ah-similar-status-row">
                    <span id="ah-similar-status" role="status" aria-live="polite"></span>
                    <button type="button" class="ah-nav-btn" id="ah-similar-refresh" title="Fetch a fresh auction snapshot">↻ Refresh</button>
                </div>
            </div>
            <div class="ah-results" id="ah-similar-results"></div>
            <div class="ah-footer" id="ah-similar-footer"></div>`;
	document.getElementById("ah-bonus1").value = f.bonus1Id;
	document.getElementById("ah-bonus2").value = f.bonus2Id;
	bindSearchButtonAvailability("ah-do-similar-search");
	bindMobileFilterToggle();
	bindTabSwitching(modal);
	document.getElementById("ah-close").onclick = closeModal;
	const search = () => {
		if (!hasManualSearchCriteria()) return;
		captureFilterInputs();
		doSimilarSearch();
	};
	document.getElementById("ah-do-similar-search").onclick = search;
	document.getElementById("ah-item-name").onkeydown = (e) => {
		if (e.key === "Enter") {
			e.preventDefault();
			search();
		}
	};
	document.getElementById("ah-similar-refresh").onclick = () => {
		if (!hasManualSearchCriteria()) return;
		captureFilterInputs();
		doSimilarSearch(true);
	};
	const toggleFilter = (setting, value) => {
		captureFilterInputs();
		settingsManager.setMarketSettings({ [setting]: value });
		const hadSearch = Boolean(similarState.query);
		similarState.query = null;
		similarState.offset = 0;
		render();
		if (hadSearch && hasManualSearchCriteria()) doSimilarSearch();
	};
	document.getElementById("ah-disable-bonus-value").onchange = (e) =>
		toggleFilter("disableBonusValueFilter", e.target.checked);
	document.getElementById("ah-disable-quality").onchange = (e) =>
		toggleFilter("disableQualityFilter", e.target.checked);
	renderSimilarResults();
}

function dismissChangelog(restoreFocus = true) {
	const dialog = document.getElementById("ah-changelog");
	if (!dialog) return;
	dialog.parentElement.remove();
	const content = document.getElementById("ah-modal-content");
	if (content) content.inert = false;
	if (restoreFocus && state.open) document.getElementById("ah-close")?.focus();
}

function showChangelogOnce() {
	const modal = document.getElementById("ah-modal");
	const content = document.getElementById("ah-modal-content");
	const changes = CHANGELOGS[SCRIPT_VERSION];
	if (
		!state.open ||
		!modal ||
		!content ||
		!changes?.length ||
		GM_getValue(CHANGELOG_STORE, "") === SCRIPT_VERSION ||
		document.getElementById("ah-changelog")
	)
		return;

	const backdrop = document.createElement("div");
	backdrop.className = "ah-changelog-backdrop";
	const dialog = document.createElement("div");
	dialog.id = "ah-changelog";
	dialog.className = "ah-changelog";
	dialog.setAttribute("role", "dialog");
	dialog.setAttribute("aria-labelledby", "ah-changelog-title");
	dialog.innerHTML = `
            <div class="ah-changelog-heading">
                <h3 id="ah-changelog-title">What's new?</h3>
                <button type="button" class="ah-close" id="ah-changelog-close" aria-label="Close changelog">&times;</button>
            </div>
            <p class="ah-changelog-version">TORN Auction Price Checker · v${escapeSimilarHtml(SCRIPT_VERSION)}</p>
            <ul>${changes.map((change) => `<li>${escapeSimilarHtml(change)}</li>`).join("")}</ul>
            <button type="button" class="ah-search-btn" id="ah-changelog-ok">Got it</button>`;
	dialog.querySelector("#ah-changelog-close").onclick = () =>
		dismissChangelog();
	dialog.querySelector("#ah-changelog-ok").onclick = () => dismissChangelog();
	dialog.addEventListener("keydown", (e) => {
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			dismissChangelog();
		} else if (e.key === "Tab") {
			const buttons = [...dialog.querySelectorAll("button")];
			const index = buttons.indexOf(document.activeElement);
			e.preventDefault();
			buttons[
				index < 0
					? e.shiftKey
						? buttons.length - 1
						: 0
					: (index + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length
			].focus();
		}
	});
	backdrop.appendChild(dialog);
	modal.appendChild(backdrop);
	content.inert = true;
	// Mark as seen only when actually displayed inside an opened checker.
	GM_setValue(CHANGELOG_STORE, SCRIPT_VERSION);
	dialog.querySelector("#ah-changelog-ok").focus();
}

function render() {
	const overlay = document.getElementById("ah-overlay");
	const modal = document.getElementById("ah-modal");
	const content = document.getElementById("ah-modal-content");

	overlay.className = state.open ? "ah-overlay open" : "ah-overlay";
	modal.classList.toggle("open", state.open);

	if (!state.open) return;

	if (state.activeTab === "search") {
		renderSearchTab(content);
	} else if (state.activeTab === "market") {
		renderMarketTab(content);
	} else if (state.activeTab === "similar") {
		renderSimilarTab(content);
	} else {
		renderSettingsTab(content);
	}
}

function hasManualSearchCriteria() {
	const itemName = document.getElementById("ah-item-name")?.value.trim() || "";
	const bonus1Id = document.getElementById("ah-bonus1")?.value || "";
	const bonus2Id = document.getElementById("ah-bonus2")?.value || "";
	const rangeInputIds = [
		"ah-quality-min",
		"ah-quality-max",
		"ah-damage-min",
		"ah-damage-max",
		"ah-accuracy-min",
		"ah-accuracy-max",
	];
	const hasRange = rangeInputIds.some((id) => {
		const input = document.getElementById(id);
		return (
			input && !input.disabled && positiveFilterValue(input.value) !== null
		);
	});
	return itemName.length > 2 || Boolean(bonus1Id || bonus2Id) || hasRange;
}

function bindSearchButtonAvailability(buttonId) {
	const button = document.getElementById(buttonId);
	const itemName = document.getElementById("ah-item-name");
	const bonus1 = document.getElementById("ah-bonus1");
	const bonus2 = document.getElementById("ah-bonus2");
	if (!button || !itemName || !bonus1 || !bonus2) return;

	const update = () => {
		button.disabled = !hasManualSearchCriteria();
		button.title = button.disabled
			? "Enter an item name, select a bonus, or set a stat range."
			: "";
	};
	itemName.addEventListener("input", update);
	bonus1.addEventListener("change", update);
	bonus2.addEventListener("change", update);
	modalRangeInputs().forEach((input) =>
		input.addEventListener("input", update),
	);
	update();
}

function modalRangeInputs() {
	return Array.from(
		document.querySelectorAll(
			"#ah-quality-min, #ah-quality-max, #ah-damage-min, #ah-damage-max, " +
				"#ah-accuracy-min, #ah-accuracy-max",
		),
	);
}

function captureFilterInputs() {
	const inputMap = {
		itemName: "ah-item-name",
		bonus1Id: "ah-bonus1",
		bonus1Min: "ah-bonus1-min",
		bonus1Max: "ah-bonus1-max",
		bonus2Id: "ah-bonus2",
		bonus2Min: "ah-bonus2-min",
		bonus2Max: "ah-bonus2-max",
		qualityMin: "ah-quality-min",
		qualityMax: "ah-quality-max",
		damageMin: "ah-damage-min",
		damageMax: "ah-damage-max",
		accuracyMin: "ah-accuracy-min",
		accuracyMax: "ah-accuracy-max",
	};

	Object.entries(inputMap).forEach(([filterKey, elementId]) => {
		const input = document.getElementById(elementId);
		if (input) state.filters[filterKey] = input.value;
	});
	state.filters.itemName = state.filters.itemName.trim();
}

function getActiveAdvancedFilterCount(
	filters,
	marketSettings,
	includeWeaponStats = true,
) {
	let count = 0;
	if (filters.bonus1Id) count += 1;
	if (filters.bonus2Id) count += 1;
	if (
		!marketSettings.disableQualityFilter &&
		(positiveFilterValue(filters.qualityMin) !== null ||
			positiveFilterValue(filters.qualityMax) !== null)
	) {
		count += 1;
	}
	if (
		includeWeaponStats &&
		(positiveFilterValue(filters.damageMin) !== null ||
			positiveFilterValue(filters.damageMax) !== null)
	) {
		count += 1;
	}
	if (
		includeWeaponStats &&
		(positiveFilterValue(filters.accuracyMin) !== null ||
			positiveFilterValue(filters.accuracyMax) !== null)
	) {
		count += 1;
	}
	return count;
}

function mobileFilterToggleHtml(activeCount) {
	const label = state.mobileFiltersExpanded
		? "Hide Filters"
		: `Filters${activeCount ? ` (${activeCount})` : ""}`;
	const indicator = state.mobileFiltersExpanded ? "&#9650;" : "&#9660;";
	return `
            <button type="button" class="ah-mobile-filter-toggle" id="ah-filter-toggle"
                    aria-expanded="${state.mobileFiltersExpanded}" aria-controls="ah-advanced-filters">
                <span>${label}</span>
                <span class="ah-filter-toggle-indicator" aria-hidden="true">${indicator}</span>
            </button>
        `;
}

function bindMobileFilterToggle() {
	const button = document.getElementById("ah-filter-toggle");
	if (!button) return;
	button.onclick = () => {
		captureFilterInputs();
		state.mobileFiltersExpanded = !state.mobileFiltersExpanded;
		render();
	};
}

function renderSearchTab(modal) {
	const f = state.filters;
	const marketSettings = settingsManager.getMarketSettings();
	const activeFilterCount = getActiveAdvancedFilterCount(f, marketSettings);
	const bonusOptions = state.bonusList
		.map(
			(b) =>
				`<option value="${b.id}">${escapeSimilarHtml(getBonusOptionLabel(b))}</option>`,
		)
		.join("");

	modal.innerHTML = `
            <div class="ah-header">
                <h3 class="ah-title">Price History</h3>
                <div class="ah-header-actions">
                    <button class="ah-close" id="ah-close">&times;</button>
                </div>
            </div>
            <div class="ah-tabs">
                <button class="ah-tab active" data-tab="search">History</button>
                <button class="ah-tab" data-tab="market">Market & Bazaar</button>
                <button class="ah-tab" data-tab="similar">Similar Auctions</button>
                <button class="ah-tab" data-tab="settings">Settings</button>
            </div>
            <div class="ah-filters">
                <div class="ah-filter-row">
                    <div class="ah-field wide">
                        <label>Item Name</label>
                        <input type="text" id="ah-item-name" value="${escapeSimilarHtml(f.itemName)}" placeholder="e.g. Kodachi, AK-47">
                    </div>
                    <button class="ah-search-btn" id="ah-do-search">Search</button>
                </div>
                ${mobileFilterToggleHtml(activeFilterCount)}
                <div class="ah-advanced-filters ${state.mobileFiltersExpanded ? "open" : ""}" id="ah-advanced-filters">
                <div class="ah-filter-row">
                    <div class="ah-bonus-row">
                        <div class="ah-field bonus-select">
                            <label>Bonus 1</label>
                            <select id="ah-bonus1">
                                <option value="">Any</option>
                                ${bonusOptions}
                            </select>
                        </div>
                        <div class="ah-field bonus-val">
                            <label>Min</label>
                            <input type="number" id="ah-bonus1-min" value="${f.bonus1Min}" placeholder="0" ${marketSettings.disableBonusValueFilter ? "disabled" : ""}>
                        </div>
                        <div class="ah-field bonus-val">
                            <label>Max</label>
                            <input type="number" id="ah-bonus1-max" value="${f.bonus1Max}" placeholder="200" ${marketSettings.disableBonusValueFilter ? "disabled" : ""}>
                        </div>
                    </div>
                    <div class="ah-bonus-row">
                        <div class="ah-field bonus-select">
                            <label>Bonus 2</label>
                            <select id="ah-bonus2">
                                <option value="">Any</option>
                                ${bonusOptions}
                            </select>
                        </div>
                        <div class="ah-field bonus-val">
                            <label>Min</label>
                            <input type="number" id="ah-bonus2-min" value="${f.bonus2Min}" placeholder="0" ${marketSettings.disableBonusValueFilter ? "disabled" : ""}>
                        </div>
                        <div class="ah-field bonus-val">
                            <label>Max</label>
                            <input type="number" id="ah-bonus2-max" value="${f.bonus2Max}" placeholder="200" ${marketSettings.disableBonusValueFilter ? "disabled" : ""}>
                        </div>
                    </div>
                    <div class="ah-bonus-row quality">
                        <div class="ah-field bonus-val">
                            <label>Quality</label>
                            <input type="number" id="ah-quality-min" value="${f.qualityMin}" placeholder="0" ${marketSettings.disableQualityFilter ? "disabled" : ""}>
                        </div>
                        <div class="ah-field bonus-val">
                            <label>Max</label>
                            <input type="number" id="ah-quality-max" value="${f.qualityMax}" placeholder="200" ${marketSettings.disableQualityFilter ? "disabled" : ""}>
                        </div>
                    </div>
                </div>
                <div class="ah-filter-row ah-stat-filters">
                    <div class="ah-bonus-row ah-stat-row">
                        <div class="ah-field">
                            <label>Damage Min</label>
                            <input type="number" id="ah-damage-min" value="${f.damageMin}" min="0" step="0.1" placeholder="0">
                        </div>
                        <div class="ah-field">
                            <label>Max</label>
                            <input type="number" id="ah-damage-max" value="${f.damageMax}" min="0" step="0.1" placeholder="Any">
                        </div>
                    </div>
                    <div class="ah-bonus-row ah-stat-row">
                        <div class="ah-field">
                            <label>Accuracy Min</label>
                            <input type="number" id="ah-accuracy-min" value="${f.accuracyMin}" min="0" step="0.1" placeholder="0">
                        </div>
                        <div class="ah-field">
                            <label>Max</label>
                            <input type="number" id="ah-accuracy-max" value="${f.accuracyMax}" min="0" step="0.1" placeholder="Any">
                        </div>
                    </div>
                </div>
                </div>
                <div class="ah-filter-row" style="margin-top: 4px;">
                    <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:var(--ah-text-secondary);">
                        <input type="checkbox" id="ah-disable-bonus-value" ${marketSettings.disableBonusValueFilter ? "checked" : ""}>
                        Disable bonus value filter
                    </label>
                    <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:var(--ah-text-secondary);margin-left:16px;">
                        <input type="checkbox" id="ah-disable-quality" ${marketSettings.disableQualityFilter ? "checked" : ""}>
                        Disable quality filter
                    </label>
                </div>
            </div>
            <div class="ah-results">
                ${
									state.loading
										? `
                    <div class="ah-loading"><div class="ah-spinner"></div>Searching...</div>
                `
										: state.error
											? `
                    <div class="ah-error">Error: ${state.error}</div>
                `
											: state.results.length === 0
												? `
                    <div class="ah-empty">No matching sales found</div>
                `
												: state.results
														.map((a) => {
															let bonusHtml = "";
															if (a.bonus_values && a.bonus_values.length > 0) {
																bonusHtml = a.bonus_values
																	.map(
																		(bv) =>
																			`<span class="ah-bonus">${bv.bonus_value != null ? bv.bonus_value + "%" : ""} ${escapeSimilarHtml(getBonusName(bv.bonus_id))}</span>`,
																	)
																	.join("");
															} else if (a.bonus_ids?.length) {
																bonusHtml = a.bonus_ids
																	.map(
																		(id) =>
																			`<span class="ah-bonus">${escapeSimilarHtml(getBonusName(id))}</span>`,
																	)
																	.join("");
															}
															const sellerLink = a.seller_id
																? `<a href="https://www.torn.com/profiles.php?XID=${a.seller_id}" target="_blank">${a.seller_name || a.seller_id}</a>`
																: "Unknown";
															const buyerLink = a.buyer_id
																? `<a href="https://www.torn.com/profiles.php?XID=${a.buyer_id}" target="_blank">${a.buyer_name || a.buyer_id}</a>`
																: "Unknown";
															return `
                    <div class="ah-item">
                        <div class="ah-item-left">
                            <p class="ah-item-name">${a.item_name}</p>
                            <p class="ah-item-meta">
                                Quality: ${a.stat_quality?.toFixed(1) || "?"}%
                                ${a.stat_damage ? " · DMG: " + a.stat_damage.toFixed(1) : ""}
                                ${a.stat_accuracy ? " · ACC: " + a.stat_accuracy.toFixed(1) : ""}
                                ${a.stat_armor ? " · Armor: " + a.stat_armor.toFixed(1) : ""}
                            </p>
                            ${bonusHtml ? `<div class="ah-item-bonuses">${bonusHtml}</div>` : ""}
                            <p class="ah-players">Seller: ${sellerLink} · Buyer: ${buyerLink}</p>
                        </div>
                        <div class="ah-item-right">
                            <p class="ah-price">${formatPrice(a.price)}</p>
                            <p class="ah-date">${formatDate(a.timestamp)}</p>
                        </div>
                    </div>
                `;
														})
														.join("")
								}
            </div>
            <div class="ah-footer">
                <span>
                    Page ${Math.floor(state.offset / 20) + 1}
                    ${
											state.results.length
												? ` · Average shown: <strong class="ah-average-price">${formatPrice(getAveragePrice(state.results))}</strong>`
												: ""
										}
                </span>
                <div class="ah-nav">
                    <button class="ah-nav-btn" id="ah-prev" ${state.offset === 0 || state.loading ? "disabled" : ""}>Prev</button>
                    <button class="ah-nav-btn" id="ah-next" ${!state.hasMore || state.loading ? "disabled" : ""}>Next</button>
                </div>
            </div>
        `;

	// Set select values
	const bonus1El = document.getElementById("ah-bonus1");
	const bonus2El = document.getElementById("ah-bonus2");
	if (bonus1El) bonus1El.value = f.bonus1Id;
	if (bonus2El) bonus2El.value = f.bonus2Id;
	bindSearchButtonAvailability("ah-do-search");
	bindMobileFilterToggle();

	bindTabSwitching(modal);

	// Event listeners
	document.getElementById("ah-close").onclick = closeModal;
	document.getElementById("ah-do-search").onclick = () => {
		if (!hasManualSearchCriteria()) return;
		captureFilterInputs();
		state.mobileFiltersExpanded = false;
		state.offset = 0;
		doSearch();
	};

	// Auto-search if item changed since last search
	if (
		!state.manualSearchOnly &&
		state.filters.itemName &&
		state.filters.itemName !== state.lastSearchedItem &&
		!state.loading
	) {
		state.offset = 0;
		doSearch();
	}

	// Filter toggle checkboxes
	document.getElementById("ah-disable-bonus-value").onchange = (e) => {
		captureFilterInputs();
		settingsManager.setMarketSettings({
			disableBonusValueFilter: e.target.checked,
		});
		render();
	};
	document.getElementById("ah-disable-quality").onchange = (e) => {
		captureFilterInputs();
		settingsManager.setMarketSettings({
			disableQualityFilter: e.target.checked,
		});
		render();
	};

	document.getElementById("ah-prev").onclick = () => {
		state.offset = Math.max(0, state.offset - 20);
		doSearch();
	};
	document.getElementById("ah-next").onclick = () => {
		state.offset += 20;
		doSearch();
	};
	document.getElementById("ah-item-name").onkeypress = (e) => {
		if (e.key === "Enter") document.getElementById("ah-do-search").click();
	};
}

// Market and Similar Auctions intentionally share the exact same filter UI.
function marketFilterHtml(
	f,
	marketSettings,
	activeFilterCount,
	bonusOptions,
	searchButtonId,
	searchButtonLabel,
) {
	return `
            <div class="ah-filters">
                <div class="ah-filter-row">
                    <div class="ah-field wide">
                        <label>Item Name</label>
                        <input type="text" id="ah-item-name" value="${escapeSimilarHtml(f.itemName)}" placeholder="e.g. Kodachi, AK-47">
                    </div>
                    <button class="ah-search-btn" id="${searchButtonId}">${searchButtonLabel}</button>
                </div>
                ${mobileFilterToggleHtml(activeFilterCount)}
                <div class="ah-advanced-filters ${state.mobileFiltersExpanded ? "open" : ""}" id="ah-advanced-filters">
                <div class="ah-filter-row">
                    <div class="ah-bonus-row">
                        <div class="ah-field bonus-select">
                            <label>Bonus 1</label>
                            <select id="ah-bonus1">
                                <option value="">Any</option>
                                ${bonusOptions}
                            </select>
                        </div>
                        <div class="ah-field bonus-val">
                            <label>Min</label>
                            <input type="number" id="ah-bonus1-min" value="${f.bonus1Min}" placeholder="0" ${marketSettings.disableBonusValueFilter ? "disabled" : ""}>
                        </div>
                        <div class="ah-field bonus-val">
                            <label>Max</label>
                            <input type="number" id="ah-bonus1-max" value="${f.bonus1Max}" placeholder="200" ${marketSettings.disableBonusValueFilter ? "disabled" : ""}>
                        </div>
                    </div>
                    <div class="ah-bonus-row">
                        <div class="ah-field bonus-select">
                            <label>Bonus 2</label>
                            <select id="ah-bonus2">
                                <option value="">Any</option>
                                ${bonusOptions}
                            </select>
                        </div>
                        <div class="ah-field bonus-val">
                            <label>Min</label>
                            <input type="number" id="ah-bonus2-min" value="${f.bonus2Min}" placeholder="0" ${marketSettings.disableBonusValueFilter ? "disabled" : ""}>
                        </div>
                        <div class="ah-field bonus-val">
                            <label>Max</label>
                            <input type="number" id="ah-bonus2-max" value="${f.bonus2Max}" placeholder="200" ${marketSettings.disableBonusValueFilter ? "disabled" : ""}>
                        </div>
                    </div>
                    <div class="ah-bonus-row quality">
                        <div class="ah-field bonus-val">
                            <label>Quality</label>
                            <input type="number" id="ah-quality-min" value="${f.qualityMin}" placeholder="0" ${marketSettings.disableQualityFilter ? "disabled" : ""}>
                        </div>
                        <div class="ah-field bonus-val">
                            <label>Max</label>
                            <input type="number" id="ah-quality-max" value="${f.qualityMax}" placeholder="200" ${marketSettings.disableQualityFilter ? "disabled" : ""}>
                        </div>
                    </div>
                </div>
                ${
									state.itemType !== "armor"
										? `
                <div class="ah-filter-row ah-stat-filters">
                    <div class="ah-bonus-row ah-stat-row">
                        <div class="ah-field">
                            <label>Damage Min</label>
                            <input type="number" id="ah-damage-min" value="${f.damageMin}" min="0" step="0.1" placeholder="0">
                        </div>
                        <div class="ah-field">
                            <label>Max</label>
                            <input type="number" id="ah-damage-max" value="${f.damageMax}" min="0" step="0.1" placeholder="Any">
                        </div>
                    </div>
                    <div class="ah-bonus-row ah-stat-row">
                        <div class="ah-field">
                            <label>Accuracy Min</label>
                            <input type="number" id="ah-accuracy-min" value="${f.accuracyMin}" min="0" step="0.1" placeholder="0">
                        </div>
                        <div class="ah-field">
                            <label>Max</label>
                            <input type="number" id="ah-accuracy-max" value="${f.accuracyMax}" min="0" step="0.1" placeholder="Any">
                        </div>
                    </div>
                </div>
                `
										: ""
								}
                </div>
                <div class="ah-filter-row" style="margin-top: 4px;">
                    <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:var(--ah-text-secondary);">
                        <input type="checkbox" id="ah-disable-bonus-value" ${marketSettings.disableBonusValueFilter ? "checked" : ""}>
                        Disable bonus value filter
                    </label>
                    <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:var(--ah-text-secondary);margin-left:16px;">
                        <input type="checkbox" id="ah-disable-quality" ${marketSettings.disableQualityFilter ? "checked" : ""}>
                        Disable quality filter
                    </label>
                </div>
            </div>
        `;
}

function renderMarketTab(modal) {
	const f = state.filters;
	const marketSettings = settingsManager.getMarketSettings();
	const activeFilterCount = getActiveAdvancedFilterCount(
		f,
		marketSettings,
		state.itemType !== "armor",
	);
	const bonusOptions = state.bonusList
		.map(
			(b) =>
				`<option value="${b.id}">${escapeSimilarHtml(getBonusOptionLabel(b))}</option>`,
		)
		.join("");

	// Check if we have no results and filters are enabled
	const noResultsWithFilters =
		!state.marketLoading &&
		state.marketResults.length === 0 &&
		!state.marketError &&
		(f.bonus1Id || f.qualityMin) &&
		(!marketSettings.disableBonusValueFilter ||
			!marketSettings.disableQualityFilter);

	modal.innerHTML = `
            <div class="ah-header">
                <h3 class="ah-title">Price History</h3>
                <div class="ah-header-actions">
                    <button class="ah-close" id="ah-close">&times;</button>
                </div>
            </div>
            <div class="ah-tabs">
                <button class="ah-tab" data-tab="search">History</button>
                <button class="ah-tab active" data-tab="market">Market & Bazaar</button>
                <button class="ah-tab" data-tab="similar">Similar Auctions</button>
                <button class="ah-tab" data-tab="settings">Settings</button>
            </div>
            ${marketFilterHtml(f, marketSettings, activeFilterCount, bonusOptions, "ah-do-market-search", "Search Market")}
            <div class="ah-results">
                ${
									state.marketLoading
										? `
                    <div class="ah-loading"><div class="ah-spinner"></div>Searching market...</div>
                `
										: state.marketError
											? `
                    <div class="ah-error">Error: ${state.marketError}</div>
                `
											: noResultsWithFilters
												? `
                    <div class="ah-empty">
                        <p>No similar items found on the market.</p>
                        <button class="ah-search-btn" id="ah-disable-filters-btn" style="margin-top:12px;">
                            Disable quality & bonus value filters?
                        </button>
                    </div>
                `
												: state.marketResults.length === 0
													? `
                    <div class="ah-empty">No similar items available on the item market or bazaar</div>
                `
													: state.marketResults
															.map((item) => {
																// Build bonus display
																let bonusHtml = "";
																if (item.bonuses) {
																	const bonusEntries = Object.values(
																		item.bonuses,
																	);
																	bonusHtml = bonusEntries
																		.map(
																			(b) =>
																				`<span class="ah-bonus">${b.value ? b.value + "% " : ""}${escapeSimilarHtml(b.bonus)}</span>`,
																		)
																		.join("");
																}

																// Determine if bazaar or market
																const isBazaar =
																	item.playerId || item.playerName;
																const sellerHtml = isBazaar
																	? `<a href="https://www.torn.com/bazaar.php?userId=${item.playerId}#/" target="_blank">${item.playerName || "Unknown"}'s Bazaar</a>`
																	: `<span style="color:var(--ah-text-muted);">Market Listing</span>`;

																return `
                    <div class="ah-item">
                        <div class="ah-item-left">
                            <p class="ah-item-name">${item.itemName}</p>
                            <p class="ah-item-meta">
                                Quality: ${parseFloat(item.quality).toFixed(1)}%
                                ${item.damage ? " · DMG: " + parseFloat(item.damage).toFixed(1) : ""}
                                ${item.accuracy ? " · ACC: " + parseFloat(item.accuracy).toFixed(1) : ""}
                                ${item.rarity ? " · " + item.rarity : ""}
                            </p>
                            ${bonusHtml ? `<div class="ah-item-bonuses">${bonusHtml}</div>` : ""}
                            <p class="ah-players">Listed by: ${sellerHtml}</p>
                        </div>
                        <div class="ah-item-right">
                            <p class="ah-price">${formatPrice(item.price)}</p>
                        </div>
                    </div>
                `;
															})
															.join("")
								}
            </div>
            <div class="ah-footer">
                <span>
                    ${state.marketTotal.toLocaleString()} listings found
                    ${state.marketTotal > 0 ? ` · Page ${Math.floor(state.marketOffset / 20) + 1} of ${Math.ceil(state.marketTotal / 20)}` : ""}
                    ${
											state.marketResults.length
												? ` · Average shown: <strong class="ah-average-price">${formatPrice(getAveragePrice(state.marketResults))}</strong>`
												: ""
										}
                </span>
                <div class="ah-footer-actions">
                    <a href="https://weav3r.dev/" target="_blank" style="color: var(--ah-text-muted); text-decoration: none; font-size: 12px;">Possible thanks to TornW3B</a>
                    <div class="ah-nav">
                        <button class="ah-nav-btn" id="ah-market-prev" ${state.marketOffset === 0 || state.marketLoading ? "disabled" : ""}>Prev</button>
                        <button class="ah-nav-btn" id="ah-market-next" ${state.marketOffset + 20 >= state.marketTotal || state.marketLoading ? "disabled" : ""}>Next</button>
                    </div>
                </div>
            </div>
        `;

	// Set select values
	const bonus1El = document.getElementById("ah-bonus1");
	const bonus2El = document.getElementById("ah-bonus2");
	if (bonus1El) bonus1El.value = f.bonus1Id;
	if (bonus2El) bonus2El.value = f.bonus2Id;
	bindSearchButtonAvailability("ah-do-market-search");
	bindMobileFilterToggle();

	bindTabSwitching(modal);

	// Event listeners
	document.getElementById("ah-close").onclick = closeModal;

	// Disable filters button (when no results)
	const disableFiltersBtn = document.getElementById("ah-disable-filters-btn");
	if (disableFiltersBtn) {
		disableFiltersBtn.onclick = () => {
			settingsManager.setMarketSettings({
				disableBonusValueFilter: true,
				disableQualityFilter: true,
			});
			state.marketOffset = 0;
			doMarketSearch();
		};
	}

	// Filter toggle checkboxes
	document.getElementById("ah-disable-bonus-value").onchange = (e) => {
		captureFilterInputs();
		settingsManager.setMarketSettings({
			disableBonusValueFilter: e.target.checked,
		});
		render();
	};
	document.getElementById("ah-disable-quality").onchange = (e) => {
		captureFilterInputs();
		settingsManager.setMarketSettings({
			disableQualityFilter: e.target.checked,
		});
		render();
	};

	document.getElementById("ah-do-market-search").onclick = () => {
		if (!hasManualSearchCriteria()) return;
		captureFilterInputs();
		state.mobileFiltersExpanded = false;
		state.marketOffset = 0;
		doMarketSearch();
	};

	document.getElementById("ah-market-prev").onclick = () => {
		state.marketOffset = Math.max(0, state.marketOffset - 20);
		doMarketSearch();
	};
	document.getElementById("ah-market-next").onclick = () => {
		state.marketOffset += 20;
		doMarketSearch();
	};

	document.getElementById("ah-item-name").onkeypress = (e) => {
		if (e.key === "Enter")
			document.getElementById("ah-do-market-search").click();
	};

	// Auto-search if item changed since last market search
	if (
		!state.manualSearchOnly &&
		state.filters.itemName &&
		state.filters.itemName !== state.lastMarketSearchedItem &&
		!state.marketLoading
	) {
		state.marketOffset = 0;
		doMarketSearch();
	}
}

function renderSettingsTab(modal) {
	const settings = settingsManager.get();
	const defaults = settings.defaults;
	const entryPoints = settingsManager.getEntryPointSettings();

	// Build list of configured bonuses
	const configuredBonuses = Object.keys(settings.bonuses)
		.map((id) => ({
			id: parseInt(id),
			name: getBonusOptionLabelById(parseInt(id)),
			...settings.bonuses[id],
		}))
		.sort((a, b) => a.name.localeCompare(b.name));

	// Build list of unconfigured bonuses for the dropdown
	const configuredIds = new Set(
		Object.keys(settings.bonuses).map((id) => parseInt(id)),
	);
	const availableBonuses = state.bonusList.filter(
		(b) => !configuredIds.has(b.id),
	);

	modal.innerHTML = `
            <div class="ah-header">
                <h3 class="ah-title">Price History</h3>
                <div class="ah-header-actions">
                    <button class="ah-close" id="ah-close">&times;</button>
                </div>
            </div>
            <div class="ah-tabs">
                <button class="ah-tab" data-tab="search">History</button>
                <button class="ah-tab" data-tab="market">Market & Bazaar</button>
                <button class="ah-tab" data-tab="similar">Similar Auctions</button>
                <button class="ah-tab active" data-tab="settings">Settings</button>
            </div>
            <div class="ah-settings">
                <div class="ah-settings-section">
                    <h4>Appearance</h4>
                    <div class="ah-settings-row">
                        <label>Theme</label>
                        <div class="ah-theme-row">
                            <button class="ah-theme-btn ${settings.theme === "system" ? "active" : ""}" data-theme="system">⚙️ System</button>
                            <button class="ah-theme-btn ${settings.theme === "light" ? "active" : ""}" data-theme="light">☀️ Light</button>
                            <button class="ah-theme-btn ${settings.theme === "dark" ? "active" : ""}" data-theme="dark">🌙 Dark</button>
                        </div>
                    </div>
                </div>

                <div class="ah-settings-section">
                    <h4>Bonus Definitions</h4>
                    <div class="ah-settings-row" style="flex-wrap:wrap">
                        <button type="button" class="ah-nav-btn" id="ah-refresh-bonuses">Refresh bonus definitions</button>
                        <span class="ah-api-help" style="margin:0" id="ah-bonus-status" role="status">${state.bonusList.length} definitions available</span>
                    </div>
                </div>

                <div class="ah-settings-section">
                    <h4>Similar Auctions API Key</h4>
                    <div class="ah-settings-row ah-api-key-row">
                        <label for="ah-public-api-token">Public API Key</label>
                        <input type="text" id="ah-public-api-token" name="ah-public-api-token"
                               maxlength="64" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"
                               data-lpignore="true" data-1p-ignore data-bwignore="true"
                               placeholder="${getSimilarApiKey() ? "Key saved — enter to replace" : "Your public API key"}">
                        <button type="button" class="ah-nav-btn" id="ah-save-api-key">Save key</button>
                        <button type="button" class="ah-nav-btn" id="ah-forget-api-key" ${getSimilarApiKey() ? "" : "hidden"}>Forget</button>
                    </div>
                    <p class="ah-api-help" id="ah-api-key-status" role="status">${getSimilarApiKey() ? "A public API key is saved. " : ""}Stored locally in your userscript manager; sent only to api.torn.com. Not included in exported settings. <a class="ah-similar-link" href="https://www.torn.com/preferences.php#tab=api" target="_blank" rel="noopener noreferrer">Manage Torn API keys</a>.</p>
                </div>

                <div class="ah-settings-section">
                    <h4>Default Tolerances</h4>
                    <div class="ah-settings-row">
                        <label>Bonus Value</label>
                        <input type="number" id="ah-default-bonus-tol" value="${defaults.bonusTolerance}" min="0" max="100">
                        <span class="ah-unit">± %</span>
                        <span style="color:var(--ah-text-faint);font-size:10px;margin-left:8px">(0 = exact match)</span>
                    </div>
                    <div class="ah-settings-row">
                        <label>Quality</label>
                        <input type="number" id="ah-default-quality-tol" value="${defaults.qualityTolerance}" min="0" max="100" ${defaults.ignoreQuality ? "disabled" : ""}>
                        <span class="ah-unit">± %</span>
                        <input type="checkbox" id="ah-default-ignore-quality" ${defaults.ignoreQuality ? "checked" : ""}>
                        <span style="font-size:11px;color:var(--ah-text-secondary);">Any Quality</span>
                    </div>
                </div>

                <div class="ah-settings-section">
                    <h4>Always-Visible Price Check Buttons</h4>
                    <p style="font-size:10px;color:var(--ah-text-faint);margin:0 0 12px;">Open an empty price checker from these pages without starting a search.</p>
                    <div class="ah-settings-row">
                        <label for="ah-entry-profile">Profile</label>
                        <input type="checkbox" id="ah-entry-profile" ${entryPoints.profile ? "checked" : ""}>
                        <span style="font-size:11px;color:var(--ah-text-secondary);">Show on your own profile</span>
                    </div>
                    <div class="ah-settings-row">
                        <label for="ah-entry-displaycase">Display Case</label>
                        <input type="checkbox" id="ah-entry-displaycase" ${entryPoints.displayCase ? "checked" : ""}>
                        <span style="font-size:11px;color:var(--ah-text-secondary);">Show beside the page title</span>
                    </div>
                </div>

                <div class="ah-settings-section">
                    <h4>Per-Bonus Overrides</h4>
                    <p style="font-size:10px;color:var(--ah-text-faint);margin:0 0 12px;">Configure specific bonuses to use different tolerances than the defaults.</p>

                    ${
											configuredBonuses.length === 0
												? `
                        <p style="font-size:11px;color:var(--ah-text-faint);text-align:center;padding:20px;">No bonus-specific settings configured yet.</p>
                    `
												: configuredBonuses
														.map(
															(b) => `
                        <div class="ah-bonus-settings-item" data-bonus-id="${b.id}">
                            <span class="ah-bonus-name">${escapeSimilarHtml(b.name)}</span>
                            <div class="ah-field-group">
                                <span class="ah-field-label">Bonus ±</span>
                                <input type="number" class="ah-bonus-tol" value="${b.bonusTolerance ?? defaults.bonusTolerance}" min="0" max="100">
                                <span class="ah-field-label">%</span>
                            </div>
                            <div class="ah-field-group">
                                <span class="ah-field-label">Quality ±</span>
                                <input type="number" class="ah-quality-tol" value="${b.ignoreQuality ? "" : (b.qualityTolerance ?? defaults.qualityTolerance)}" min="0" max="100" ${b.ignoreQuality ? "disabled" : ""}>
                                <span class="ah-field-label">%</span>
                            </div>
                            <div class="ah-field-group">
                                <input type="checkbox" class="ah-ignore-quality" ${b.ignoreQuality ? "checked" : ""}>
                                <span class="ah-field-label">Any Quality</span>
                            </div>
                            <button class="ah-remove-btn">Remove</button>
                        </div>
                    `,
														)
														.join("")
										}

                    <div class="ah-add-bonus-row">
                        <select id="ah-add-bonus-select">
                            <option value="">Select a bonus to configure...</option>
                            ${availableBonuses.map((b) => `<option value="${b.id}">${escapeSimilarHtml(getBonusOptionLabel(b))}</option>`).join("")}
                        </select>
                        <button class="ah-add-btn" id="ah-add-bonus-btn">Add</button>
                    </div>
                </div>

                <div class="ah-import-export">
                    <button id="ah-export-btn">Export Settings</button>
                    <button id="ah-import-btn">Import Settings</button>
                    <input type="file" id="ah-import-file" class="ah-hidden" accept=".json">
                    <button class="ah-reset-btn" id="ah-reset-btn">Reset All</button>
                </div>
            </div>
        `;

	bindTabSwitching(modal);

	document.getElementById("ah-close").onclick = closeModal;

	bindSimilarKeySettings();
	bindBonusRefresh(modal);

	// Theme buttons
	modal.querySelectorAll(".ah-theme-btn").forEach((btn) => {
		btn.onclick = () => {
			settingsManager.setTheme(btn.dataset.theme);
			render(); // Re-render to update active state
		};
	});

	// Default tolerance changes
	document.getElementById("ah-default-bonus-tol").onchange = (e) => {
		settingsManager.setDefaults({
			bonusTolerance: parseInt(e.target.value) || 0,
		});
	};
	document.getElementById("ah-default-quality-tol").onchange = (e) => {
		settingsManager.setDefaults({
			qualityTolerance: parseInt(e.target.value) || 0,
		});
	};
	document.getElementById("ah-default-ignore-quality").onchange = (e) => {
		const qualityInput = document.getElementById("ah-default-quality-tol");
		qualityInput.disabled = e.target.checked;
		if (e.target.checked) qualityInput.value = "";
		settingsManager.setDefaults({ ignoreQuality: e.target.checked });
	};

	document.getElementById("ah-entry-profile").onchange = (e) => {
		settingsManager.setEntryPointSettings({ profile: e.target.checked });
		injectButtons();
	};
	document.getElementById("ah-entry-displaycase").onchange = (e) => {
		settingsManager.setEntryPointSettings({ displayCase: e.target.checked });
		injectButtons();
	};

	// Per-bonus settings
	modal.querySelectorAll(".ah-bonus-settings-item").forEach((item) => {
		const bonusId = parseInt(item.dataset.bonusId);
		const bonusTolInput = item.querySelector(".ah-bonus-tol");
		const qualityTolInput = item.querySelector(".ah-quality-tol");
		const ignoreQualityCheckbox = item.querySelector(".ah-ignore-quality");
		const removeBtn = item.querySelector(".ah-remove-btn");

		const saveSettings = () => {
			settingsManager.setBonusSettings(bonusId, {
				bonusTolerance: parseInt(bonusTolInput.value) || 0,
				qualityTolerance: parseInt(qualityTolInput.value) || 0,
				ignoreQuality: ignoreQualityCheckbox.checked,
			});
		};

		bonusTolInput.onchange = saveSettings;
		qualityTolInput.onchange = saveSettings;
		ignoreQualityCheckbox.onchange = () => {
			qualityTolInput.disabled = ignoreQualityCheckbox.checked;
			if (ignoreQualityCheckbox.checked) qualityTolInput.value = "";
			saveSettings();
		};
		removeBtn.onclick = () => {
			settingsManager.setBonusSettings(bonusId, null);
			render();
		};
	});

	// Add bonus button
	document.getElementById("ah-add-bonus-btn").onclick = () => {
		const select = document.getElementById("ah-add-bonus-select");
		const bonusId = parseInt(select.value);
		if (bonusId) {
			const defaults = settingsManager.getDefaults();
			settingsManager.setBonusSettings(bonusId, {
				bonusTolerance: defaults.bonusTolerance,
				qualityTolerance: defaults.qualityTolerance,
				ignoreQuality: false,
			});
			render();
		}
	};

	// Export
	document.getElementById("ah-export-btn").onclick = () => {
		const json = settingsManager.export();
		const blob = new Blob([json], { type: "application/json" });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = "ah-price-checker-settings.json";
		a.click();
		URL.revokeObjectURL(url);
	};

	// Import
	document.getElementById("ah-import-btn").onclick = () => {
		document.getElementById("ah-import-file").click();
	};
	document.getElementById("ah-import-file").onchange = (e) => {
		const file = e.target.files[0];
		if (file) {
			const reader = new FileReader();
			reader.onload = (ev) => {
				if (settingsManager.import(ev.target.result)) {
					render();
				} else {
					alert("Invalid settings file");
				}
			};
			reader.readAsText(file);
		}
	};

	// Reset
	document.getElementById("ah-reset-btn").onclick = () => {
		if (
			confirm(
				"Reset all settings to defaults and forget the saved public API key?",
			)
		) {
			settingsManager.reset();
			setSimilarApiKey("");
			render();
		}
	};
}

let itemLaunch = 0;
async function openModal(
	itemName,
	parsedBonuses,
	quality,
	itemType = "weapon",
	autoSearch = true,
) {
	const launch = ++itemLaunch;
	if (parsedBonuses.some((b) => unknownBonus(b.id, b.name, itemName))) {
		await refreshBonusCatalog();
		if (launch !== itemLaunch) return;
	}
	parsedBonuses = parsedBonuses
		.map((b) => ({
			id: b.id || resolveBonusId(b.name, itemName),
			value: b.value,
		}))
		.filter((b) => b.id);

	state.open = true;
	state.activeTab = "search"; // Always open to search tab
	state.mobileFiltersExpanded = false;
	state.offset = 0;
	state.filters.itemName = itemName || "";
	state.itemType = itemType; // Store item type for market search
	state.manualSearchOnly = !autoSearch;
	similarState.query = null;
	similarState.offset = 0;
	similarState.exactItemName = autoSearch ? normalizeItemNameKey(itemName) : "";
	state.searchRequestId += 1;
	state.marketSearchRequestId += 1;
	// Mark item launches as loading before the first render so its auto-search
	// hook cannot start a duplicate request before the explicit search below.
	state.loading = autoSearch;
	state.marketLoading = false;

	// Restore saved position or center the modal. Only accept pixel-based
	// coordinates so legacy "50%" saves cannot re-open the modal off-screen.
	const modal = document.getElementById("ah-modal");
	if (modal && isPC()) {
		const savedPos = positionManager.load();
		if (savedPos?.width) modal.style.width = savedPos.width + "px";
		if (savedPos?.height) modal.style.height = savedPos.height + "px";

		if (hasPixelPosition(savedPos)) {
			modal.style.transform = "none";
			modal.style.top = savedPos.top;
			modal.style.left = savedPos.left;
		} else {
			modal.style.transform = "translate(-50%, -50%)";
			modal.style.top = "50%";
			modal.style.left = "50%";
		}
	} else if (modal) {
		// Mobile: always center and let the responsive CSS control sizing.
		modal.style.width = "";
		modal.style.height = "";
		modal.style.transform = "translate(-50%, -50%)";
		modal.style.top = "50%";
		modal.style.left = "50%";
	}

	// Helper to calculate min/max based on tolerance percentage
	const calcRange = (value, tolerancePct) => {
		if (!value) return { min: "", max: "" };
		if (tolerancePct === 0) {
			// Exact match
			return { min: value.toString(), max: value.toString() };
		}
		const factor = tolerancePct / 100;
		return {
			min: Math.floor(value * (1 - factor)).toString(),
			max: Math.ceil(value * (1 + factor)).toString(),
		};
	};

	// Set bonus 1 with its value range based on per-bonus settings
	if (parsedBonuses?.[0]) {
		const bonusId = parsedBonuses[0].id;
		state.filters.bonus1Id = bonusId?.toString() || "";
		const val = parsedBonuses[0].value;
		const tolerance = settingsManager.getEffectiveBonusTolerance(bonusId);
		const range = calcRange(val, tolerance);
		state.filters.bonus1Min = range.min;
		state.filters.bonus1Max = range.max;
	} else {
		state.filters.bonus1Id = "";
		state.filters.bonus1Min = "";
		state.filters.bonus1Max = "";
	}

	// Set bonus 2 with its value range based on per-bonus settings
	if (parsedBonuses?.[1]) {
		const bonusId = parsedBonuses[1].id;
		state.filters.bonus2Id = bonusId?.toString() || "";
		const val = parsedBonuses[1].value;
		const tolerance = settingsManager.getEffectiveBonusTolerance(bonusId);
		const range = calcRange(val, tolerance);
		state.filters.bonus2Min = range.min;
		state.filters.bonus2Max = range.max;
	} else {
		state.filters.bonus2Id = "";
		state.filters.bonus2Min = "";
		state.filters.bonus2Max = "";
	}

	// Quality based on per-bonus settings (use first bonus's quality settings)
	// If first bonus has "ignore quality" enabled, leave quality fields empty
	const primaryBonusId = parsedBonuses?.[0]?.id;
	const qualityTolerance =
		settingsManager.getEffectiveQualityTolerance(primaryBonusId);

	if (qualityTolerance === null) {
		// Quality should be ignored for this bonus
		state.filters.qualityMin = "";
		state.filters.qualityMax = "";
	} else if (quality) {
		const qualRange = calcRange(quality, qualityTolerance);
		state.filters.qualityMin = qualRange.min;
		state.filters.qualityMax = qualRange.max;
	} else {
		state.filters.qualityMin = "";
		state.filters.qualityMax = "";
	}

	state.filters.damageMin = "";
	state.filters.damageMax = "";
	state.filters.accuracyMin = "";
	state.filters.accuracyMax = "";

	state.results = [];
	state.hasMore = false;
	state.error = null;
	state.marketResults = [];
	state.marketTotal = 0;
	state.marketOffset = 0;
	state.marketError = null;
	render();

	// The modal must be visible before getBoundingClientRect() can give us
	// useful dimensions. Clamp restored geometry immediately after opening.
	if (modal && isPC()) {
		requestAnimationFrame(() => {
			constrainModalToViewport(modal);
			saveModalPosition(modal);
		});
	}

	if (autoSearch) doSearch();
	showChangelogOnce();
}

function openEmptyModal() {
	openModal("", [], null, "weapon", false);
}

function closeModal() {
	itemLaunch++;
	dismissChangelog(false);
	state.open = false;
	render();
}

// Detect current page type
function getPageType() {
	const url = window.location.href;
	if (url.includes("trade.php")) return "trade";
	if (url.includes("amarket.php")) return "auction";
	if (url.includes("sid=ItemMarket")) return "itemmarket";
	if (url.includes("item.php")) return "inventory";
	if (url.includes("bazaar.php")) return "bazaar";
	if (url.includes("displaycase.php")) return "displaycase";
	if (url.includes("profiles.php")) return "profile";
	if (url.includes("factions.php") && url.includes("armoury")) return "armory";
	return "unknown";
}

// Check if item has auction-eligible rarity (Yellow, Orange, Red quality OR extraordinary circulation rarity)
function hasAuctionRarity(container) {
	// Check for quality rarity (Yellow, Orange, Red)
	const rarityEl = queryCssModule(container, "rarity");
	if (rarityEl) {
		const className = rarityEl.className.toLowerCase();
		const text = rarityEl.textContent.toLowerCase();
		if (
			className.includes("yellow") ||
			className.includes("orange") ||
			className.includes("red") ||
			text.includes("yellow") ||
			text.includes("orange") ||
			text.includes("red")
		) {
			return true;
		}
	}

	// Check for rare circulation rarity (very rare items that can be auctioned)
	const rareIcon = container.querySelector(
		'.extraordinary-rarity-icon, .extremely-rare-rarity-icon, [class*="extraordinary"], [class*="extremely-rare"]',
	);
	if (rareIcon) {
		return true;
	}

	return false;
}

// Parse item data from auction house row
function parseAuctionRow(row) {
	// Prefer the visible row title for item name
	let itemName = row.querySelector(".item-name")?.textContent.trim() || "";

	// Parse the expanded info using the same logic as item market/inventory/display case
	const expandedInfo = row.querySelector(".show-item-info");
	if (expandedInfo) {
		const parsed = parseItemMarketRow(expandedInfo, itemName);

		return {
			itemName: itemName || parsed.itemName || "",
			parsedBonuses: parsed.parsedBonuses || [],
			quality: parsed.quality ?? null,
			itemType: parsed.itemType || "weapon",
		};
	}

	return {
		itemName,
		parsedBonuses: [],
		quality: null,
		itemType: "weapon",
	};
}

// Parse item data from item market
function parseItemMarketRow(container, fallbackItemName = "") {
	let itemName = fallbackItemName || "";
	let parsedBonuses = [];
	let quality = null;
	let itemType = "weapon"; // Default to weapon

	// Get item name from description bold text
	const descriptionEl = queryCssModule(container, "description");
	const nameEl =
		descriptionEl?.querySelector(".bold") || container.querySelector(".bold");
	if (nameEl) {
		itemName = nameEl.textContent.trim();
		// Remove "The " prefix if present (e.g., "The Riot Body" -> "Riot Body")
		itemName = itemName.replace(/^The\s+/i, "");
	}
	if (!itemName) {
		const imgAlt = container
			.querySelector("img[alt]")
			?.getAttribute("alt")
			?.trim();
		if (imgAlt) {
			itemName = imgAlt.replace(/^The\s+/i, "");
		}
	}

	const seenBonusLabels = new Set();
	const parsedProperties = parseExpandedProperties(
		container,
		parsedBonuses,
		seenBonusLabels,
	);
	quality = parsedProperties.quality;
	itemType = parsedProperties.itemType || itemType;

	if (!quality) {
		const qualityEl = container.querySelector('[aria-label*="Quality"]');
		if (qualityEl) {
			quality = parseQualityText(
				qualityEl.getAttribute("aria-label") || qualityEl.textContent,
			);
		}
	}

	if (parsedBonuses.length === 0) {
		const bonusEls = container.querySelectorAll('[aria-label*="Bonus"]');
		for (const bonusEl of bonusEls) {
			addBonusFromText(
				parsedBonuses,
				bonusEl.getAttribute("aria-label") || bonusEl.textContent,
				seenBonusLabels,
			);
		}
	}

	return { itemName, parsedBonuses, quality, itemType };
}

function injectButtons() {
	const pageType = getPageType();

	injectPageEntryButton(pageType);

	if (pageType === "trade") {
		injectTradeButtons();
	} else if (pageType === "auction") {
		injectAuctionButtons();
		highlightSimilarAuctionTarget();
	} else if (pageType === "itemmarket") {
		injectItemMarketButtons();
	} else if (pageType === "inventory" || pageType === "displaycase") {
		// Inventory and display case have identical DOM structure
		injectInventoryButtons();
	} else if (pageType === "bazaar") {
		injectBazaarButtons();
	} else if (pageType === "armory") {
		injectArmoryButtons();
	}
}

let confirmedSidebarPlayerName = (() => {
	try {
		return sessionStorage.getItem(CONFIG.PLAYER_NAME_KEY) || "";
	} catch {
		return "";
	}
})();

function normalizePlayerName(text) {
	return (text || "")
		.replace(/^Name:\s*/i, "")
		.replace(/\s*\[\d+\]\s*$/, "")
		.trim()
		.toLowerCase();
}

function getProfileActionsContainer() {
	return document.querySelector(
		"#profileroot .profile-buttons.profile-action .buttons-list, " +
			"#profileroot .profile-buttons .buttons-list, #profileroot .buttons-list",
	);
}

function isOwnProfilePage() {
	const sidebarNameEl = document.querySelector(
		'#sidebar a[aria-label^="Name:"], #sidebarroot a[aria-label^="Name:"], ' +
			'#sidebar a[href*="/profiles.php?XID="], #sidebarroot a[href*="/profiles.php?XID="]',
	);
	const profileNameEl = document.querySelector(
		"#profileroot h4#skip-to-content, .content-title h4#skip-to-content",
	);

	const sidebarName = sidebarNameEl
		? normalizePlayerName(
				sidebarNameEl.getAttribute("aria-label") || sidebarNameEl.textContent,
			)
		: "";
	const profileName = normalizePlayerName(profileNameEl?.textContent);
	if (sidebarName) {
		confirmedSidebarPlayerName = sidebarName;
		try {
			sessionStorage.setItem(CONFIG.PLAYER_NAME_KEY, sidebarName);
		} catch {
			/* storage unavailable */
		}
	}

	// Prefer the desktop name comparison whenever both names are available.
	if (sidebarName && profileName) return sidebarName === profileName;
	if (
		profileName &&
		confirmedSidebarPlayerName &&
		profileName === confirmedSidebarPlayerName
	)
		return true;

	// TornPDA does not provide the desktop sidebar or profile title. Own
	// profiles have only a small set of actions; other profiles have many.
	const actions = getProfileActionsContainer();
	if (!actions) return false;
	const nativeActionCount = Array.from(actions.children).filter(
		(child) =>
			child.classList.contains("profile-button") &&
			!child.classList.contains("ah-profile-price-check"),
	).length;
	return nativeActionCount > 0 && nativeActionCount < 5;
}

function createPageEntryButton(className, label) {
	const btn = document.createElement("button");
	btn.type = "button";
	btn.className = `ah-page-btn ${className}`;
	btn.textContent = label;
	btn.setAttribute("aria-label", "Open Price Check");
	btn.onclick = (e) => {
		e.preventDefault();
		e.stopPropagation();
		openEmptyModal();
	};
	return btn;
}

function createProfileEntryButton() {
	const link = document.createElement("a");
	link.href = "#";
	link.className = "profile-button ah-profile-price-check active";
	link.setAttribute("role", "button");
	link.setAttribute("aria-label", "Price Check");
	link.title = "Price Check";
	link.textContent = "Price Check";
	link.onclick = (e) => {
		e.preventDefault();
		e.stopPropagation();
		openEmptyModal();
	};
	return link;
}

function injectPageEntryButton(pageType) {
	const entryPoints = settingsManager.getEntryPointSettings();
	const profileBtn = document.querySelector(".ah-profile-price-check");
	const displayCaseBtn = document.querySelector(".ah-displaycase-price-check");

	if (pageType !== "profile" || !entryPoints.profile || !isOwnProfilePage()) {
		profileBtn?.remove();
	} else if (!profileBtn) {
		const actions = getProfileActionsContainer();
		if (actions) actions.appendChild(createProfileEntryButton());
	}

	if (pageType !== "displaycase" || !entryPoints.displayCase) {
		displayCaseBtn?.remove();
	} else if (!displayCaseBtn) {
		const title = Array.from(
			document.querySelectorAll("h4#skip-to-content"),
		).find((el) => /^Display Case\b/i.test(el.textContent.trim()));
		if (title?.parentElement) {
			title.insertAdjacentElement(
				"afterend",
				createPageEntryButton("ah-displaycase-price-check", "Price Check"),
			);
		}
	}
}

// Torn's tooltip library may temporarily clear the icon's title while a
// tooltip is visible. Keep the last parsed item associated with the *icon*
// so opening/hovering the tooltip never makes its Price Check button blink.
// WeakMap entries vanish when Torn replaces the icon/row after a trade edit.
const tradeTooltipCache = new WeakMap();

// Trade.php exposes ranked-weapon details as HTML in an item's tooltip,
// rather than the expanded React properties used by markets and inventory.
// Read the existing DOM/tooltip only; no additional API calls are needed.
function parseTradeItemRow(row) {
	const nameElement = row.querySelector(".name:not(.inactive)");
	if (!nameElement) return null;

	// The price-value span is added by TornTools and must not become part
	// of the item name; the actual name is normally a direct text node.
	let itemName = Array.from(nameElement.childNodes)
		.filter((node) => node.nodeType === 3)
		.map((node) => node.textContent)
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();

	if (!itemName) {
		const copy = nameElement.cloneNode(true);
		copy
			.querySelectorAll(
				".networth-info-icon, .tt-item-value, .ah-trade-price-check",
			)
			.forEach((el) => el.remove());
		itemName = copy.textContent.replace(/\s+/g, " ").trim();
	}
	itemName = itemName
		.replace(/^\d+\s*[x×]\s*/i, "")
		.replace(/^The\s+/i, "")
		.trim();
	if (!itemName) return null;

	const infoIcon = nameElement.querySelector(".networth-info-icon");
	const tooltipHtml =
		infoIcon?.getAttribute("title") ||
		infoIcon?.getAttribute("data-original-title") ||
		infoIcon?.getAttribute("data-tooltip") ||
		"";

	// Hovering the icon can move its title into a floating tooltip and
	// temporarily remove the attribute. This is *not* a change in rarity.
	// Reuse only metadata from this exact icon and the same item name.
	if (!tooltipHtml.trim() && infoIcon) {
		const cached = tradeTooltipCache.get(infoIcon);
		if (cached?.itemName === itemName) return cached;
	}

	const tooltip = document.createElement("template");
	tooltip.innerHTML = tooltipHtml;
	const details = tooltip.content;

	// On Torn's trade page, 'rarity-bonus' contains the quality percentage:
	// e.g. <span>122.17% Yellow</span>. Do not confuse that with a 9%
	// weapon bonus, which is elsewhere in the tooltip.
	let quality = null;
	const qualityIcon = details.querySelector(
		'i[class*="item-rarity-bonus"], i[class*="item-quality-bonus"]',
	);
	const qualityText =
		qualityIcon?.closest("li")?.querySelector("span")?.textContent ||
		details
			.querySelector('[aria-label*="Quality"], [title*="Quality"]')
			?.getAttribute("aria-label") ||
		"";
	// Only explicitly Yellow, Orange or Red trade items are eligible.
	// Read this from the rarity/quality field, not a bonus description.
	const rarityMatch = qualityText.match(/\b(yellow|orange|red)\b/i);
	const rarity = rarityMatch ? rarityMatch[1].toLowerCase() : null;
	const qualityMatch =
		qualityText.match(/(\d+(?:\.\d+)?)\s*%/i) ||
		details.textContent.match(/\bQuality\s*:?\s*(\d+(?:\.\d+)?)\s*%/i);
	if (qualityMatch) {
		const value = Number(qualityMatch[1]);
		if (Number.isFinite(value)) quality = value;
	}

	const bonuses = [];
	const seen = new Set();
	for (const title of details.querySelectorAll(".t-overflow b")) {
		const name = title.textContent.replace(/\s+/g, " ").trim();
		if (!name || seen.has(name.toLowerCase())) continue;
		seen.add(name.toLowerCase());

		// Value is normally the text after the bold bonus name:
		// <b>Expose</b><br>9% increased critical hit rate.
		let description = "";
		for (let next = title.nextSibling; next; next = next.nextSibling) {
			if (next.nodeType === 1 && next.tagName === "B") break;
			description += ` ${next.textContent || ""}`;
		}
		const valueMatch = description.match(/(\d+(?:\.\d+)?)\s*(?:%|T)/i);
		bonuses.push({ name, value: valueMatch ? Number(valueMatch[1]) : null });
		if (bonuses.length === 2) break;
	}

	const hasWeaponStats = !!details.querySelector(
		'i[class*="item-damage-bonus"], i[class*="item-accuracy-bonus"]',
	);
	const hasArmorStats = !!details.querySelector(
		'i[class*="item-armor-bonus"], i[class*="item-armour-bonus"], i[class*="item-defense-bonus"]',
	);
	const armorName =
		/\b(?:helmet|apron|pants|boots|gloves|armor|armour|respirator|gas mask|face mask|body|visage|hooves|clawshields)\b/i.test(
			itemName,
		);
	const itemType =
		hasArmorStats || (!hasWeaponStats && armorName) ? "armor" : "weapon";

	const parsedItem = { itemName, bonuses, quality, itemType, rarity };
	// Update the cache whenever Torn provides real tooltip data. Thus an
	// explicit switch to a non-ranked rarity immediately hides the button.
	if (infoIcon && tooltipHtml.trim())
		tradeTooltipCache.set(infoIcon, parsedItem);
	return parsedItem;
}

function injectTradeButtons() {
	// Both players' traded items are under the second (items) column row.
	// Check for existing buttons because trades update their DOM via Ajax.
	const rows = document.querySelectorAll(
		".trade-cont .user ul.cont > li.color2 > ul.desc > li, " +
			".trade-cont .user ul.cont > li:nth-child(2) > ul.desc > li",
	);
	for (const row of rows) {
		const name = row.querySelector(".name:not(.inactive)");
		if (!name) continue;

		const existingButton = name.querySelector(".ah-trade-price-check");
		const item = parseTradeItemRow(row);
		if (!item?.rarity) {
			// Remove a previously injected button if the item's tooltip
			// changes to a non-ranked item during a live trade update.
			existingButton?.remove();
			continue;
		}
		if (existingButton) continue;

		const button = document.createElement("button");
		button.type = "button";
		button.className = "ah-page-btn ah-trade-price-check";
		button.textContent = "Price Check";
		button.setAttribute("aria-label", "Price Check this trade item");
		button.addEventListener("click", (event) => {
			event.preventDefault();
			event.stopPropagation();
			const item = parseTradeItemRow(row); // Always use current data.
			if (item?.rarity) openIntegratedPriceCheck(item);
		});

		// Keep Torn's own item tooltip and the remove-item control intact.
		const infoIcon = name.querySelector(".networth-info-icon");
		if (infoIcon) name.insertBefore(button, infoIcon);
		else name.appendChild(button);
	}
}

function injectAuctionButtons() {
	const allLis = document.querySelectorAll("li");
	Array.from(allLis).forEach((li) => {
		if (!li.querySelector(".item-cont-wrap")) return;

		const expandedInfo = li.querySelector(".show-item-info");
		if (!expandedInfo || expandedInfo.style.display === "none") {
			const existingBtn = li.querySelector(".ah-btn");
			if (existingBtn) existingBtn.remove();
			return;
		}

		if (li.querySelector(".ah-btn")) return;

		const btn = document.createElement("button");
		btn.className = "ah-btn";
		btn.textContent = "Price Check";
		btn.onclick = (e) => {
			e.preventDefault();
			e.stopPropagation();
			const data = parseAuctionRow(li);
			openModal(data.itemName, data.parsedBonuses, data.quality, data.itemType);
		};

		const descWrapper = queryCssModule(expandedInfo, "descriptionWrapper");
		if (descWrapper) {
			descWrapper.style.position = "relative";
			descWrapper.appendChild(btn);
		} else {
			expandedInfo.appendChild(btn);
		}
	});
}

function injectItemMarketButtons() {
	// Find item info containers in the item market
	const containers = document.querySelectorAll(
		`${cssModuleSelector("itemInfoWrapper")}, ${cssModuleSelector("itemInfo")}`,
	);
	Array.from(containers).forEach((container) => {
		// Skip if button already exists
		if (container.querySelector(".ah-btn")) return;

		// Only show button for Yellow, Orange, Red rarity items
		if (!hasAuctionRarity(container)) return;

		const btn = document.createElement("button");
		btn.className = "ah-btn";
		btn.textContent = "Price Check";
		btn.onclick = (e) => {
			e.preventDefault();
			e.stopPropagation();
			const data = parseItemMarketRow(container);
			openModal(data.itemName, data.parsedBonuses, data.quality, data.itemType);
		};

		// Place button in description wrapper
		const descWrapper = queryCssModule(container, "descriptionWrapper");
		if (descWrapper) {
			descWrapper.style.position = "relative";
			descWrapper.appendChild(btn);
		} else {
			// Fallback: place in item-info div
			const itemInfo = queryCssModule(container, "itemInfo") || container;
			itemInfo.style.position = "relative";
			itemInfo.appendChild(btn);
		}
	});
}

function injectInventoryButtons() {
	// Find expanded item info in inventory (li.show-item-info)
	const containers = document.querySelectorAll("li.show-item-info");
	Array.from(containers).forEach((container) => {
		// Skip if button already exists
		if (container.querySelector(".ah-btn")) return;

		// Only show button for Yellow, Orange, Red rarity items
		if (!hasAuctionRarity(container)) return;

		const btn = document.createElement("button");
		btn.className = "ah-btn";
		btn.textContent = "Price Check";
		btn.onclick = (e) => {
			e.preventDefault();
			e.stopPropagation();
			// Reuse item market parser - same DOM structure
			const data = parseItemMarketRow(container);
			openModal(data.itemName, data.parsedBonuses, data.quality, data.itemType);
		};

		// Place button in description wrapper
		const descWrapper = queryCssModule(container, "descriptionWrapper");
		if (descWrapper) {
			descWrapper.style.position = "relative";
			descWrapper.appendChild(btn);
		} else {
			const itemInfo = queryCssModule(container, "itemInfo") || container;
			itemInfo.style.position = "relative";
			itemInfo.appendChild(btn);
		}
	});
}

function injectBazaarButtons() {
	// Find expanded item info in bazaar.
	const containers = document.querySelectorAll(
		'div.show-item-info, [class^="info___"].show-item-info, [class*=" info___"].show-item-info',
	);
	Array.from(containers).forEach((container) => {
		// Skip if button already exists
		if (container.querySelector(".ah-btn")) return;

		// Only show button for Yellow, Orange, Red rarity items
		if (!hasAuctionRarity(container)) return;

		const btn = document.createElement("button");
		btn.className = "ah-btn";
		btn.textContent = "Price Check";
		btn.onclick = (e) => {
			e.preventDefault();
			e.stopPropagation();
			// Reuse item market parser - same DOM structure
			const data = parseItemMarketRow(container);
			openModal(data.itemName, data.parsedBonuses, data.quality, data.itemType);
		};

		// Place button in description wrapper
		const descWrapper = queryCssModule(container, "descriptionWrapper");
		if (descWrapper) {
			descWrapper.style.position = "relative";
			descWrapper.appendChild(btn);
		} else {
			const itemInfo = queryCssModule(container, "itemInfo") || container;
			itemInfo.style.position = "relative";
			itemInfo.appendChild(btn);
		}
	});
}

function injectArmoryButtons() {
	// Find expanded item info in faction armory (div.view-item-info with display:block)
	const containers = document.querySelectorAll("div.view-item-info");
	Array.from(containers).forEach((container) => {
		// Skip if not visible
		if (container.style.display === "none") return;

		// Skip if button already exists
		if (container.querySelector(".ah-btn")) return;

		// Only show button for Yellow, Orange, Red rarity items
		if (!hasAuctionRarity(container)) return;

		const btn = document.createElement("button");
		btn.className = "ah-btn";
		btn.textContent = "Price Check";
		btn.onclick = (e) => {
			e.preventDefault();
			e.stopPropagation();
			// Reuse item market parser - same DOM structure
			const data = parseItemMarketRow(container);
			openModal(data.itemName, data.parsedBonuses, data.quality, data.itemType);
		};

		// Place button in description wrapper
		const descWrapper = queryCssModule(container, "descriptionWrapper");
		if (descWrapper) {
			descWrapper.style.position = "relative";
			descWrapper.appendChild(btn);
		} else {
			const itemInfo = queryCssModule(container, "itemInfo") || container;
			itemInfo.style.position = "relative";
			itemInfo.appendChild(btn);
		}
	});
}

// Normalize trade tooltip metadata for this price checker's existing filters.
function openIntegratedPriceCheck(item = {}) {
	const itemName = String(item.itemName || item.name || "").trim();
	const qualityRaw = item.quality;
	const quality =
		qualityRaw === "" || qualityRaw === null || qualityRaw === undefined
			? null
			: Number(qualityRaw);
	const itemType =
		String(item.itemType || "").toLowerCase() === "armor" ? "armor" : "weapon";
	const rawBonuses = Array.isArray(item.bonuses) ? item.bonuses : [];

	const parsedBonuses = rawBonuses
		.map((bonus) => {
			const name = String(
				bonus?.name ?? bonus?.bonus ?? bonus?.title ?? "",
			).trim();
			const directId = Number(bonus?.id) || 0;
			if (!directId && !name) return null;

			const rawValue = bonus?.value;
			const value =
				rawValue === "" || rawValue === null || rawValue === undefined
					? null
					: Number(rawValue);

			return {
				id: directId,
				name,
				value: Number.isFinite(value) ? value : null,
			};
		})
		.filter(Boolean)
		.slice(0, 2);

	openModal(
		itemName,
		parsedBonuses,
		Number.isFinite(quality) ? quality : null,
		itemType,
		true,
	);
}

function observe() {
	const observer = new MutationObserver(() => setTimeout(injectButtons, 200));
	observer.observe(document.body, { childList: true, subtree: true });
}

let auctionPriceCheckerStarted = false;

/**
 * Starts the page hooks (Price Check buttons and the "Similar Auctions"
 * refresh loop). Safe to call more than once; Blasted's entrypoint calls it
 * once on every Torn page.
 */
export function initAuctionPriceChecker() {
	if (auctionPriceCheckerStarted) return;
	auctionPriceCheckerStarted = true;

	createModal();
	if (!restoreBonusCatalog()) loadBonuses();
	injectButtons();
	observe();
	setInterval(injectButtons, 2000);
	window.addEventListener("hashchange", highlightSimilarAuctionTarget);
	// Keep expired listings out of the results and refresh stale data only
	// while the Similar Auctions tab is actually being used.
	setInterval(() => {
		if (!state.open || state.activeTab !== "similar" || !similarState.query)
			return;
		const key = getSimilarApiKey();
		const keyId = key ? similarKeyId(key) : "";
		if (
			similarState.keyId !== keyId ||
			(!similarState.error &&
				!similarState.scanning &&
				!isSimilarCacheFresh(similarState.cacheSavedAt))
		) {
			ensureSimilarSnapshot();
		}
		renderSimilarResults();
	}, 30000);
}

/**
 * Opens the existing item-name search. Used by Blasted's shortcut when the
 * current page has no item row to attach a Price Check button to.
 */
export function openAuctionPriceChecker() {
	initAuctionPriceChecker();
	openEmptyModal();
}
