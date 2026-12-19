# Capital ladder backtest — 2026-12-18

> **Correction 2026-12-19:** the harness did not decrement `freeCash` after an
> entry, so a multi-signal day could overshoot the 85% equity cap. The raw
> output below is from the pre-fix run. Corrected full-sample baseline (same
> ladder, 35 stocks, 70,626 daily bars through 2026-12-19): **19.86% CAGR /
> 5.60 Sharpe / 1.28% max drawdown / 72.15% average deployment**. Corrected
> comparison tables and the 30% growth experiments are in
> [`2026-12-19-capital-growth.md`](./2026-12-19-capital-growth.md).

Production run from `ssh root@dejis-cloud`, against the live database's daily candles:

- Command: `docker exec -w /app sentinel-worker bun run scripts/capital-ladder-backtest.ts` (the script was copied into the running worker container for the read-only run)
- Dataset: 35 stocks, 70,591 daily candles
- Code: `main` at `7390b25` (script unchanged from that commit)

## KPI band anchors

The bands shown on the public and desk cards are calibrated to this result, not to real-world fund thresholds:

| Metric       | Live no-cap variant | Viable reversal/flow variants |
| ------------ | ------------------: | ----------------------------: |
| CAGR         |              19.94% |                    11.3–20.4% |
| Sharpe       |                5.57 |                     3.28–6.07 |
| Max drawdown |               1.16% |                    0.86–2.02% |
| Calmar       |               ≈17.2 |                      5.6–19.9 |

The equal-weight index has a Sharpe of ~3.5 (`docs/stocks-ml-research.md`). The research note still treats the backtest as an upper bound, so the bands describe position against that test, not a forward promise.

## Raw output

```text
Loaded 35 stocks, 70,591 daily candles.

variant                                          CAGR   Sharpe    MaxDD  Trades    Win%    AvgR   Hold  Deploy
legacy (4% stop, z>=0)                        +18.23%     4.82   -1.41%    2414 +79.78%    0.13     7d +71.20%
live: no position cap (entry -1.25)           +19.94%     5.57   -1.16%    2305 +78.39%    0.42    10d +74.65%
current (entry -1.0, z-exit +1.0)             +19.85%     5.55   -1.13%    1536 +79.49%    0.49    10d +66.97%
current + 10 slots (8.5% weight)              +17.09%     5.95   -0.86%    2169 +78.56%    0.44     9d +64.88%
current + 12 slots (7.08% weight)             +15.16%     6.07   -0.95%    2495 +78.28%    0.41     9d +61.73%
current + z-exit only at +1R                  +17.02%     4.98   -1.67%    1464 +76.98%    0.60    12d +69.16%
entry -1.25                                   +20.39%     5.81   -1.18%    1507 +79.36%    0.50    10d +66.08%
entry -1.25 + score 72                        +20.08%     5.74   -1.18%    1499 +79.12%    0.49    10d +66.03%
entry -1.25 + z-exit +1.5σ                    +18.42%     5.48   -1.16%    1370 +78.10%    0.54    11d +66.68%
entry -1.25 + z-exit at +1R                   +17.74%     5.42   -1.08%    1448 +78.11%    0.62    12d +68.58%
entry -1.25 + z-exit +1R + score 72           +17.73%     5.39   -1.08%    1451 +77.74%    0.62    12d +68.68%
entry -1.25 + z-exit +1R + rescale            +15.17%     5.44   -0.96%    1448 +78.11%    0.62    12d +56.76%
entry -1.5                                    +18.95%     5.48   -1.14%    1452 +79.13%    0.50    10d +64.01%
entry -1.5 + z-exit at +1R                    +16.99%     5.04   -1.40%    1448 +78.04%    0.61    12d +67.10%
entry -1.5 + z-exit +1.5σ                     +18.05%     5.45   -1.18%    1337 +78.46%    0.55    11d +65.18%
entry -1.5 + z-exit +1R + rescale             +14.47%     5.05   -1.19%    1448 +78.04%    0.61    12d +55.15%
entry -1.5 + z-exit +1R + 2.5% stop           +16.97%     4.91   -1.60%    1294 +76.35%    0.58    13d +67.81%
FLOW only (7d shares >= +1%)                  +12.36%     3.53   -2.02%    2073 +64.64%    0.26     7d +70.99%
FLOW only (7d shares >= +2%)                  +16.18%     4.52   -1.69%    1917 +70.27%    0.32     8d +71.58%
DUAL z20 -1.25 + z5 -1                        +18.39%     5.29   -1.56%    1472 +78.80%    0.46    10d +66.88%
FLOW-TILT reversal (flow 50%)                 +20.33%     5.67   -1.25%    1503 +78.98%    0.49    10d +68.40%
no-cap: reversal -1.0                         +18.98%     5.40   -1.11%    2549 +77.56%    0.39     9d +76.63%
no-cap: reversal -1.5                         +20.33%     5.71   -1.37%    2044 +78.96%    0.45    10d +71.73%
no-cap: reversal score 72                     +20.04%     5.64   -1.14%    2266 +78.29%    0.43    10d +74.04%
no-cap: reversal z-exit 1.5σ                  +18.68%     5.40   -1.38%    2271 +76.84%    0.48    11d +77.07%
no-cap: reversal z-exit +1R                   +17.44%     5.00   -1.40%    2522 +76.53%    0.57    12d +79.03%
no-cap: reversal -1.5 + z-exit +1R            +17.99%     5.13   -1.38%    2193 +77.52%    0.58    12d +77.52%
no-cap: FLOW >= +1%                           +11.34%     3.28   -2.02%    3679 +62.79%    0.24     7d +77.49%
no-cap: FLOW >= +2%                           +14.40%     4.05   -1.68%    3086 +67.17%    0.30     7d +76.76%
no-cap: DUAL z20 -1.25 + z5 -1                +19.82%     5.49   -1.29%    2192 +78.15%    0.42     9d +74.60%
no-cap: FLOW-TILT reversal                    +19.70%     5.50   -1.32%    2183 +78.52%    0.43    10d +75.29%
no-cap: momentum (daily proxy)                -23.45%   -11.68  -76.06%    7936 +16.05%   -0.01     2d +42.14%

legacy (4% stop, z>=0): stops 50, targets 0, reversals 2203, trail 0, time 161
live: no position cap (entry -1.25): stops 302, targets 36, reversals 1463, trail 11, time 180
current (entry -1.0, z-exit +1.0): stops 183, targets 33, reversals 919, trail 10, time 131
current + 10 slots (8.5% weight): stops 280, targets 35, reversals 1350, trail 13, time 172
current + 12 slots (7.08% weight): stops 327, targets 34, reversals 1581, trail 12, time 201
current + z-exit only at +1R: stops 160, targets 31, reversals 402, trail 10, time 392
entry -1.25: stops 178, targets 30, reversals 909, trail 11, time 130
entry -1.25 + score 72: stops 179, targets 30, reversals 901, trail 11, time 130
entry -1.25 + z-exit +1.5σ: stops 163, targets 37, reversals 677, trail 14, time 197
entry -1.25 + z-exit at +1R: stops 147, targets 30, reversals 409, trail 7, time 382
entry -1.25 + z-exit +1R + score 72: stops 149, targets 30, reversals 410, trail 7, time 383
entry -1.25 + z-exit +1R + rescale: stops 147, targets 30, reversals 409, trail 7, time 382
entry -1.5: stops 175, targets 34, reversals 857, trail 11, time 128
entry -1.5 + z-exit at +1R: stops 158, targets 28, reversals 404, trail 15, time 371
entry -1.5 + z-exit +1.5σ: stops 153, targets 39, reversals 632, trail 20, time 209
entry -1.5 + z-exit +1R + rescale: stops 158, targets 28, reversals 404, trail 15, time 371
entry -1.5 + z-exit +1R + 2.5% stop: stops 131, targets 29, reversals 312, trail 13, time 432
FLOW only (7d shares >= +1%): stops 243, targets 12, reversals 1537, trail 7, time 102
FLOW only (7d shares >= +2%): stops 223, targets 18, reversals 1380, trail 6, time 93
DUAL z20 -1.25 + z5 -1: stops 186, targets 26, reversals 901, trail 10, time 122
FLOW-TILT reversal (flow 50%): stops 182, targets 30, reversals 898, trail 12, time 130
no-cap: reversal -1.0: stops 343, targets 36, reversals 1625, trail 13, time 204
no-cap: reversal -1.5: stops 256, targets 33, reversals 1279, trail 11, time 163
no-cap: reversal score 72: stops 294, targets 36, reversals 1432, trail 12, time 181
no-cap: reversal z-exit 1.5σ: stops 307, targets 47, reversals 1188, trail 18, time 304
no-cap: reversal z-exit +1R: stops 291, targets 33, reversals 715, trail 11, time 684
no-cap: reversal -1.5 + z-exit +1R: stops 242, targets 33, reversals 608, trail 11, time 617
no-cap: FLOW >= +1%: stops 447, targets 28, reversals 2713, trail 14, time 189
no-cap: FLOW >= +2%: stops 375, targets 30, reversals 2196, trail 15, time 174
no-cap: DUAL z20 -1.25 + z5 -1: stops 286, targets 34, reversals 1399, trail 12, time 168
no-cap: FLOW-TILT reversal: stops 279, targets 34, reversals 1379, trail 10, time 180
no-cap: momentum (daily proxy): stops 368, targets 0, reversals 7474, trail 0, time 50

MIXTURE 50/50: entry -1.25 + FLOW only (7d shares >= +1%)
CAGR +16.33% | Sharpe 5.31 | MaxDD -1.05%
```
