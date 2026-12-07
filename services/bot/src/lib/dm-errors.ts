/**
 * Whether a Discord delivery failure means the recipient's DMs are
 * closed (or they blocked the bot), as opposed to a failure on our side.
 *
 * Discord reports a closed DM channel as `50007`/`50278`. That is the
 * expected outcome for someone who has DMs disabled or has never opened
 * a conversation with the bot, so distributors report it as a warning
 * rather than an error — and it must never be retried, because nothing
 * about the next cycle would change it.
 */
export function isDmClosedError(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const code = (error as { code?: unknown }).code;
	return code === 50007 || code === 50278;
}
