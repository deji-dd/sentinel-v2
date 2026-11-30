export const STORAGE = {
	apiUrl: "satf_api_url",
	token: "satf_auth_token",
	user: "satf_user_data",
	position: "satf_launcher_position",
	panelOpen: "satf_panel_open",
	persistOpen: "satf_persist_open",
	panelWidth: "satf_panel_width",
	panelHeight: "satf_panel_height",
	activeTab: "satf_active_tab",
	minFFThreshold: "satf_min_ff_threshold",
	maxFFThreshold: "satf_max_ff_threshold",
	maxBSThreshold: "satf_max_bs_threshold",
	cachedTargets: "satf_cached_targets",
	directAttack: "satf_direct_attack",
	hideHighFF: "satf_hide_high_ff",
	hideHighBS: "satf_hide_high_bs",
	targetSortBy: "satf_target_sort_by",
	targetSortOrder: "satf_target_sort_order",
	ignoredTargets: "satf_ignored_targets",
	currentTarget: "satf_current_target",
	warOpponentIds: "satf_war_opponent_ids",
	warState: "satf_war_state",
	cachedBounties: "satf_cached_bounties",
	warSubTab: "satf_war_sub_tab",
	bountyMinReward: "satf_bounty_min_reward",
	bountyMaxReward: "satf_bounty_max_reward",
	disableHud: "satf_disable_hud",
	lastHudActivity: "satf_last_hud_activity",
	dibsRequestMinFF: "satf_dibs_request_min_ff",
	dibsRequestMaxFF: "satf_dibs_request_max_ff",
} as const;

export const SYNC_CONFIG = {
	FAST_INTERVAL_MS: 1000,
	SLOW_INTERVAL_MS: 120000,
	// Torn caches the bounty selections for 5 minutes, and the scheduler refreshes
	// the board on that cadence. Polling the API faster only picks up defeats and
	// hospital updates, so don't do it on every 1s fast tick while the tab is
	// visible. Tab switches/auth still trigger an immediate fetch.
	BOUNTY_REFRESH_MS: 60000,
	HUD_ACTIVITY_TIMEOUT_MS: 60000,
	STORAGE_HUD_CYCLE: "sentinel_last_hud_cycle",
} as const;

export const DEFAULTS = {
	apiUrl: "https://api.blasted-labs.tech",
	minFFThreshold: 1.2,
	maxFFThreshold: 3.0,
	maxBSThreshold: 5e9,
	bountyMinReward: 0,
	bountyMaxReward: 0,
	directAttack: true,
	disableHud: false,
	persistOpen: false,
	dibsRequestMinFF: 2.0,
	dibsRequestMaxFF: 4.0,
} as const;
