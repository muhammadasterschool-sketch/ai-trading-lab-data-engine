// XAUUSD uses $0.01 pip sizing and 100 troy ounces per standard lot.
#!/usr/bin/env node
import { createReadStream, mkdirSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'
import { runNyEngulfingForexBacktest, type ForexM1Bar } from '../src/lib/engine/gold-ny-backtest'

async function loadM1(path: string): Promise<ForexM1Bar[]> {
  const bars: ForexM1Bar[] = []
  const input = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
  let first = true
  for await (const line of input) {
    if (!line.trim()) continue
    if (first) {
      first = false
      if (/timestamp/i.test(line)) continue
    }
    const cols = line.split(',')
    if (cols.length < 5) throw new Error(`Malformed row in ${path}: ${line.slice(0, 120)}`)
    const [ts, open, high, low, close] = cols.slice(0, 5).map(Number)
    if (![ts, open, high, low, close].every(Number.isFinite)) {
      throw new Error(`Non-numeric row in ${path}: ${line.slice(0, 120)}`)
    }
    bars.push({ ts, open, high, low, close })
  }
  return bars
}

/** Keep only exact bid/ask timestamp intersections; never pair different minutes by row index. */
function alignBidAsk(bid: ForexM1Bar[], ask: ForexM1Bar[]) {
  const alignedBid: ForexM1Bar[] = []
  const alignedAsk: ForexM1Bar[] = []
  let i = 0, j = 0, bidOnly = 0, askOnly = 0
  while (i < bid.length && j < ask.length) {
    if (bid[i].ts < ask[j].ts) { bidOnly++; i++; continue }
    if (ask[j].ts < bid[i].ts) { askOnly++; j++; continue }
    alignedBid.push(bid[i])
    alignedAsk.push(ask[j])
    i++; j++
  }
  bidOnly += bid.length - i
  askOnly += ask.length - j
  if (bidOnly + askOnly > 10) {
    throw new Error(`Too many unmatched bid/ask M1 rows: bidOnly=${bidOnly}, askOnly=${askOnly}`)
  }
  return { bid: alignedBid, ask: alignedAsk, bidOnly, askOnly }
}

async function loadNewsDates(path: string): Promise<Set<string>> {
  const dates = new Set<string>()
  const input = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
  let first = true
  for await (const line of input) {
    if (!line.trim()) continue
    if (first) {
      first = false
      if (/date/i.test(line)) continue
    }
    const date = line.split(',')[0].trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Invalid NY news date: ${line}`)
    dates.add(date)
  }
  return dates
}

const dataDir = resolve('data/forex/dukascopy')
const reportDir = resolve('reports/forex')
const from = '2021-12-08'
const to = '2026-12-08'
const newsPath = resolve('data/forex/ny-major-news-dates.csv')
let blockedNyDates: Set<string> | undefined
try {
  blockedNyDates = await loadNewsDates(newsPath)
  if (blockedNyDates.size === 0) throw new Error('News calendar contains no dates')
} catch (error) {
  if (process.env.ALLOW_MISSING_NEWS_CALENDAR !== '1') {
    throw new Error(`Major-news calendar required at ${newsPath}. Supply date,event rows; set ALLOW_MISSING_NEWS_CALENDAR=1 only for a clearly-labelled no-news-filter diagnostic run. Original strategy rules exclude NFP, CPI and FOMC days. Cause: ${String(error)}`)
  }
  console.warn('[forex-backtest] WARNING: diagnostic run WITHOUT NFP/CPI/FOMC exclusion.')
}

const commissionPerLotPerSide = Number(process.env.FOREX_COMMISSION_PER_LOT_SIDE ?? '0')
const slippagePipsPerSide = Number(process.env.FOREX_SLIPPAGE_PIPS_PER_SIDE ?? '0.1')
if (!Number.isFinite(commissionPerLotPerSide) || commissionPerLotPerSide < 0 ||
    !Number.isFinite(slippagePipsPerSide) || slippagePipsPerSide < 0) {
  throw new Error('Commission and slippage environment values must be non-negative numbers')
}

const pairResults = []
for (const symbol of ['xauusd'] as const) {
  const bidPath = resolve(dataDir, `${symbol}-m1-bid-${from}-${to}.csv`)
  const askPath = resolve(dataDir, `${symbol}-m1-ask-${from}-${to}.csv`)
  console.log(`[forex-backtest] Loading ${symbol.toUpperCase()} bid/ask M1 files...`)
  const [rawBid, rawAsk] = await Promise.all([loadM1(bidPath), loadM1(askPath)])
  const aligned = alignBidAsk(rawBid, rawAsk)
  const bid = aligned.bid
  const ask = aligned.ask
  console.log(`[forex-backtest] ${symbol.toUpperCase()} aligned ${bid.length} minutes; excluded orphan quotes bid=${aligned.bidOnly}, ask=${aligned.askOnly}`)
  const result = runNyEngulfingForexBacktest('XAUUSD', bid, ask, {
    pipSize: 0.01,
    contractSize: 100, // 1 standard XAUUSD lot = 100 troy ounces
    startingEquity: 100_000,
    riskPerTrade: 0.01,
    commissionPerLotPerSide,
    slippagePipsPerSide,
    blockedNyDates,
  })

  const grouped = new Map<string, { trades: number; netPnlUsd: number; wins: number; totalR: number }>()
  for (const trade of result.trades) {
    const key = trade.sessionDateNY.slice(0, 7)
    const row = grouped.get(key) ?? { trades: 0, netPnlUsd: 0, wins: 0, totalR: 0 }
    row.trades++
    row.netPnlUsd += trade.pnlUsd
    row.wins += trade.pnlUsd > 0 ? 1 : 0
    row.totalR += trade.pnlR
    grouped.set(key, row)
  }
  pairResults.push({
    ...result,
    monthly: [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, v]) => ({
      month, trades: v.trades, netPnlUsd: v.netPnlUsd,
      winRate: v.wins / v.trades, expectancyR: v.totalR / v.trades,
    })),
    data: {
      fromInclusive: from, toExclusive: to,
      rawBidRows: rawBid.length, rawAskRows: rawAsk.length,
      alignedRows: bid.length, excludedBidOnlyRows: aligned.bidOnly,
      excludedAskOnlyRows: aligned.askOnly,
    },
  })
}

mkdirSync(reportDir, { recursive: true })
const reportPath = resolve(reportDir, 'ny-session-engulfing-gold-5y.json')
const report = {
  strategy: 'New York Session - Trend + Engulfing (XAUUSD)',
  instrument: 'XAUUSD spot gold, USD-quoted',
  instrumentConvention: { pipSizeUsd: 0.01, minimumPriceStepUsd: 0.001, contractSizeTroyOuncesPerStandardLot: 100 },
  status: 'COMPUTED_FROM_M1_BID_ASK',
  executionModel: 'Next M1 bar open; bid/ask side OHLC; stop-first if stop and target are both touched in one minute; not tick-exact.',
  accountAssumption: 'USD-denominated account; 100,000 USD starting equity; 100 troy ounces per standard lot.',
  config: {
    fromInclusive: from, toExclusive: to, riskPerTrade: 0.01,
    commissionPerLotPerSide, slippagePipsPerSide,
    newsCalendarApplied: Boolean(blockedNyDates),
    blockedNewsDates: blockedNyDates?.size ?? 0,
  },
  pairs: pairResults,
}
writeFileSync(reportPath, JSON.stringify(report, null, 2))
console.log(`[gold-backtest] Report written: ${reportPath}`)
for (const r of pairResults) {
  console.log(`${r.pair}: ${r.metrics.tradeCount} trades | win ${(r.metrics.winRate * 100).toFixed(2)}% | PF ${r.metrics.profitFactor.toFixed(2)} | net ${(r.netReturn * 100).toFixed(2)}% | max DD ${(r.metrics.maxDrawdown * 100).toFixed(2)}%`)
}
