# Torn City cache opening — expected-value research (28 Dec 2026)

**Question:** Is opening Weapons/Armor Caches something I should pursue?

**Short answer:** Not as a money-maker at today's prices. If you already own caches, selling them has a higher expected payout than opening them. If you enjoy the gamble, treat the purchase price as entertainment spend and set a budget.

**Captured:** 28 Dec 2026, 11:12–11:21 UTC (12:12–12:21 Africa/Lagos). Torn Item Market cache book stamps were about 09:28–09:33 UTC. All numbers are Torn dollars.

## Results

Expected value is after the 5% Item Market sales tax, and includes the value of scrapping low rolls for Bunker Bucks (single-bonus floor only, so double-bonus rolls are upside I did not count). "Ask" is the cheapest current listing for the sealed cache.

| Cache             | Cheapest ask | Expected net value | Expected P/L if bought at ask | Expected ROI | Chance the result covers the ask | Median net result |
| ----------------- | -----------: | -----------------: | ----------------------------: | -----------: | -------------------------------: | ----------------: |
| Armor Cache       |      $336.8M |            $304.6M |                       −$32.3M |        −9.6% |                             8.7% |            $77.0M |
| Melee Cache       |      $154.0M |             $84.1M |                       −$69.8M |       −45.4% |                             7.5% |            $36.8M |
| Small Arms Cache  |      $129.1M |             $50.8M |                       −$78.3M |       −60.7% |                             2.7% |            $26.6M |
| Medium Arms Cache |      $240.0M |            $110.9M |                      −$129.1M |       −53.8% |                             3.4% |            $61.3M |
| Heavy Arms Cache  |      $450.0M |            $147.3M |                      −$302.7M |       −67.3% |                             2.8% |            $85.9M |

- **Armor is the least bad, and it is still marginal to negative.** At current asks it is about a 10% expected loss. The valuation is also sensitive: valuing every armor outcome at the cheapest current asking prices for that exact piece (rather than at recent completed-sale prices) gives about $335.3M after tax — essentially break-even vs. the $336.8M ask. There is no safe margin in either reading.
- **Weapon caches are clearly negative.** Even crediting a Bunker Bucks floor, expected value is 45–67% below the ask. If you used the (more generous) color mix seen in recent weapon sales instead of the 90/9/1 base case below, they would still lose 36–64% of the ask.
- **Selling beats opening if you already own one.** Selling an Armor Cache at the current ask nets about $320.0M after tax, vs. $304.6M expected from opening it. The gap is larger for every weapon cache.
- **The distribution is a lottery, not a grind.** For Armor Cache, 90% of opens are yellow gear and the median outcome is about $77M; 8.7% of outcomes cover the asking price, driven by orange/red rolls. Only about 3% of Small Arms and Heavy Arms outcomes cover their asks.

## What is behind the odds

Torn's current odds disclosure says:

- **Armor Cache (1118):** one armor piece per cache. Quality tier is rolled first (Yellow 90%, Orange 9%, Red 1%), then a piece is chosen uniformly within that tier. In the published table that is 4.50% per Assault/Dune/Riot/Spectre piece, 0.45% per Delta/Marauder/Sentinel/Vanguard piece, and 0.20% per EOD piece.
- **Melee (1119):** 32 weapons, 3.13% each.
- **Small Arms (1120):** 27 weapons, 3.70% each.
- **Medium Arms (1121):** 19 weapons, 5.26% each.
- **Heavy Arms (1122):** 10 weapons, 10.00% each.

Weapon quality color is not separately disclosed on the current odds page, and the Torn Wiki says the exact orange/red percentages are still unconfirmed. **I used 90/9/1 for weapons as the base case** because that is the only published quality-tier roll (from Armor Cache). As a check on how much to trust sale mix: Armor's published 90/9/1 drop mix shows up as 84/15/1 in completed sales, because expensive orange gear trades more often. I also used the 30-day weapon sale mix directly as an intentionally generous sensitivity check; even that left weapon EV 36–64% below the ask. The conclusion does not rely on the 90/9/1 assumption being exact: it would take roughly 45–93% orange (with red fixed at 1%) for a weapon cache to break even in this model.

## Bunker Bucks floor

Big Al's Bunker turns unwanted advanced gear into Bunker Bucks (Pistol/SMG 4, melee 6, shotgun/rifle 10, machine gun/heavy artillery 14, armor 12; orange is ×3, red ×9; two-bonus orange is ×4.5 and two-bonus red ×13.5). The best current Bunker Buck cash value is via the cheapest Small Arms Cache at about **$6.13M per BB after tax**, and I credited only the single-bonus floor. That floor helps low rolls but does not close the gap: the strongest cache is still Armor, at roughly −10% after tax.

## Method and limits

- Took the official odds from the open Torn rules page (28 Dec 2026 snapshot).
- Pulled live Torn API v2 Item Market listings for all 5 cache IDs and all 133 outcomes. For weapons, filtered with `bonus=Any` so ordinary, unbonused weapons were excluded. Armor is already advanced-only. Used all pages available for each book.
- Valued outcomes using the 30-day median completed Auction House sale for that item and rarity (TornVault), falling back to its all-time median or the current median ask for sparse samples. For Armor Cache, the same source gave one blended median per piece because its quality is fixed by the set.
- Compared with the cheapest current cache ask. To buy and resell through Item Market, subtract 5% sales tax from the outcome value; the cache purchase itself has no tax. A fee-free Bazaar would improve the answer (Armor gross EV is about $320.6M, still below the $336.8M ask) but not change the sign.
- Completed Auction House sales are a better sell-side signal than asking prices — many listings never sell at their ask. For example, the median yellow Axe ask is $100M while its 30-day median completed sale is $52.6M. An optimistic "sell at the median current ask" model makes Melee and Heavy look slightly positive, but that is not money that is clearing today.
- This is a snapshot, not price advice. Caches are thin markets and move with ranked-war supply. The depth at the best ask was: Armor 98 units at $336.8M; Melee 84 at $154.0M; Small Arms 1 at $129.1M then 100 at $135M; Medium 100 at $240M; Heavy 27 at $450M. (The odds page says "Swiss Army Knife" while the current item catalog calls the melee item "Swedish Army Knife"; those were treated as the same 224 item.)

## Decision rules

- **If the cache is already yours:** sell it. At current prices I would not open Armor for expected profit and I would definitely not open weapon caches.
- **If you are buying:** the base-case break-even purchase prices are about Armor $304.6M, Melee $84.1M, Small Arms $50.8M, Medium $110.9M, Heavy $147.3M. Today's asks are above all five. At a real discount and a fee-free Bazaar, Armor could become marginal; that is a sourcing edge, not an opening edge. Recheck prices before acting.
- **If you want the thrill:** use a fixed spend and assume you will lose it. The expected loss per Armor Cache is smallest; the rare-hit chance is the reason to play, not the expected return.

## Update — the two Armor Caches opened at 11:27 and 11:34

You reported two Armor Cache purchases from Chanti's bazaar at $319.5M each ($639M total), yielding Spectre Pants (Imperceptible) at about $80M and Sentinel Helmet (Immutable) at about $2.3B.

- At your $80M / $2.3B marks, gross value is about $2.38B: **+$1.74B before fees**, or about **+$1.62B after the 5% Item Market tax** (254% on the $639M spent). At the time of the check, TornVault's 30-day bonus-specific medians were $81M for Spectre Pants (Imperceptible; 87 matches) and $2.6755B for Sentinel Helmet (Immutable; 12 matches); marking at those would be about $2.62B after tax, or about +$1.98B.
- This was a tail outcome: Sentinel Helmet is a 0.45% draw per Armor Cache (1 in 222), and the chance of at least one in two opens is about 0.9%. It is exactly the kind of outcome that produces the 8.7% "covers the asking price" rate in the table above.
- It does not change the expected value of the next cache. At $319.5M, my Armor EV with the 5% tax was −$14.9M per open; with fee-free Bazaar exits it was roughly break-even ($320.6M EV vs. $319.5M cost). The profitable result is variance, not evidence the edge turned positive. Locking in the Sentinel Helmet sale and keeping any further play to a fixed entertainment budget is the consistent move.

## Sources

- [Torn odds disclosure — Armor Cache](https://www.torn.com/rules.php#tab=odds_disclosure&part=armor_cache) (also `melee_cache`, `small_arms_cache`, `medium_arms_cache`, `heavy_arms_cache`)
- [Torn Wiki — Big Al's Bunker](https://wiki.torn.com/wiki/Big_Al%27s_Bunker)
- [Torn Wiki — Weapon Bonus](https://wiki.torn.com/wiki/Weapon_Bonus) (quality odds caveat)
- [Torn Wiki — Item Market](https://wiki.torn.com/wiki/Item_Market) (5% sales tax)
- [TornVault — Methodology](https://tornvault.app/methodology) and the per-item `/item?id=…` completed-sale pages
- Torn API v2 `/market/{id}/itemmarket` listings (fetched 28 Dec 2026)
