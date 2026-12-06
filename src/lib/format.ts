import type { ChainId, NonViableReason } from '../types/dust'
import { CHAIN_META, REASON_LABELS } from '../types/dust'

/** Parses an integer string of smallest units. Returns `null` for anything that is not a non-negative integer. */
export function parseRawAmount(value: unknown): bigint | null {
  return typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value) : null
}

/** Converts an integer amount of smallest units into an exact decimal string, e.g. `4200` at 6 decimals -> `0.0042`. */
export function formatUnits(raw: string | bigint, decimals: number): string {
  const value = typeof raw === 'bigint' ? raw : BigInt(raw)
  const negative = value < 0n
  const abs = negative ? -value : value
  const base = 10n ** BigInt(decimals)
  const whole = abs / base
  const fraction = abs % base
  if (fraction === 0n) return negative ? `-${whole}` : `${whole}`
  return `${negative ? '-' : ''}${whole}.${fraction.toString().padStart(decimals, '0').replace(/0+$/, '')}`
}

/**
 * Compact amount for dense rows. Keeps at most `maxDecimals` fraction digits by
 * truncating, so it never shows more than the wallet holds. A value below that
 * precision renders as the smallest visible unit instead of zero.
 */
export function formatAmount(amount: string, maxDecimals = 6): string {
  const [whole = '0', fraction = ''] = amount.split('.')
  if (fraction.length <= maxDecimals) return fraction ? `${whole}.${fraction.replace(/0+$/, '')}` : whole
  const kept = fraction.slice(0, maxDecimals)
  if (/^0*$/.test(kept)) return `${whole}.${'0'.repeat(maxDecimals - 1)}1`
  return `${whole}.${kept.replace(/0+$/, '')}`
}

const usdWhole = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
const usdCents = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 })

/** Formats a USD value. Amounts under one cent render as `<$0.01` unless `precise` is set. */
export function formatUsd(value: number, precise = false): string {
  if (!Number.isFinite(value)) return '$0.00'
  if (value > 0 && value < 0.01) return precise ? `$${value.toFixed(4)}` : '<$0.01'
  return (Number.isInteger(value) && !precise ? usdWhole : usdCents).format(value)
}

/** Shortens an address of any chain for a pill. Named NEAR accounts keep their suffix. */
export function truncateAddress(address: string, chars = 4): string {
  const start = address.startsWith('0x') ? chars + 2 : chars
  if (address.length <= start + chars + 1) return address
  const dot = address.lastIndexOf('.')
  if (dot > 0 && dot < address.length - 5) return `${address.slice(0, chars)}…${address.slice(dot)}`
  return `${address.slice(0, start)}…${address.slice(-chars)}`
}

/** Label for a non-viable reason, naming the chain's gas token when relevant. */
export function reasonLabel(reason: NonViableReason, chain?: ChainId): string {
  if (reason === 'no_gas' && chain) return `Needs ${CHAIN_META[chain].nativeSymbol} for gas`
  return REASON_LABELS[reason]
}

/** Percentage of input value lost to fees, clamped to 0-100. */
export function feePercent(usdIn: number, usdOut: number): number {
  if (usdIn <= 0) return 0
  return Math.min(100, Math.max(0, ((usdIn - usdOut) / usdIn) * 100))
}
