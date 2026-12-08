# New York Session — Trend + Engulfing (EUR/USD, GBP/USD)

Status: **research implementation scaffold; historical results not yet run**  
Branch: `research/ny-session-engulfing-forex`  
Strategy module: `src/lib/engine/strategies/ny-session-engulfing.ts`

## Locked user configuration

- Instruments: EUR/USD and GBP/USD.
- Signal timeframe: M15.
- NY forex session open: 08:00 `America/New_York` (not the 09:30 US equity cash open).
- Scan the first three M15 session candles; a valid two-candle pattern must be entirely after session open, so the engulfing signal can occur on candle #2 or #3.
- Maximum one trade per pair per New York calendar date. The two pairs are independent; two trades total are possible on a date.
- Entry: first executable bid/ask quote after the signal M15 candle closes. Never fill at the signal candle close by assumption.
- Stop: signal candle low minus buffer for BUY; signal candle high plus buffer for SELL.
- Target: 3R measured from the actual entry fill to the stop.
- Risk: 1% of current account equity per trade, subject to pip-value and margin checks.
- Major-news filter: no trade on NFP, CPI and FOMC event dates. The historical event calendar must be sourced, versioned and auditable.

## Baseline operational definitions (explicit assumptions)

The video description is partly discretionary. The following measurable definitions are research assumptions, not facts proven by the video. They are exposed as parameters and must be sensitivity-tested before any result is called representative.

| Concept | Baseline definition |
|---|---|
| Trend | Net movement across the 12 completed M15 bars immediately before 08:00 NY (three hours). |
| Sideways | Skip when absolute three-hour displacement is less than 0.5 × pre-session ATR(14). |
| Bullish / bearish | Positive / negative three-hour displacement beyond that threshold. |
| Small first candle | First candle body no greater than 70% of the engulfing candle body, OR a doji. |
| Doji | Body / full candle range ≤ 20%. |
| Engulfing | Strict real-body engulf: directional second candle's body fully contains the first candle's body and is larger. |
| Oversized stop | Skip when signal-close-to-stop distance exceeds 1.5 × pre-session ATR(14). |
| Stop buffer | 0.2 pip baseline; sensitivity test required. |
| Reward/risk | 3.0R. |

The initial implementation uses a 0.0001 pip size for both pairs. The executable backtest must use instrument metadata for precision and pip value rather than hard-code this assumption in position sizing.

## Data and execution requirements

Primary historical source: Dukascopy M1 bid/ask candles for EUR/USD and GBP/USD. The repository now includes a resumable downloader and streaming audit. Dukascopy's published data tooling documents M1 candles and tick quotes with UTC millisecond timestamps. For the first five-year pass, M1 bid/ask OHLC is the practical execution dataset; it models the next minute's opening quote and uses conservative stop-first handling when an M1 bar touches both stop and target. This is an approximation, not tick-perfect execution. If the baseline survives, re-run the candidate trades against tick history for fill and intrabar sequencing validation.

Run from the repository root:

```bash
bun run data:forex:download
bun run data:forex:audit
```

The downloader invokes `dukascopy-node` through `npx`, caches completed batches and writes four files under `data/forex/dukascopy/`. Default date range is [2021-12-08, 2026-12-08), so it excludes the incomplete current day. The audit checks row structure, monotonic timestamps, duplicates, OHLC validity, bid/ask timestamp alignment and crossed open/close quotes. Gaps are reported for review rather than automatically rejected because FX weekends and market holidays naturally create gaps.

Before the strategy backtest, create `data/forex/ny-major-news-dates.csv` with header `date,event` and one New York local calendar date per NFP, CPI and FOMC release day. The runner fails closed if this file is missing or empty. Once data and the event calendar are ready, run:

```bash
bun run test:forex:strategy
bun run backtest:forex:ny
```

For a diagnostic run without the news exclusion only, set `ALLOW_MISSING_NEWS_CALENDAR=1`; the report will explicitly mark the filter as disabled. Do not treat that run as the final version of the user's rules.

1. Acquire M1 bid and ask data for EUR/USD and GBP/USD from 2021-12-08 through 2026-12-07 (latest complete day; extend through 2026-12-08 only after that day is complete).
2. Preserve raw source files, URL, retrieval timestamp, file hash, timezone, symbol and quote-side metadata.
3. Validate timestamp ordering, duplicate ticks, missing intervals, crossed quotes (ask < bid), zero/negative prices, abnormal jumps and weekend/session boundaries.
4. Construct M15 signal bars consistently from UTC data, then convert timestamps using the IANA `America/New_York` timezone. Do not use a fixed UTC offset.
5. Use the first available executable quote after the signal close: BUY enters at ask and exits at bid; SELL enters at bid and exits at ask.
6. Resolve stop/target from tick sequence. If only OHLC is available and both stop and target are touched in one bar, use conservative stop-first accounting and label it as an approximation.
7. Model broker-specific commission, spread and slippage. Dukascopy quotes are not automatically identical to the eventual execution broker's quotes.
8. Calculate position size from 1% equity risk, actual stop distance, contract size and account-currency pip value. Include conversion rates where needed.
9. Persist each trade's signal time, quote/fill time, bid, ask, spread, side, stop, target, size, fees, slippage, exit reason and data provenance.

## Backtest protocol

- Primary period: 2021-12-08 to 2026-12-07 inclusive.
- Report EUR/USD and GBP/USD separately, plus a combined equity curve.
- Enforce one trade per pair per New York date; no duplicate signal or re-entry for that pair on the same date.
- No look-ahead: trend and ATR use only completed pre-session bars; entry uses only quotes arriving after signal close.
- Baseline is frozen before any optimization.
- Report year-by-year, month-by-month and pair-level results.
- Metrics: trade count, win rate, net R, expectancy in R, profit factor, net return, max drawdown, average win/loss, consecutive wins/losses, time in trade, spread/commission/slippage, and exposure.
- Compare gross and net results; never present gross performance as the primary result.
- Walk-forward: chronological folds; no random shuffle. Keep a final untouched holdout period.
- Sensitivity: trend lookback 2h/3h; trend threshold 0.25/0.5/0.75 ATR; small-body ratio 0.5/0.7/0.9; doji ratio 0.1/0.2/0.3; max-stop 1.0/1.5/2.0 ATR; buffer 0.0/0.2/0.5 pip; realistic spread/slippage stress scenarios.
- Any parameter search must record all trials and use a multiple-testing / selection-bias correction. Do not pick a single best in-sample setting and report it as expected future performance.

## Current implementation boundary

The branch currently contains a deterministic M15 signal detector, a resumable M1 bid/ask downloader, a streaming data audit, a single-pair M1 bid/ask backtest runner, and basic DST/signal tests. It does **not** yet contain tick-exact execution, a sourced NFP/CPI/FOMC date archive, broker-specific commission calibration, combined shared-equity portfolio accounting, full walk-forward/parameter-sensitivity automation, database/UI integration, or verified five-year results. No profitability claim is made.

## Acceptance gates before algo deployment

1. Data coverage and quality report passes for both pairs.
2. Unit tests cover DST transitions, first-three-candle boundaries, strict engulfing, sideways filter, oversized stops, and one-trade-per-pair-per-NY-day.
3. Tick-level fills and bid/ask-side stop/target logic are verified.
4. Baseline backtest is reproducible from pinned data hashes and config.
5. Out-of-sample and walk-forward results survive costs and parameter sensitivity.
6. Paper forward test matches backtest assumptions. No live execution is enabled by this research task.
