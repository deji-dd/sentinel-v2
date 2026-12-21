# Blasted Stocks — public risks & terms

Current as of 21 December 2026. Copy-paste version for posts/DMs, followed by
a fuller wording. Keep the "not a forecast / game, not financial advice" line
with any performance figure.

## Copy-paste post

> **Blasted Stocks — a managed Torn City stock fund**
>
> Transparent unit price, history and closed trades: https://stocks.blasted-labs.tech
>
> New investor entry opens 1 January 2027 at 00:00 UTC.
>
> First deposit: 1,000,000,000 minimum. Later deposits can be any positive amount.
> Payout cadences: daily, weekly or monthly. Scheduled payout fee: 25% / 15% /
> 5% of profit respectively. Withdrawals: 10% of profit. No exit fee is currently
> charged.
>
> This is a game fund, not financial advice. Trading can lose money, returns are
> not guaranteed, and past performance is not a promise. Withdrawals may take
> time if positions need to be sold. Only invest what you can afford to lose.

## Risks

- **Torn City is a game.** This is not a real-world financial product or
  investment advice.
- **You can lose money.** Stock prices can fall sharply, gap or become hard to
  sell. Stops do not guarantee an exit price.
- **No guaranteed returns.** Backtests and short live records are not
  predictions. Annualised figures such as CAGR can look large because the
  record is short; past performance is not a promise of future results.
- **Liquidity risk.** If the fund does not hold enough cash for a withdrawal,
  it may have to sell positions first, at a loss or over several steps. A
  withdrawal can therefore take time and may be paid in parts.
- **Operator risk.** You rely on the fund operator to trade, keep the records
  and process requests. The accounting is the operator's record of a game fund
  and is not independently audited. Anyone with access to your Discord account
  may be able to manage or withdraw your position.
- **Operational risk.** Torn, Discord, the website or the fund's alerts can be
  interrupted by outages, bugs or data errors.
- **Fees reduce returns.** A performance fee is charged only on profit. The
  current scheduled-payout schedule is daily 25%, weekly 15%, monthly 5% of
  profit depending on your chosen cadence; withdrawals use one flat 10% of
  profit. No exit fee is currently charged.

## Terms

- **Eligibility.** You must follow Torn City's rules. The operator may decline,
  limit or delay a deposit or withdrawal.
- **Entry date.** New investor entry opens 1 January 2027 at 00:00 UTC.
  Existing investors (any existing lot) and the operator may deposit before
  then.
- **Deposit minimum.** A new non-operator investor's first live-book deposit
  must be at least 1,000,000,000. Once an investor has a lot,
  later deposits can be any positive amount.
- **Unit price.** Deposits and withdrawals issue or redeem units at the
  current unit price (NAV per unit), so they do not change the unit price.
- **Payouts.** You choose a payout cadence; it is an investor-level setting,
  and new deposits use it immediately. A cadence change takes effect for each
  active lot after its current payout period settles, so that period keeps the
  cadence and fee rate it started with. A period must accrue at least half a
  cadence before it can settle. Cash payouts are rounded down to whole
  dollars; the sub-dollar remainder stays in your lot. Payouts can be taken in
  cash or reinvested, depending on your payout mode.
- **Performance fee.** Charged only on a positive profit portion and waived on
  a loss. Scheduled payouts use your chosen cadence rate (current rates: daily
  25%, weekly 15%, monthly 5% of profit). Withdrawals use one flat 10% of the
  profit portion, whatever the cadence. The fee is shown on the fund page and
  in the withdrawal quote, and is applied when a payout or withdrawal is
  settled.
- **Withdrawals.** A withdrawal is quoted first; the quote is locked for 15
  minutes and the request uses those exact values. A request cannot exceed
  the lot's available value. If the fund is short of cash, the request is
  queued while positions are sold. Net cash is rounded down to whole dollars;
  the remainder stays in your lot. An expired quote needs a fresh quote.
- **Disclosure.** The public page publishes rates, percentages and closed
  trades after a delay. Private cash amounts, open positions and trade sizes
  are not published.
- **Changes.** The fee schedule and these terms may be updated; the current
  version on the fund page/desk applies. Check the fund page before investing.
- **No advice.** Nothing here is financial, legal or tax advice.

## Notes for the operator

- Live fee configuration at the time of writing: performance fee enabled;
  scheduled-payout fees daily 25%, weekly 15%, monthly 5%; flat withdrawal fee
  10% (`withdrawalPerformanceFeeBps = 1000`); exit fee 0 bps.
- Entry date: the 1 January 2027 at 00:00 UTC date (`CAPITAL_ENTRY_OPENS_AT_ISO`)
  is a public-facing announcement (public page banner and terms image) only. It
  is not enforced on operator-recorded deposits: the desk may record a deposit
  for any investor at any time, including a new investor's first.
- The first-deposit minimum is enforced by the live deposit path (new
  non-operator investor, no prior lot) and applies to live-book deposits only;
  the paper book stays a test fixture. The operator account is exempt.
- The canonical, auto-generated version of these risks and terms is
  https://stocks.blasted-labs.tech/terms.png (or `/terms.svg`), built from the
  live config so fees, limits and the entry date stay in sync. This markdown
  file is the source wording to keep aligned.
- Do not advertise annualised returns without the record length and the
  "not a forecast" qualification. The live record is short; quote the simple
  since-first-fill return and days instead.
