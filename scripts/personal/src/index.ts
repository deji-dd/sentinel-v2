// Safari's Userscripts manager only provides Promise-based GM.* methods.
// Must be first so synchronous GM_getValue calls in imported modules work.
import "../../gm-compat";
import {
	DEFAULT_SETTINGS,
	isDocumentVisible,
	POLLING_CONFIG,
	STORAGE_KEYS,
} from "./config";
import {
	initAuctionPriceChecker,
	openAuctionPriceChecker,
} from "./modules/auction-price-checker";
import { CrimesDomObserver } from "./modules/crimes-observer";
import { GymDomObserver } from "./modules/gym-observer";
import { IN_PAGE_BADGE_STYLES, SHADOW_STYLES } from "./styles";
import { DrawerPanel } from "./ui/drawer";
import { FloatingLauncher } from "./ui/launcher";

declare function GM_getValue<T>(key: string, defaultValue?: T): T;
declare function GM_setValue<T>(key: string, value: T): void;
declare function GM_registerMenuCommand(name: string, fn: () => void): void;

(() => {
	// Prevent duplicate initialization
	if (document.getElementById("blasted-script-host")) {
		return;
	}

	// 1. Inject in-page badge styles into main document head
	const pageStyle = document.createElement("style");
	pageStyle.id = "blasted-inpage-styles";
	pageStyle.textContent = IN_PAGE_BADGE_STYLES;
	document.head.appendChild(pageStyle);

	// 2. Create host element and Shadow DOM root for complete UI isolation
	const host = document.createElement("div");
	host.id = "blasted-script-host";
	document.body.appendChild(host);

	const shadowRoot = host.attachShadow({ mode: "open" });

	const shadowStyle = document.createElement("style");
	shadowStyle.textContent = SHADOW_STYLES;
	shadowRoot.appendChild(shadowStyle);

	// 3. Initialize Drawer & Launcher
	let crimesObserver: CrimesDomObserver | null = null;
	let gymObserver: GymDomObserver | null = null;

	function isHudCyclingActive(): boolean {
		try {
			const lastCycle = Number(
				localStorage.getItem(POLLING_CONFIG.STORAGE_HUD_CYCLE) || 0,
			);
			if (Date.now() - lastCycle < POLLING_CONFIG.HUD_ACTIVITY_TIMEOUT_MS) {
				return true;
			}
		} catch {}
		if (
			typeof document !== "undefined" &&
			document.getElementById("satf-attack-hud-host")
		) {
			return true;
		}
		return false;
	}

	function updateObserverPollRates(drawerOpen: boolean): void {
		// A backgrounded tab has no visible badge, and Torn's rules forbid reading
		// an unfocused page for data, so nothing ramps up while it is hidden.
		const active = isDocumentVisible() && (drawerOpen || isHudCyclingActive());
		crimesObserver?.setRampedUp(active);
		gymObserver?.setRampedUp(active);
	}

	const drawer = new DrawerPanel(
		() => {
			if (crimesObserver) crimesObserver.reloadData();
			if (gymObserver) gymObserver.reloadData();
		},
		() => {
			if (gymObserver) gymObserver.scanAndInject(true);
		},
		(isOpen) => {
			updateObserverPollRates(isOpen);
		},
	);

	const launcher = new FloatingLauncher(() => {
		drawer.toggle();
	});

	const { overlay, drawer: drawerEl } = drawer.getElements();
	shadowRoot.appendChild(overlay);
	shadowRoot.appendChild(drawerEl);
	shadowRoot.appendChild(launcher.getElement());

	// The auction checker predates Blasted's shadow-root UI. It keeps its own
	// light-DOM modal and page buttons, while using the same shared GM compat
	// and userscript bundle so Safari no longer needs the legacy GM_* grants.
	try {
		initAuctionPriceChecker();
	} catch (err) {
		console.error(
			"[Blasted's Script] Failed to initialise the Auction Price Checker:",
			err,
		);
	}

	// 4. Initialize In-Page DOM Observers
	const showBadges = GM_getValue<boolean>(
		STORAGE_KEYS.showBadges,
		DEFAULT_SETTINGS.showBadges,
	);

	if (showBadges) {
		// An observer that cannot start must not take the panel down with it: a
		// rejected promise here used to surface as an unhandled rejection while the
		// rest of the script carried on as if the badges were live.
		const startObserver = (label: string, start: () => Promise<void>): void => {
			start().catch((err) => {
				console.error(
					`[Blasted's Script] ${label} observer failed to start:`,
					err,
				);
			});
		};

		const crimes = new CrimesDomObserver(() => {
			drawer.open("crimes");
		});
		crimesObserver = crimes;
		startObserver("Crimes", () => crimes.start());

		const gym = new GymDomObserver();
		gymObserver = gym;
		startObserver("Gym", () => gym.start());

		updateObserverPollRates(drawer.isOpen());
	}

	// Periodically evaluate HUD cycling state to ramp down observers when idle
	setInterval(() => {
		updateObserverPollRates(drawer.isOpen());
	}, POLLING_CONFIG.HUD_ACTIVITY_TIMEOUT_MS / 6);

	// The HUD writes its cycle stamp in this same document, where a `storage`
	// event never fires — it only fires in *other* documents. Listening for
	// `visibilitychange` is what actually picks the work back up when the player
	// returns to the tab.
	document.addEventListener("visibilitychange", () => {
		updateObserverPollRates(drawer.isOpen());
	});

	// 5. Restore open state if persistOpen is enabled
	const wasOpen = GM_getValue<boolean>(STORAGE_KEYS.panelOpen, false);
	const persistOpen = GM_getValue<boolean>(
		STORAGE_KEYS.persistOpen,
		DEFAULT_SETTINGS.persistOpen,
	);
	if (wasOpen && persistOpen) {
		drawer.open();
	}

	// 6. Register Tampermonkey menu commands
	if (typeof GM_registerMenuCommand !== "undefined") {
		GM_registerMenuCommand("Toggle Blasted Hub", () => {
			drawer.toggle();
		});
		GM_registerMenuCommand("Open Settings", () => {
			drawer.open();
			drawer.openSettings();
		});
		GM_registerMenuCommand("Open Auction Price Checker", () => {
			openAuctionPriceChecker();
		});
	}

	console.info(
		"[Blasted's Script] Initialized successfully. Telemetry connected to Sentinel API.",
	);
})();
