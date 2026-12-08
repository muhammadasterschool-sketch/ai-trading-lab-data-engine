#!/usr/bin/env node
/**
 * Download Dukascopy M1 bid and ask candles for the five-year NY-engulfing study.
 *
 * Usage:
 *   node scripts/download-forex-data.mjs
 *   FOREX_FROM=2021-12-08 FOREX_TO=2026-12-08 node scripts/download-forex-data.mjs
 *
 * Dukascopy date range is [from, to): the default end date therefore includes
 * data through 2026-12-07 and excludes the incomplete current day.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

const from = process.env.FOREX_FROM ?? '2021-12-08'
const to = process.env.FOREX_TO ?? '2026-12-08'
const datePattern = /^\d{4}-\d{2}-\d{2}$/
if (!datePattern.test(from) || !datePattern.test(to) || from >= to) {
  throw new Error('FOREX_FROM and FOREX_TO must be valid YYYY-MM-DD dates with FROM < TO')
}

const outDir = resolve('data/forex/dukascopy')
mkdirSync(outDir, { recursive: true })

const jobs = []
for (const instrument of ['eurusd', 'gbpusd']) {
  for (const priceType of ['bid', 'ask']) {
    jobs.push({ instrument, priceType })
  }
}

for (const job of jobs) {
  console.log(
    `[forex-data] ${job.instrument.toUpperCase()} ${job.priceType.toUpperCase()} M1 ${from} → ${to}`,
  )
  const args = [
    '--yes', 'dukascopy-node',
    '-i', job.instrument,
    '-from', from,
    '-to', to,
    '-t', 'm1',
    '-p', job.priceType,
    '-f', 'csv',
    '-dir', outDir,
    '-fn', `${job.instrument}-m1-${job.priceType}-${from}-${to}`,
    '--batch-size', '5',
    '--batch-pause', '2000',
    '--retries', '3',
    '--cache',
    '--flats', // keep timestamp grids aligned; inactive-session flat bars cannot create a signal
  ]
  const result = spawnSync('npx', args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`Dukascopy download failed for ${job.instrument} ${job.priceType} (exit ${result.status})`)
  }
}

console.log(`[forex-data] All four files downloaded into ${outDir}`)
console.log('[forex-data] Next: run the quality audit; do not treat download success as data validation.')
