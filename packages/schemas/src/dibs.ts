export interface SubversiveDibsConfig {
	enabled: boolean;
	channelId: string | null;
	claimLeadTime: number; // in minutes (e.g. 5)
	maxDibsPerPerson: number; // e.g. 1
	postHospTimeoutSeconds: number; // e.g. 20
	autoDeleteOnDowned: boolean; // default true

	// ── Channel maintenance ──────────────────────────────────────────────
	/**
	 * Enables the periodic sweep that removes orphaned dibs messages from the
	 * Discord channel (e.g. when a war was termed mid-claim, or after a restart).
	 */
	channelMaintenanceEnabled?: boolean;
	/**
	 * Any bot-authored dibs message older than this is removed by the sweep,
	 * regardless of whether the API still tracks it. Catches orphans the API
	 * lost track of entirely (restarts, failed event deliveries).
	 */
	maxDibsMessageAgeHours?: number;
	/**
	 * How often the sweep runs, in minutes. 0 disables the periodic sweep while
	 * leaving the manual dashboard trigger available.
	 */
	sweepIntervalMinutes?: number;

	updatedAt?: string;
	updatedBy?: string;
}

/**
 * A dibs Discord message tracked for cleanup. Persisted so orphaned messages
 * can still be deleted after an API restart.
 */
export interface DibsMessageRef {
	targetId: number;
	factionId?: number;
	channelId: string;
	messageId: string;
	/** Epoch ms when the message was posted. */
	createdAt: number;
}

export const DEFAULT_SUBVERSIVE_DIBS_CONFIG: SubversiveDibsConfig = {
	enabled: true,
	channelId: null,
	claimLeadTime: 5,
	maxDibsPerPerson: 1,
	postHospTimeoutSeconds: 20,
	autoDeleteOnDowned: true,
	channelMaintenanceEnabled: true,
	maxDibsMessageAgeHours: 6,
	sweepIntervalMinutes: 15,
};

export interface DibsClaimant {
	tornId?: number;
	tornName?: string;
	discordId?: string;
	discordTag?: string;
	platform: "script" | "discord";
}

/**
 * A member's standing request to be auto-assigned the next hospital dibs whose
 * fair fight falls inside their range. Requests are FIFO by `requestedAt`, and
 * one person may only hold one request across both platforms.
 */
export interface DibsRequest {
	/** Family faction whose ranked war the request belongs to. */
	factionId: number;
	/** Torn id is the cross-platform identity: script and Discord share one queue. */
	tornId: number;
	tornName: string;
	/** Platform the request was made from. */
	platform: "script" | "discord";
	discordId?: string;
	discordTag?: string;
	minFF: number;
	maxFF: number;
	/** Epoch ms; a rotated request gets a fresh timestamp and goes to the back. */
	requestedAt: number;
}

/** Discord cannot set a custom range, so it always uses these bounds. */
export const DEFAULT_DIBS_REQUEST_MIN_FF = 2;
export const DEFAULT_DIBS_REQUEST_MAX_FF = 4;

export const DIBS_STATUSES = ["open", "claimed"] as const;

export type DibsStatus = (typeof DIBS_STATUSES)[number];

export interface DibsRecord {
	targetId: number;
	/** Family faction whose ranked war this dibs belongs to (2013 / 27312). */
	factionId?: number;
	targetName: string;
	targetLevel: number;
	estimatedBs: number;
	fairFight: number;
	hospitalUntil: number; // epoch seconds
	status: DibsStatus;
	claimedBy?: DibsClaimant;
	claimedAt?: number; // epoch ms
	discordMessageId?: string;
	discordChannelId?: string;
	exitHospAt?: number; // epoch ms when target was first noticed out of hosp
	createdAt: number; // epoch ms
}
