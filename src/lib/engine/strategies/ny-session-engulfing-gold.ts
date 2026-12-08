/**
 * New York Session — Trend + Engulfing (XAUUSD gold research implementation).
 *
 * Research-only module. Signals are evaluated on CLOSED M15 candles.
 * Execution must be performed by the shared backtest executor at the first
 * available executable quote AFTER signalCloseTs (prefer historical bid/ask
 * ticks; do not assume a mid-price candle close fill).
 */
export type ForexPair = 'EURUSD' | 'GBPUSD' | 'XAUUSD'
export type Side = 'BUY' | 'SELL'

export interface ForexBar {
  /** UTC epoch milliseconds; timestamp is the candle OPEN time. */
  ts: number
  open: number
  high: number
  low: number
  close: number
}

export interface NyEngulfingParams {
  sessionHourNY: number
  trendLookbackBars: number
  trendMinAtrMultiple: number
  smallBodyToEngulfMax: number
  dojiBodyToRangeMax: number
  maxStopAtrMultiple: number
  stopBufferPips: number
  /** Instrument-specific pip size; XAUUSD uses $0.01 per pip. */
  pipSize: number
  rewardRisk: number
}

export const DEFAULT_NY_ENGULFING_PARAMS: NyEngulfingParams = {
  sessionHourNY: 8,
  trendLookbackBars: 12, // prior 3 hours on M15
  trendMinAtrMultiple: 0.5,
  smallBodyToEngulfMax: 0.7,
  dojiBodyToRangeMax: 0.2,
  maxStopAtrMultiple: 1.5,
  stopBufferPips: 0.2,
  pipSize: 0.0001,
  rewardRisk: 3,
}

export interface NyEngulfingSignal {
  pair: ForexPair
  side: Side
  sessionDateNY: string
  signalBarTs: number
  signalCloseTs: number
  signalClose: number
  stopPrice: number
  stopDistancePrice: number
  stopDistancePips: number
  rewardRisk: number
  trendDisplacement: number
  trendAtr: number
  sessionBarNumber: number
  reason: string
}

function nyParts(ts: number) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ts))
  const v = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  return {
    date: `${v.year}-${v.month}-${v.day}`,
    hour: Number(v.hour),
    minute: Number(v.minute),
  }
}

function trueRange(bar: ForexBar, previousClose: number): number {
  return Math.max(bar.high - bar.low, Math.abs(bar.high - previousClose), Math.abs(bar.low - previousClose))
}

function atrAt(bars: ForexBar[], endExclusive: number, period = 14): number {
  if (endExclusive < period + 1) return NaN
  let sum = 0
  for (let i = endExclusive - period; i < endExclusive; i++) {
    sum += trueRange(bars[i], bars[i - 1].close)
  }
  return sum / period
}

function candleBody(bar: ForexBar): number {
  return Math.abs(bar.close - bar.open)
}

function isDoji(bar: ForexBar, maxRatio: number): boolean {
  const range = bar.high - bar.low
  return range > 0 && candleBody(bar) / range <= maxRatio
}

function bodyEngulfs(previous: ForexBar, current: ForexBar, side: Side): boolean {
  const prevBody = candleBody(previous)
  const currentBody = candleBody(current)
  if (currentBody <= prevBody) return false
  if (side === 'SELL') {
    return current.close < current.open &&
      current.open >= Math.max(previous.open, previous.close) &&
      current.close <= Math.min(previous.open, previous.close)
  }
  return current.close > current.open &&
    current.open <= Math.min(previous.open, previous.close) &&
    current.close >= Math.max(previous.open, previous.close)
}

/**
 * Returns at most one first valid signal per pair/session date.
 * Caller must pass chronologically sorted, gap-checked M15 bars.
 */
export function findNyEngulfingSignals(
  pair: ForexPair,
  bars: ForexBar[],
  params: NyEngulfingParams = DEFAULT_NY_ENGULFING_PARAMS,
): NyEngulfingSignal[] {
  const pip = params.pipSize
  const buffer = params.stopBufferPips * pip
  const output: NyEngulfingSignal[] = []
  const byDate = new Map<string, Array<{ index: number; barNumber: number }>>()

  for (let i = 0; i < bars.length; i++) {
    const local = nyParts(bars[i].ts)
    if (local.hour < params.sessionHourNY) continue
    const minuteOfDay = local.hour * 60 + local.minute
    const startMinute = params.sessionHourNY * 60
    const offset = minuteOfDay - startMinute
    if (offset < 0 || offset >= 45 || offset % 15 !== 0) continue
    const entry = { index: i, barNumber: offset / 15 + 1 }
    const list = byDate.get(local.date) ?? []
    list.push(entry)
    byDate.set(local.date, list)
  }

  for (const [date, sessionBars] of byDate) {
    // Need a complete three-hour pre-session trend window and ATR history.
    const firstIndex = sessionBars[0]?.index
    // Missing the exact 08:00 bar or any of the first three M15 bars invalidates this session day.
    const requiredPriorBars = Math.max(params.trendLookbackBars, 15)
    if (firstIndex === undefined || sessionBars[0].barNumber !== 1 || firstIndex < requiredPriorBars) continue
    if (sessionBars.length < 2 || sessionBars.some((item, n) => item.barNumber !== n + 1)) continue
    if (sessionBars.some((item, n) => n > 0 && bars[item.index].ts - bars[sessionBars[n - 1].index].ts !== 15 * 60_000)) continue
    const warmupStart = firstIndex - requiredPriorBars
    let preSessionWindowComplete = true
    for (let i = warmupStart + 1; i < firstIndex; i++) {
      if (bars[i].ts - bars[i - 1].ts !== 15 * 60_000) {
        preSessionWindowComplete = false
        break
      }
    }
    if (!preSessionWindowComplete) continue
    const trendStartIndex = firstIndex - params.trendLookbackBars
    const trendStart = bars[trendStartIndex].open
    const trendEnd = bars[firstIndex - 1].close
    const displacement = trendEnd - trendStart
    const trendAtr = atrAt(bars, firstIndex, 14)
    if (!Number.isFinite(trendAtr) || trendAtr <= 0) continue
    if (Math.abs(displacement) < params.trendMinAtrMultiple * trendAtr) continue
    const trendSide: Side = displacement > 0 ? 'BUY' : 'SELL'

    // Pattern must be formed entirely after NY forex session open.
    for (const item of sessionBars) {
      if (item.barNumber < 2 || item.barNumber > 3) continue
      const previous = bars[item.index - 1]
      const current = bars[item.index]
      if (!previous || !current) continue
      const previousLocal = nyParts(previous.ts)
      if (previousLocal.date !== date ||
          previousLocal.hour * 60 + previousLocal.minute < params.sessionHourNY * 60) continue

      const prevBody = candleBody(previous)
      const smallOrDoji =
        prevBody <= candleBody(current) * params.smallBodyToEngulfMax ||
        isDoji(previous, params.dojiBodyToRangeMax)
      if (!smallOrDoji || !bodyEngulfs(previous, current, trendSide)) continue

      const stopPrice = trendSide === 'BUY' ? current.low - buffer : current.high + buffer
      const stopDistancePrice = Math.abs(current.close - stopPrice)
      if (stopDistancePrice > params.maxStopAtrMultiple * trendAtr) continue

      output.push({
        pair,
        side: trendSide,
        sessionDateNY: date,
        signalBarTs: current.ts,
        signalCloseTs: current.ts + 15 * 60_000,
        signalClose: current.close,
        stopPrice,
        stopDistancePrice,
        stopDistancePips: stopDistancePrice / pip,
        rewardRisk: params.rewardRisk,
        trendDisplacement: displacement,
        trendAtr,
        sessionBarNumber: item.barNumber,
        reason: `NY ${trendSide} trend over prior 3h + M15 body engulfing on session candle #${item.barNumber}`,
      })
      break // first valid setup only for this pair/day
    }
  }
  return output
}

/** Derive a 3R target from the actual executable entry fill, not signal close. */
export function targetFromFill(signal: NyEngulfingSignal, executableEntry: number): number {
  const risk = signal.side === 'BUY' ? executableEntry - signal.stopPrice : signal.stopPrice - executableEntry
  if (!Number.isFinite(risk) || risk <= 0) throw new Error('Invalid executable fill: stop is not on the protective side of entry')
  return signal.side === 'BUY'
    ? executableEntry + risk * signal.rewardRisk
    : executableEntry - risk * signal.rewardRisk
}
