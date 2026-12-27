# Blasted Stocks — ML challenger experiments (exploratory)

**Date:** 2026-12-27
**Status:** exploratory research; no production change. ML stays disabled (`ml_enabled = false`).

This follows [the production check](2026-12-27-prod-stocks-check.md) and tests the
three “next move” ideas on the current data: a meaningful confidence floor,
probability-weighted sizing, and a magnitude target — plus a few extras (blend
weight, the four research-only regime features, simple interactions, top-k).

## Method

- Read-only pull of production `capital_market_candles` (daily, all 35 stocks,
  2021-04-15 → 2026-12-27) into the local research DB; no production writes.
- Ran the current HEAD trainer on that data to get a fresh baseline. It builds
  9,299 rule-eligible candidates (2021-07-04 → 2026-12-07; a 20-day label needs
  future candles), with 5 purged walk-forward folds (5,010 OOS rows) and a final
  1,853-row holdout.
- Reproduced the same final holdout model (same feature vector, same chosen L2=5,
  same Platt scaling). Verification: holdout AUC **0.5729**, exactly matches the
  trainer's holdout evaluation.
- Every strategy is scored the same way as the trainer: on holdout dates every
  20 days, take that day’s top 5 eligible candidates, hold 20 days, average their
  fee/net triple-barrier returns → 19 non-overlapping blocks → CAGR / Sharpe /
  MaxDD. Paired comparisons use the same 19 blocks (paired t on block-level
  return differences, uncorrected; a two-sided p is shown).
- **This is a search over many variants on one holdout, so the p-values are
  descriptive, not confirmatory.** The holdout has been looked at before.

## 1. Refreshed baseline (new data, current code)

| Metric                |  Rule (top-5) | Model (top-5 by probability) |
| --------------------- | ------------: | ---------------------------: |
| CAGR                  |        15.09% |                       15.47% |
| Sharpe                |          4.51 |                         4.23 |
| Max drawdown          |         1.05% |                        1.51% |
| Hit rate (blocks)     |           79% |                          79% |
| 95% bootstrap CI CAGR | [8.0%, 22.0%] |                [8.1%, 23.1%] |

Holdout quality: AUC 0.573 (folds 0.535–0.615), calibration error 0.026, Brier
0.209, log loss 0.609, base hit rate 30.5%. Fold AUCs: 0.535, 0.537, 0.608, 0.584,
0.615. OOS (walk-forward) AUC 0.659. Gates pass → shadow-safe.

Paired diff, model minus rule: **+0.018 pp per block (t 0.33, p 0.74)** — a tie,
not a win. PBO 0.614 (thin sample, unreliable); deflated Sharpe 0.99.

This differs from the 3.59% vs 4.97% in the 13:00 UTC production check because
that used the older run/data; the new label adds 31 candidates and a fresh
holdout. **The conclusion does not change: no demonstrated edge.**

## 2. Confidence floor — no monotone gain

`ml_min_confidence` currently 0.25 (would reject only 3.8% of live predictions).

| Floor | Candidates kept | Blocks |  CAGR | Sharpe |
| ----: | --------------: | -----: | ----: | -----: |
|  0.00 |           1,853 |     19 | 15.5% |   4.23 |
|  0.25 |           1,795 |     19 | 16.6% |   4.68 |
|  0.29 |           1,389 |     19 | 15.7% |   4.29 |
|  0.30 |           1,249 |     19 | 14.9% |   3.88 |
|  0.35 |             534 |     15 | 13.4% |   2.66 |
|  0.39 |             187 |      6 | 21.5% |   4.97 |
|  0.40 |             155 |      4 | 12.8% |   3.27 |

0.25 vs no floor: +0.072 pp/block, p 0.35. Above ~0.32 the sample collapses
(15 → 6 blocks), so the “21.5%” at 0.39 is a handful of blocks and not evidence.
**No floor beats the baseline with any confidence.**

## 3. Probability-weighted sizing — no gain

Within the top 5 by probability, weight each name by the model probability
instead of equal weight (all 19 blocks):

| Weighting                      |   CAGR | Sharpe | MaxDD |
| ------------------------------ | -----: | -----: | ----: |
| equal (model top-5)            | 15.47% |   4.23 | 1.51% |
| ∝ probability                  | 15.57% |   4.26 | 1.55% |
| ∝ probability²                 | 15.64% |   4.26 | 1.59% |
| ∝ probability⁴                 | 15.71% |   4.15 | 1.68% |
| ∝ edge (p − base-rate)⁺        | 15.15% |   3.34 | 2.31% |
| rule top-5 weighted by model p | 15.30% |   4.52 | 1.17% |

Every variant is inside noise; stronger tilts give lower Sharpe. Sizing by model
confidence does not create an edge here.

## 4. Blend weight — current 0.25 is not supported

Engine blend: `ruleScore·(1−w) + 100·probability·w`, top 5.

|                     w |   CAGR | Sharpe |
| --------------------: | -----: | -----: |
|         0 (pure rule) | 15.09% |   4.51 |
|                  0.10 | 14.58% |   4.15 |
| 0.25 (current config) | 14.75% |   4.13 |
|                  0.50 | 15.62% |   4.24 |
|                  0.75 | 15.20% |   4.14 |
|        1 (pure model) | 15.47% |   4.23 |

All differences are noise (p 0.32–1.0). If ML were ever enabled, the current
0.25 is not the best point, but nothing here justifies picking another.

## 5. Extra features / interactions — no gain

Trained with the same walk-forward protocol and L2 choice:

| Features                     | Fold mean AUC | Holdout AUC | Top-5 CAGR |
| ---------------------------- | ------------: | ----------: | ---------: |
| 12 deployment features       |        0.5756 |      0.5729 |     15.47% |
| + 4 research regime features |        0.5654 |      0.5683 |     14.98% |
| + 4 hand-made interactions   |        0.5747 |      0.5712 |     15.47% |

None improves. The four “research-only” regime features were never wired in; this
confirms that was the right call.

## 6. Magnitude target — the most interesting ML variant, still not a win

Ridge regression on the same 12 features and split, but predicting the continuous
20-day net forward return instead of the binary barrier label. L2 chosen on fold
mean rank-IC (grid up to 50; results ~flat at 0.091).

- Holdout rank-IC **0.108**; top-5 block CAGR **16.22%**, Sharpe 4.38, MaxDD 1.51%.
- vs rule top-5: +0.054 pp/block, t 0.92, p **0.36** → not significant.
- It looks slightly better on CAGR than the classifier, but worse on Sharpe and
  the difference is noise. This is a lead at best, not a result.

## 7. Side finding: rule top-3 vs rule top-5

Scanning top-k (an unregistered diagnostic) produced the only nominal hit:

| k (rule, equal weight) | Holdout CAGR | Holdout Sharpe | Fold CAGRs                   |
| ---------------------: | -----------: | -------------: | ---------------------------- |
|                      1 |       15.31% |           2.74 | 15.5, 23.9, 19.6, 20.9, 22.3 |
|                      2 |       18.96% |           4.40 | 15.7, 17.6, 12.6, 9.3, 24.2  |
|                      3 |   **19.03%** |       **5.70** | 18.9, 5.9, 14.1, 7.2, 18.9   |
|    5 (current harness) |       15.09% |           4.51 | 13.2, 6.1, 14.0, 6.1, 18.0   |
|                     10 |       15.43% |           4.67 | 15.2, 5.5, 13.4, 5.7, 16.5   |

Holdout paired top-3 − top-5: +0.186 pp/block, p 0.007 **uncorrected**; pooled
across the 5 folds + holdout: +0.103 pp/block, t 1.98, positive in only 36/74
blocks. k=1 looks great in folds and poor on holdout. This is a top-k scan after
the fact and is not actionable from this holdout. It is a deterministic-rule
lead, not an ML one.

## Verdict

1. **No ML challenger tested here beats the rule with statistical support.**
   Confidence floors, probability sizing, extra features, interactions, blend
   weight, and the magnitude target all fail to clear the same-block paired test.
2. Keep `ml_enabled = false`; let the active shadow model accumulate its 200
   evaluated predictions. Do not rotate or edit it.
3. If anything is worth a fresh, pre-registered test, it is the **rule top-3
   lead** — on new forward data, not this holdout. Everything else should go back
   in the drawer.
4. No production writes were made; changes were limited to the local research DB
   (daily candles refreshed from prod, one local training run record). The
   scratch analysis scripts were temporary and have been removed; the local
   candle backup table was dropped after the run.

### Caveats

- Multiple comparisons: ~25 strategies on 19 blocks; a p of 0.05 is expected by
  chance, and these p-values are not adjusted.
- The holdout is small (19 non-overlapping 20-day blocks, 1,853 candidates) and
  has been evaluated in earlier runs — treat it as reused, not pristine.
- Block returns are averages of top-5 20-day triple-barrier returns; they ignore
  position caps, liquidity, delay beyond the fixed 5 bps and other live-engine
  frictions.
- Numbers are annualised from 19 blocks (`backtestMetrics`), so CAGR/Sharpe move
  a lot for a small change in block returns.
