import {
	and,
	capitalAccess,
	capitalInvestorContacts,
	capitalInvestors,
	db,
	eq,
	or,
} from "@sentinel/database";
import type { CapitalAccessRole, CapitalBook } from "@sentinel/schemas";
import { Logger } from "@sentinel/utils";

import type { AuthUser } from "../middleware/auth";
import { resolveDiscordTornUser } from "./resolve-discord-torn-user";

const logger = new Logger("API", "CapitalAccess");

/** One investor portfolio the caller can see, with their level on it. */
export interface CapitalPortfolioAccess {
	investorId: string;
	role: CapitalAccessRole;
}

export interface CapitalAccessContext {
	user: AuthUser;
	tornId: number | null;
	role: CapitalAccessRole;
	investorId: string | null;
	isAdmin: boolean;
	/** Every investor linked to the caller: personal lots, faction admins, … */
	portfolios: CapitalPortfolioAccess[];
}

const ROLE_RANK: Record<CapitalAccessRole, number> = {
	viewer: 0,
	investor: 1,
	admin: 2,
};

function strongestRole(
	current: CapitalAccessRole | undefined,
	next: CapitalAccessRole,
): CapitalAccessRole {
	if (!current) return next;
	return ROLE_RANK[next] > ROLE_RANK[current] ? next : current;
}

function normalizeAccessRole(role: string): CapitalAccessRole {
	return role === "admin" || role === "investor" ? role : "viewer";
}

/**
 * A contact's access follows their contact role: the notification recipient
 * and listed admins manage the portfolio, viewers can only read it.
 */
function contactAccessRole(role: string): CapitalAccessRole {
	return role === "primary" || role === "admin" ? "admin" : "viewer";
}

function isPlatformAdmin(user: AuthUser, ownerDiscordId: string): boolean {
	if (user.role === "owner" || user.role === "admin") return true;
	return Boolean(ownerDiscordId) && user.discordId === ownerDiscordId;
}

async function resolveTornId(user: AuthUser): Promise<number | null> {
	if (user.tornId) return user.tornId;
	if (!user.discordId) return null;
	const resolved = await resolveDiscordTornUser(user.discordId);
	return resolved?.tornId ?? null;
}

/**
 * Resolves the caller's capital access for one book.
 *
 * The platform owner is always an admin. Everyone else is checked against
 * every way an account can be linked to an investor: direct ownership by Torn
 * ID, an investor contact row (a faction's admins), and explicit
 * `capital_access` rows by Discord ID (the login identity) or Torn ID. One
 * person can be linked to several investors at once, so the context carries
 * the full list and the legacy single-investor fields mirror the first entry.
 *
 * An investor with an active lot is auto-whitelisted on deposit; this fallback
 * also repairs a missing access row without silently granting access to a
 * stranger.
 */
export async function resolveCapitalAccess(
	user: AuthUser,
	book: CapitalBook,
	ownerDiscordId: string,
): Promise<CapitalAccessContext> {
	const platformAdmin = isPlatformAdmin(user, ownerDiscordId);
	const tornId = await resolveTornId(user);

	const roleByInvestor = new Map<string, CapitalAccessRole>();
	const addPortfolio = (investorId: string, role: CapitalAccessRole) => {
		roleByInvestor.set(
			investorId,
			strongestRole(roleByInvestor.get(investorId), role),
		);
	};

	// 1. Investors this account owns directly (their personal lots).
	const ownedInvestorIds: string[] = [];
	if (tornId) {
		const owned = await db
			.select({ id: capitalInvestors.id })
			.from(capitalInvestors)
			.where(
				and(
					eq(capitalInvestors.book, book),
					eq(capitalInvestors.tornId, tornId),
					eq(capitalInvestors.status, "active"),
				),
			);
		for (const investor of owned) {
			ownedInvestorIds.push(investor.id);
			addPortfolio(investor.id, "investor");
		}
	}

	// 2. Contact links: a faction's admins see that faction's portfolio.
	const identityConditions = [];
	if (tornId) {
		identityConditions.push(eq(capitalInvestorContacts.tornId, tornId));
	}
	if (user.discordId) {
		identityConditions.push(
			eq(capitalInvestorContacts.discordId, user.discordId),
		);
	}
	if (identityConditions.length > 0) {
		const contacts = await db
			.select({
				investorId: capitalInvestorContacts.investorId,
				role: capitalInvestorContacts.role,
			})
			.from(capitalInvestorContacts)
			.innerJoin(
				capitalInvestors,
				eq(capitalInvestors.id, capitalInvestorContacts.investorId),
			)
			.where(
				and(
					eq(capitalInvestorContacts.book, book),
					eq(capitalInvestors.status, "active"),
					or(...identityConditions),
				),
			);
		for (const contact of contacts) {
			addPortfolio(contact.investorId, contactAccessRole(contact.role));
		}
	}

	// 3. Explicit access rows.
	const accessConditions = [];
	if (user.discordId) {
		accessConditions.push(eq(capitalAccess.discordId, user.discordId));
	}
	if (tornId) {
		accessConditions.push(eq(capitalAccess.tornId, tornId));
	}
	let accessRole: CapitalAccessRole | undefined;
	let accessInvestorCovered = false;
	if (accessConditions.length > 0) {
		const rows = await db
			.select()
			.from(capitalAccess)
			.where(and(eq(capitalAccess.book, book), or(...accessConditions)));
		for (const row of rows) {
			const role = normalizeAccessRole(row.role);
			accessRole = strongestRole(accessRole, role);
			if (row.investorId) {
				if (ownedInvestorIds.includes(row.investorId)) {
					accessInvestorCovered = true;
				}
				addPortfolio(row.investorId, role);
			}
		}
	}

	const portfolios: CapitalPortfolioAccess[] = [
		...roleByInvestor.entries(),
	].map(([investorId, role]) => ({ investorId, role }));

	// The platform owner still resolves to the operator when nothing else is
	// linked, so the owner's /me portfolio and alert preferences work.
	if (platformAdmin && portfolios.length === 0) {
		const [operator] = await db
			.select({ id: capitalInvestors.id })
			.from(capitalInvestors)
			.where(
				and(
					eq(capitalInvestors.book, book),
					eq(capitalInvestors.kind, "operator"),
				),
			)
			.limit(1);
		if (operator) {
			portfolios.push({ investorId: operator.id, role: "admin" });
		}
	}

	const overallRole = portfolios.reduce<CapitalAccessRole | undefined>(
		(current, portfolio) => strongestRole(current, portfolio.role),
		accessRole,
	);
	const first = portfolios[0];

	if (platformAdmin) {
		return {
			user,
			tornId,
			role: "admin",
			investorId: first?.investorId ?? null,
			isAdmin: true,
			portfolios,
		};
	}

	// An investor whose access row is missing (an older deposit, or an admin
	// deleting the row) still owns their lots; repair the row quietly.
	if (tornId && !accessInvestorCovered) {
		const ownedId = ownedInvestorIds[0];
		if (ownedId) {
			try {
				await db
					.insert(capitalAccess)
					.values({
						book,
						tornId,
						discordId: user.discordId,
						role: "investor",
						investorId: ownedId,
						note: "Auto-whitelisted on access resolution.",
					})
					.onConflictDoNothing();
			} catch (error) {
				logger.warn(
					`Failed to backfill capital access for Torn #${tornId}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	}

	return {
		user,
		tornId,
		role: overallRole ?? "viewer",
		investorId: first?.investorId ?? null,
		isAdmin: accessRole === "admin",
		portfolios,
	};
}

/** True when the caller may read a lot held by `investorId`. */
export function canReadInvestor(
	access: CapitalAccessContext,
	investorId: string | null,
): boolean {
	if (access.isAdmin) return true;
	if (!investorId) return false;
	return access.portfolios.some(
		(portfolio) => portfolio.investorId === investorId,
	);
}

/**
 * True when the caller may act on (deposit to, withdraw from, configure) a
 * lot held by `investorId`. A `viewer` on that portfolio is read-only even
 * when another portfolio gives the same account a stronger overall role.
 */
export function canManageInvestor(
	access: CapitalAccessContext,
	investorId: string | null,
): boolean {
	if (access.isAdmin) return true;
	if (!investorId) return false;
	return access.portfolios.some(
		(portfolio) =>
			portfolio.investorId === investorId && portfolio.role !== "viewer",
	);
}

export function canReadCapital(access: CapitalAccessContext): boolean {
	return (
		access.isAdmin ||
		access.role === "admin" ||
		access.role === "investor" ||
		access.role === "viewer"
	);
}

export function canInvestCapital(access: CapitalAccessContext): boolean {
	return (
		access.isAdmin || access.role === "admin" || access.role === "investor"
	);
}
