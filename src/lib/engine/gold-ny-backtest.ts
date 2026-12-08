import {
  DEFAULT_NY_ENGULFING_PARAMS,
  findNyEngulfingSignals,
  targetFromFill,
  type ForexBar,
  type ForexPair,
  type NyEngulfingParams,
  type NyEngulfingSignal,
  type Side,
} from './strategies/ny-session-engulfing-gold'

export interface ForexM1Bar extends ForexBar {}

export interface ForexBacktestOptions {
  startingEquity?: number
  riskPerTrade?: number
  /** USD commission per standard 100k lot, per side. Broker-specific; default 0. */
  commissionPerLotPerSide?: number
  /** Adverse execution slippage in pips per side; bid/ask candles already include spread. */
  slippagePipsPerSide?: number
  /** New York local dates on which the strategy must not trade (NFP/CPI/FOMC calendar). */
  blockedNyDates?: ReadonlySet<string>
  params?: NyEngulfingParams
  /** Price value of one pip; XAUUSD = 0.01 USD. */
  pipSize?: number
  /** Units per standard lot; XAUUSD spot gold = 100 troy ounces. */
  contractSize?: number
}

export interface ForexTrade {
  pair: ForexPair
  sessionDateNY: string
  side: Side
  signalTs: number
  entryTs: number
  exitTs: number
  entryPrice: number
  exitPrice: number
  stopPrice: number
  targetPrice: number
  units: number
  lots: number
  riskUsd: number
  pnlUsd: number
  pnlR: number
  commissionUsd: number
  exitReason: 'STOP' | 'TARGET' | 'END_OF_DATA'
}

export interface ForexBacktestResult {
  pair: ForexPair
  startingEquity: number
  endingEquity: number
  netReturn: number
  trades: ForexTrade[]
  skippedNewsDays: number
  skippedOverlappingSignals: number
  metrics: {
    tradeCount: number
    winRate: number
    profitFactor: number
    expectancyR: number
    maxDrawdown: number
    grossProfitUsd: number
    grossLossUsd: number
    totalCommissionUsd: number
    totalNetPnlUsd: number
  }
}

/** Aggregate only complete, contiguous UTC M1 groups into M15 signal candles. */
export function aggregateM1ToM15(m1: ForexM1Bar[]): ForexBar[] {
  const groups = new Map<number, { bar: ForexBar; count: number; lastTs: number }>()
  for (const minute of m1) {
    const start = Math.floor(minute.ts / (15 * 60_000)) * (15 * 60_000)
    const group = groups.get(start)
    if (!group) {
      groups.set(start, {
        bar: { ts: start, open: minute.open, high: minute.high, low: minute.low, close: minute.close },
        count: 1,
        lastTs: minute.ts,
      })
    } else {
      if (minute.ts - group.lastTs !== 60_000) {
        group.count = -1 // mark this M15 group incomplete
      } else if (group.count > 0) {
        group.bar.high = Math.max(group.bar.high, minute.high)
        group.bar.low = Math.min(group.bar.low, minute.low)
        group.bar.close = minute.close
        group.count++
      }
      group.lastTs = minute.ts
    }
  }
  return [...groups.values()]
    .filter((g) => g.count === 15 && g.lastTs === g.bar.ts + 14 * 60_000)
    .map((g) => g.bar)
    .sort((a, b) => a.ts - b.ts)
}

function lowerBound(bars: ForexM1Bar[], ts: number): number {
  let lo = 0, hi = bars.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (bars[mid].ts < ts) lo = mid + 1
    else hi = mid
  }
  return lo
}

function maxDrawdown(equity: number[]): number {
  let peak = equity[0] ?? 0
  let dd = 0
  for (const value of equity) {
    peak = Math.max(peak, value)
    if (peak > 0) dd = Math.max(dd, (peak - value) / peak)
  }
  return dd
}

/**
 * Single-pair USD-account simulation. Pairs must be run separately and combined
 * at portfolio level only after both trade ledgers have been produced.
 *
 * Entry is the next M1 bar open after signal close (ask for BUY, bid for SELL).
 * This is a one-minute quote proxy, not tick-exact first-quote execution.
 * Exit triggers use executable side OHLC; if stop and target are both touched
 * in one M1 candle, stop is filled first (conservative intrabar assumption).
 */
export function runNyEngulfingForexBacktest(
  pair: ForexPair,
  bidM1: ForexM1Bar[],
  askM1: ForexM1Bar[],
  options: ForexBacktestOptions = {},
): ForexBacktestResult {
  if (bidM1.length !== askM1.length) throw new Error('Bid/ask M1 row counts differ')
  for (let i = 0; i < bidM1.length; i++) {
    if (bidM1[i].ts !== askM1[i].ts) throw new Error(`Bid/ask timestamp mismatch at row ${i}`)
    if (askM1[i].open < bidM1[i].open || askM1[i].high < bidM1[i].high ||
        askM1[i].low < bidM1[i].low || askM1[i].close < bidM1[i].close) {
      throw new Error(`Crossed bid/ask quote at ${new Date(bidM1[i].ts).toISOString()}`)
    }
  }

  const pipSize = options.pipSize ?? DEFAULT_NY_ENGULFING_PARAMS.pipSize
  const contractSize = options.contractSize ?? 100_000
  const params = { ...DEFAULT_NY_ENGULFING_PARAMS, ...options.params, pipSize }
  const startingEquity = options.startingEquity ?? 100_000
  const riskPerTrade = options.riskPerTrade ?? 0.01
  const commissionPerLot = options.commissionPerLotPerSide ?? 0
  const slippage = (options.slippagePipsPerSide ?? 0) * pipSize
  if (!(startingEquity > 0) || !(riskPerTrade > 0 && riskPerTrade <= 0.01)) {
    throw new Error('Starting equity must be positive and riskPerTrade must be in (0, 1%]')
  }

  const m15Bid = aggregateM1ToM15(bidM1)
  const signals = findNyEngulfingSignals(pair, m15Bid, params)
  const trades: ForexTrade[] = []
  const equityCurve = [startingEquity]
  let equity = startingEquity
  let lastExitTs = -Infinity
  let skippedNewsDays = 0
  let skippedOverlappingSignals = 0

  for (const signal of signals) {
    if (options.blockedNyDates?.has(signal.sessionDateNY)) {
      skippedNewsDays++
      continue
    }
    const entryIndex = lowerBound(bidM1, signal.signalCloseTs)
    if (entryIndex >= bidM1.length || bidM1[entryIndex].ts !== signal.signalCloseTs) continue
    if (bidM1[entryIndex].ts <= lastExitTs) {
      skippedOverlappingSignals++
      continue
    }

    const entryBarBid = bidM1[entryIndex]
    const entryBarAsk = askM1[entryIndex]
    const rawEntry = signal.side === 'BUY' ? entryBarAsk.open : entryBarBid.open
    const entryPrice = signal.side === 'BUY' ? rawEntry + slippage : rawEntry - slippage
    const stopPrice = signal.stopPrice
    const stopDistance = signal.side === 'BUY' ? entryPrice - stopPrice : stopPrice - entryPrice
    if (!(stopDistance > 0) || !Number.isFinite(stopDistance)) continue

    if (equity <= 0) break
    const riskUsd = equity * riskPerTrade
    // USD-quoted instruments: for XAUUSD, units are troy ounces;
    // a $1.00 price move on one ounce changes P&L by $1.00.
    const units = riskUsd / stopDistance
    const lots = units / contractSize
    const targetPrice = targetFromFill(signal, entryPrice)
    const commissionPerSideUsd = lots * commissionPerLot
    const totalCommissionUsd = commissionPerSideUsd * 2

    let exitPrice: number | null = null
    let exitTs = 0
    let exitReason: ForexTrade['exitReason'] = 'END_OF_DATA'

    for (let j = entryIndex; j < bidM1.length; j++) {
      const bid = bidM1[j]
      const ask = askM1[j]
      if (signal.side === 'BUY') {
        // Opening gaps are filled at the worse executable open.
        if (bid.open <= stopPrice) {
          exitPrice = bid.open - slippage
          exitReason = 'STOP'
        } else if (bid.open >= targetPrice) {
          exitPrice = targetPrice - slippage
          exitReason = 'TARGET'
        } else if (bid.low <= stopPrice) {
          exitPrice = stopPrice - slippage
          exitReason = 'STOP'
        } else if (bid.high >= targetPrice) {
          exitPrice = targetPrice - slippage
          exitReason = 'TARGET'
        }
      } else {
        if (ask.open >= stopPrice) {
          exitPrice = ask.open + slippage
          exitReason = 'STOP'
        } else if (ask.open <= targetPrice) {
          exitPrice = targetPrice + slippage
          exitReason = 'TARGET'
        } else if (ask.high >= stopPrice) {
          exitPrice = stopPrice + slippage
          exitReason = 'STOP'
        } else if (ask.low <= targetPrice) {
          exitPrice = targetPrice + slippage
          exitReason = 'TARGET'
        }
      }
      if (exitPrice !== null) {
        exitTs = bid.ts
        break
      }
    }

    if (exitPrice === null) {
      const last = bidM1[bidM1.length - 1]
      const lastAsk = askM1[askM1.length - 1]
      if (!last) continue
      exitTs = last.ts
      exitPrice = signal.side === 'BUY' ? last.close - slippage : lastAsk.close + slippage
      exitReason = 'END_OF_DATA'
    }

    const grossPnl = signal.side === 'BUY'
      ? (exitPrice - entryPrice) * units
      : (entryPrice - exitPrice) * units
    const pnlUsd = grossPnl - totalCommissionUsd
    const pnlR = pnlUsd / riskUsd
    equity += pnlUsd
    equityCurve.push(equity)
    trades.push({
      pair, sessionDateNY: signal.sessionDateNY, side: signal.side,
      signalTs: signal.signalCloseTs, entryTs: entryBarBid.ts, exitTs,
      entryPrice, exitPrice, stopPrice, targetPrice, units, lots,
      riskUsd, pnlUsd, pnlR, commissionUsd: totalCommissionUsd, exitReason,
    })
    lastExitTs = exitTs
  }

  const wins = trades.filter((t) => t.pnlUsd > 0)
  const losses = trades.filter((t) => t.pnlUsd < 0)
  const grossProfitUsd = wins.reduce((sum, t) => sum + t.pnlUsd, 0)
  const grossLossUsd = Math.abs(losses.reduce((sum, t) => sum + t.pnlUsd, 0))
  const totalCommissionUsd = trades.reduce((sum, t) => sum + t.commissionUsd, 0)
  const totalNetPnlUsd = trades.reduce((sum, t) => sum + t.pnlUsd, 0)
  return {
    pair, startingEquity, endingEquity: equity,
    netReturn: (equity - startingEquity) / startingEquity,
    trades, skippedNewsDays, skippedOverlappingSignals,
    metrics: {
      tradeCount: trades.length,
      winRate: trades.length ? wins.length / trades.length : 0,
      profitFactor: grossLossUsd > 0 ? grossProfitUsd / grossLossUsd : grossProfitUsd > 0 ? 99 : 0,
      expectancyR: trades.length ? trades.reduce((sum, t) => sum + t.pnlR, 0) / trades.length : 0,
      maxDrawdown: maxDrawdown(equityCurve),
      grossProfitUsd, grossLossUsd, totalCommissionUsd, totalNetPnlUsd,
    },
  }
}
