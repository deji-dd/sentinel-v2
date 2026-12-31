# Is Torn trading worth it? — 31 December 2026

**Bottom line: no, not as a profit-first, broad price-list trader.** The 97–100% market-value (MV) offers are the market, not an edge. Once you account for the best live competing bid and the cheapest bazaar listing, the median paper margin is negative. The one real positive spread I found is a **bazaar-arbitrage/sniping** business, and the visible pool is small and operationally expensive.

If you want to play with it, run a small automated pilot; do not build a 900-item list and do not commit $1B first.

Data window: 16:37–17:05 UTC on 31 December 2026 (17:37–18:05 Africa/Lagos). All amounts are Torn dollars.

## Snapshot and your hurdle

- **Liquid capital:** about **$1.006B** ($1B vault + $6.3M wallet). Net worth: **$134.18B**.
- **You already own an open bazaar**, so the 250-point cost is sunk. The two current listings are not included in the trade numbers below.
- **Bank opportunity cost:** the current 90-day bank quote is 48.97% base APR. Your existing 90-day deposit earned $362.2M on a $2B principal, which implies the 1.5× bank-interest multiplier: **73.45% effective APR**. On $1B that is **$2.01M/day** of foregone passive income. The tables below use that as the hurdle.
- **Fees:** the item market charges the seller 5% (plus 10% if anonymous); a bazaar charges neither. That is real, but it is already why bazaar prices sit where they do. It is not an additional hidden edge.

## What counts as 97%+?

I compared **2,067 live item-price-list offers from three recently active traders** with Torn's current MVs. Across all quoted items, the median offer was **85.0% MV**, and only **7.1%** of lines offered 97% or more.

The 97–100% claim is directionally right, but only for the goods that already have the most competition:

| Category      | Median buy offer | Share of offers ≥97% MV |
| ------------- | ---------------: | ----------------------: |
| Flowers       |            99.0% |                     75% |
| Plushies      |            99.5% |                     72% |
| Energy drinks |            98.5% |                     67% |
| Boosters      |            97.0% |                     52% |
| Candy         |            90.3% |                      0% |
| Medical       |            91.9% |                      0% |
| Enhancers     |            90.0% |                      0% |

The unrestricted Trading Post shows the same thing: strong shops advertise near-MV prices and have years of posts and thousands of ratings. One active thread alone had 7,770 posts and 106,685 views. That is who you would be trying to outbid.

## The shop economics do not clear the bank hurdle

I restricted the transaction analysis to **188 stackable consumables** (flowers, plushies, drugs, boosters, energy drinks, medical items, candy, alcohol, collectibles, artefacts, enhancers, supply packs). Weapons and armour were deliberately excluded: their bonuses and stats make “MV” a poor comparison. **187 had a usable bazaar floor and active buy offer**.

| Measure                                               |                                Result |
| ----------------------------------------------------- | ------------------------------------: |
| Median bazaar floor                                   |                          **99.0% MV** |
| Median top active buy offer                           |                          **99.2% MV** |
| Top offer at ≥97% MV                                  |                         **153 / 187** |
| Median number of active buy offers per item           |                                **98** |
| If you pay the top offer and sell at the bazaar floor |                     **−0.71% median** |
| Positive paper retail margin                          |                              77 / 187 |
| Median of those positive margins                      |                             **1.93%** |
| Margin above 3%                                       |                              24 / 187 |
| Margin above 5%                                       |                              12 / 187 |
| Margin above 10%                                      | 3 / 187 (all one-unit, thin listings) |

“Pay the top offer, sell at the bazaar floor” is the optimistic case for a price-list trader: it assumes you can win supply at the current best price and get the current cheapest shelf price without a price war.

At your effective bank rate, a round trip must beat this clock:

| Gross margin | Days to break even with the bank (simple, $1B) |
| -----------: | ---------------------------------------------: |
|           1% |                                       5.0 days |
|           2% |                                       9.9 days |
|           3% |                                      14.9 days |
|           5% |                                      24.8 days |
|          10% |                                      49.7 days |

The median positive retail margin is 1.93%, so it needs to complete in **under roughly 10 days** to beat simply leaving the money in the bank. That is before your own time, price moves, and the possibility that the bazaar listing does not sell.

The only >10% paper margins were **Anniversary Present** (one $400M listing, top bid $276M, only three listings total), **PCP** (one listing at $7,423, top bid $6,263), and **Keg of Beer** (one listing at $6.79M, top bid $5.83M). These are thin, one-unit anomalies, not a scalable supply channel.

I also checked the other obvious route: buying the cheapest item-market listing and relisting in a bazaar. Only **23 / 187** items had an item-market ask below the bazaar floor. The median positive gap was **1.2%**; the three larger ones (Zip Wallet, Anniversary Present, Bag of Bloody Eyeballs) were again driven by one cheap listing, not broad supply. It is the same thin edge in a different place.

## The only positive spread is bazaar sniping — and it is small

There were **106 / 187** items where the top active buy offer was above the cheapest bazaar listing. I then fetched the actual bazaar depth for 89 of those candidates.

| Bazaar-to-buyer arbitrage at the snapshot                  |                      Result |
| ---------------------------------------------------------- | --------------------------: |
| Listings below the top offer                               |            **850 listings** |
| Units available below the top offer                        |                  **67,039** |
| Cash needed to buy all of them                             |                 **$9.098B** |
| Gross profit if every top buyer accepts unlimited quantity |                 **$17.64M** |
| Return on that capital                                     |                  **0.194%** |
| Same pool at the bank (at 73.45% effective APR)            | **under 1 day of interest** |

**Xanax alone is $8.41M of the paper profit** and requires $8.08B to capture: the top bid was $859,121, the cheapest listings were $856,400, 9,419 units were available below the bid, and the blended gross return was only 0.10%.

Excluding Xanax, the entire depth-checked pool was $9.24M gross on $1.014B — about **0.91%** — spread across **835 bazaar purchases**. That would only beat the bank on $1B if you cleared everything in **under about 4.5 days**, and that assumes the top bidder accepts the quantity and nobody else takes the listings first.

This is the important distinction:

- **Price-list trading:** you need sellers to accept your bid. The current top bid is already ~99% MV, and the retail floor is also ~99% MV. The median trade loses before your time.
- **Bazaar sniping:** you buy a specific cheap listing and immediately sell it to an existing buyer. The edge exists, but it is currently a low-yield, high-maintenance, speed-and-automation game. It is not passive, and the visible pool is small relative to the capital and effort.

## Recommendation

**Do not start with a broad price list.** You would be entering the most crowded part of the market, competing with roughly a hundred active buyers per item, at margins that do not clear a 73% effective bank rate.

If you still want to try, do this instead:

1. Make it a **30-day, $50–100M pilot**, not a $1B commitment.
2. Pick **3–5 items only**, using the stackable data (not weapons/armour). Use the live top bid as your exit and the live bazaar floor as your competition; do not trust stale listings.
3. Only take a trade when the top bid is at least **5–10% above your all-in entry**, or when you have evidence the item actually sells through in days, not weeks.
4. Log every hour. After 30 days calculate **actual profit ÷ (capital × days)** and **profit per hour**. If it does not beat the bank alternative after your time, stop.
5. Do not build the big list, do not buy inventory just because a theoretical spread exists, and do not count a one-unit listing as a business.

The rational profit-first answer is **no**. The honest caveat is that the bazaar-sniping side may be a fun small money-maker if you automate it; the data does not show a scalable edge that justifies treating it as a serious income stream.

## Method and limitations

- The Trading Post was read through `/v2/forum/10/threads` and sample thread posts; the item catalog through `/v2/torn/items`; item market, item history, bank and player finance through Torn v2. Bazaar floor and active-buy offers came from [Weav3r's public marketplace/trader API](https://weav3r.dev/api-docs.html), because Torn's own `/market/bazaar` only returns a directory. That directory showed the top 10 grossing bazaars reporting **$1.017T in weekly income** (the #1 reported $182.6B) and a top bazaar with **4,978 weekly customers** — useful scale context, but not prices.
- The three price-list snapshots were the [04doolant](https://tornexchange.com/prices/04doolant/), [Smez](https://tornexchange.com/prices/Smez/) and [Torninbetween](https://tornexchange.com/prices/Torninbetween/) public lists, last updated 24–27 minutes before capture and last traded 1–4 hours before capture. Two more lists were checked but had last traded days earlier and were excluded from the headline quote statistics.
- **No official bazaar listing API exists.** Weav3r is crowd-sourced and its “buy offer” is an advertised price, not a guarantee of quantity, acceptance or availability. The “depth pool” is therefore an upper bound before buyer limits, sniping and time. We fully depth-checked 89 of 106 positive candidates; 17 smaller candidates were skipped after service throttling, and were mostly tiny per-unit spreads.
- Torn's item-history endpoint has no trade-volume field. I therefore cannot estimate true sell-through, repeatability or expected calendar holding time. The book snapshot is a point-in-time check, not a forecast.
- The 5% item-market tax and the absence of bazaar tax are included qualitatively. Direct trading is assumed to be fee-free. No value is assigned to your time; the pilot is the only way to measure it.
- Full item-level results: [2026-12-31-trading-feasibility.csv](/Users/mac/Dev/Repos/sentinel-v2/reports/2026-12-31-trading-feasibility.csv).

### Sources

- [Torn API documentation](https://www.torn.com/swagger.php#/)
- [Torn Item Market wiki](https://wiki.torn.com/wiki/Item_Market)
- [Torn Bazaar wiki](https://wiki.torn.com/wiki/Bazaar)
- [Torn Bank wiki](https://wiki.torn.com/wiki/Bank)
- [Trading Post, category 10](https://www.torn.com/forums.php#/p=threads&f=10)
- [Weav3r API docs](https://weav3r.dev/api-docs.html)
