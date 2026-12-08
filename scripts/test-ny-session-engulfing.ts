import { strict as assert } from 'node:assert'
import {
  findNyEngulfingSignals,
  targetFromFill,
  DEFAULT_NY_ENGULFING_PARAMS,
  type ForexBar,
} from '../src/lib/engine/strategies/ny-session-engulfing'

function makeDay(date: string, offset: '-05:00' | '-04:00'): ForexBar[] {
  const bars: ForexBar[] = []
  // 01:30–07:45 NY: 26 completed pre-session M15 bars (warm-up + trend window).
  for (let i = 0; i < 26; i++) {
    const minute = 90 + i * 15
    const hour = Math.floor(minute / 60)
    const minuteOfHour = minute % 60
    const hhmm = `${String(hour).padStart(2, '0')}:${String(minuteOfHour).padStart(2, '0')}`
    const ts = Date.parse(`${date}T${hhmm}:00${offset}`)
    const open = 1.1 + i * 0.00003
    const close = open + 0.00002
    bars.push({ ts, open, high: close + 0.0001, low: open - 0.0001, close })
  }

  // 08:00 small bearish candle, 08:15 bullish body engulfing, 08:30 no setup.
  const t0800 = Date.parse(`${date}T08:00:00${offset}`)
  bars.push({ ts: t0800, open: 1.10050, high: 1.10056, low: 1.10042, close: 1.10045 })
  bars.push({ ts: t0800 + 15 * 60_000, open: 1.10044, high: 1.10070, low: 1.10042, close: 1.10064 })
  bars.push({ ts: t0800 + 30 * 60_000, open: 1.10064, high: 1.10068, low: 1.10060, close: 1.10063 })
  return bars
}

for (const [date, offset] of [
  ['2024-01-15', '-05:00'],
  ['2024-07-15', '-04:00'],
] as const) {
  const signals = findNyEngulfingSignals('EURUSD', makeDay(date, offset))
  assert.equal(signals.length, 1, `expected one signal on ${date}`)
  assert.equal(signals[0].side, 'BUY')
  assert.equal(signals[0].sessionDateNY, date)
  assert.equal(signals[0].sessionBarNumber, 2)
  assert.equal(signals[0].signalCloseTs, signals[0].signalBarTs + 15 * 60_000)
  const target = targetFromFill(signals[0], 1.10066)
  assert.ok(target > 1.10066)
}

const summer = makeDay('2024-07-15', '-04:00')
const summerSignals = findNyEngulfingSignals('GBPUSD', summer)
assert.equal(summerSignals[0].signalBarTs, Date.parse('2024-07-15T12:15:00Z'))
const winter = makeDay('2024-01-15', '-05:00')
const winterSignals = findNyEngulfingSignals('GBPUSD', winter)
assert.equal(winterSignals[0].signalBarTs, Date.parse('2024-01-15T13:15:00Z'))

assert.throws(() => targetFromFill(winterSignals[0], winterSignals[0].stopPrice - 0.0001))
console.log('[forex-strategy] NY DST, signal timing, engulfing and target checks passed.')
