#!/usr/bin/env node
/**
 * Download Dukascopy XAUUSD M1 bid and ask candles for the five-year NY-engulfing study.
 * Date range is [from, to); default includes data through 2026-12-07.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

const from = process.env.GOLD_FROM ?? '2021-12-08'
const to = process.env.GOLD_TO ?? '2026-12-08'
if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(from) || !/^\\d{4}-\\d{2}-\\d{2}$/.test(to) || from >= to) {
  throw new Error('GOLD_FROM and GOLD_TO must be YYYY-MM-DD dates with FROM < TO')
}
const outDir = resolve('data/forex/dukascopy')
mkdirSync(outDir, { recursive: true })
for (const priceType of ['bid', 'ask']) {
  console.log(`[gold-data] XAUUSD ${priceType.toUpperCase()} M1 ${from} → ${to}`)
  const args = [
    '--yes', 'dukascopy-node', '-i', 'xauusd', '-from', from, '-to', to,
    '-t', 'm1', '-p', priceType, '-f', 'csv', '-dir', outDir,
    '-fn', `xauusd-m1-${priceType}-${from}-${to}`,
    '--batch-size', '5', '--batch-pause', '2000', '--retries', '3', '--cache', '--flats',
  ]
  const result = spawnSync('npx', args, { stdio: 'inherit', shell: process.platform === 'win32' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`Dukascopy XAUUSD ${priceType} download failed (exit ${result.status})`)
}
console.log(`[gold-data] XAUUSD bid/ask files downloaded into ${outDir}`)
