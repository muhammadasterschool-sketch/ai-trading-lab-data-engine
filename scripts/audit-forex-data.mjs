#!/usr/bin/env node
/**
 * Streaming quality audit for Dukascopy M1 bid/ask CSVs.
 * Expects the four files produced by scripts/download-forex-data.mjs.
 */
import { createReadStream } from 'node:fs'
import { access } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'

const dir = resolve('data/forex/dukascopy')
const specs = [
  ['EURUSD', 'eurusd-m1-bid-2021-12-08-2026-12-08.csv'],
  ['EURUSD', 'eurusd-m1-ask-2021-12-08-2026-12-08.csv'],
  ['GBPUSD', 'gbpusd-m1-bid-2021-12-08-2026-12-08.csv'],
  ['GBPUSD', 'gbpusd-m1-ask-2021-12-08-2026-12-08.csv'],
]

async function* readBars(path) {
  const input = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
  let first = true
  for await (const line of input) {
    if (!line.trim()) continue
    if (first) {
      first = false
      if (/timestamp/i.test(line)) continue
    }
    const cols = line.split(',')
    if (cols.length < 5) throw new Error(`Malformed CSV row in ${path}: ${line.slice(0, 120)}`)
    const [ts, open, high, low, close] = cols.slice(0, 5).map(Number)
    if (![ts, open, high, low, close].every(Number.isFinite)) {
      throw new Error(`Non-numeric OHLC row in ${path}: ${line.slice(0, 120)}`)
    }
    yield { ts, open, high, low, close }
  }
}

async function audit(path) {
  let rows = 0, duplicates = 0, nonMonotone = 0, badOhlc = 0, gaps = 0
  let largestGapMs = 0, firstTs = null, lastTs = null, previousTs = null
  for await (const b of readBars(path)) {
    rows++
    if (firstTs === null) firstTs = b.ts
    if (previousTs !== null) {
      const delta = b.ts - previousTs
      if (delta === 0) duplicates++
      else if (delta < 0) nonMonotone++
      else if (delta > 60_000) {
        gaps++
        largestGapMs = Math.max(largestGapMs, delta)
      }
    }
    if (b.open <= 0 || b.high <= 0 || b.low <= 0 || b.close <= 0 ||
        b.high < Math.max(b.open, b.close) || b.low > Math.min(b.open, b.close) || b.high < b.low) {
      badOhlc++
    }
    previousTs = b.ts
    lastTs = b.ts
  }
  return { path, rows, duplicates, nonMonotone, badOhlc, gaps, largestGapMs, firstTs, lastTs }
}

async function comparePair(symbol) {
  const bidPath = resolve(dir, `${symbol.toLowerCase()}-m1-bid-2021-12-08-2026-12-08.csv`)
  const askPath = resolve(dir, `${symbol.toLowerCase()}-m1-ask-2021-12-08-2026-12-08.csv`)
  const bid = readBars(bidPath)[Symbol.asyncIterator]()
  const ask = readBars(askPath)[Symbol.asyncIterator]()
  let b = await bid.next(), a = await ask.next()
  let compared = 0, bidOnly = 0, askOnly = 0, crossedOpen = 0, crossedClose = 0

  // Merge the two timestamp-ordered streams. Never compare different minutes
  // by array index: one missing quote must not shift every later comparison.
  while (!b.done && !a.done) {
    if (b.value.ts < a.value.ts) {
      bidOnly++
      b = await bid.next()
      continue
    }
    if (a.value.ts < b.value.ts) {
      askOnly++
      a = await ask.next()
      continue
    }

    compared++
    if (a.value.open < b.value.open) crossedOpen++
    if (a.value.close < b.value.close) crossedClose++
    b = await bid.next()
    a = await ask.next()
  }

  while (!b.done) {
    bidOnly++
    b = await bid.next()
  }
  while (!a.done) {
    askOnly++
    a = await ask.next()
  }

  return {
    symbol,
    compared,
    bidOnly,
    askOnly,
    timestampMismatches: bidOnly + askOnly,
    crossedOpen,
    crossedClose,
  }
}

for (const [, name] of specs) await access(resolve(dir, name))
const reports = []
for (const [symbol, name] of specs) reports.push(await audit(resolve(dir, name)))
const pairs = await Promise.all(['eurusd', 'gbpusd'].map(comparePair))
console.log(JSON.stringify({ files: reports, bidAskAlignment: pairs }, null, 2))

const failed = reports.some(r => r.rows === 0 || r.duplicates || r.nonMonotone || r.badOhlc) ||
  pairs.some(p => p.timestampMismatches || p.crossedOpen || p.crossedClose)
if (failed) {
  console.error('[forex-data] FAILED: resolve integrity errors before backtesting.')
  process.exitCode = 1
} else {
  console.log('[forex-data] Structural checks passed. Review gap counts and coverage before use.')
}
