import { config } from '../config'
import { mapWithConcurrency } from '../lib/async'
import { formatAmount, formatUnits, formatUsd } from '../lib/format'
import { CHAIN_META, type ChainId, type DustQuote, type DustToken, type NonViableReason, type TokenAssessment, type WalletAddresses } from '../types/dust'
import { requestDryQuote, USDC_DECIMALS } from './intentsService'

/**
 * Decides which balances can actually be swept. A token is viable when it sits
 * in the dust window, is routable through 1Click, can pay for gas and returns a
 * quote whose net output stays positive after fees.
 */

interface GasRule {
  /** Native units kept in the wallet when the native token itself is swept. */
  reserve: bigint
  /** Native units a token transfer needs available for fees. */
  required: bigint
  /** Native units expected to be spent on fees. */
  cost: bigint
}

/**
 * Gas expectations per chain, in the native token's smallest unit. They are
 * deliberately conservative: too large a reserve only leaves dust behind, while
 * too small one makes the deposit transaction fail.
 */
const GAS_RULES: Record<ChainId, GasRule> = {
  // Wrapping and transferring wNEAR costs at most 80 TGas.
  near: { reserve: 20_000_000_000_000_000_000_000n, required: 20_000_000_000_000_000_000_000n, cost: 3_000_000_000_000_000_000_000n },
  // An ERC-20 transfer takes about 65k gas plus, on Base, the L1 data fee.
  base: { reserve: 50_000_000_000_000n, required: 50_000_000_000_000n, cost: 30_000_000_000_000n },
  arbitrum: { reserve: 80_000_000_000_000n, required: 80_000_000_000_000n, cost: 50_000_000_000_000n },
  // A Solana account keeps 890,880 lamports rent-exempt; a new deposit token account costs 2,039,280 more.
  solana: { reserve: 900_000n, required: 2_100_000n, cost: 2_044_280n },
  // A jetton transfer attaches 0.1 TON for gas, of which roughly half is consumed.
  ton: { reserve: 30_000_000n, required: 100_000_000n, cost: 50_000_000n },
}

const QUOTE_CONCURRENCY = 4
const QUOTE_TTL_MS = 30_000

export interface AssessOptions {
  addresses: WalletAddresses
  nativePrices: Partial<Record<ChainId, number>>
  /** Asset every sweep settles into. `null` makes every quote a retryable failure. */
  destinationAssetId: string | null
  signal?: AbortSignal
  /** Called whenever a token reaches a new state, so the list fills in progressively. */
  onUpdate?: (assessment: TokenAssessment) => void
}

type QuoteOutcome =
  | { kind: 'quoted'; quote: DustQuote }
  | { kind: 'rejected'; reason: NonViableReason; note: string | null }
  | { kind: 'error'; message: string }

const quoteCache = new Map<string, { expiresAt: number; outcome: QuoteOutcome }>()

/** Drops cached quotes so the next assessment asks 1Click again. */
export function clearQuoteCache(): void {
  quoteCache.clear()
}

function lowerFirst(message: string): string {
  return message.charAt(0).toLowerCase() + message.slice(1)
}

function checkWithoutQuote(token: DustToken, natives: Map<ChainId, bigint>, nativePrices: Partial<Record<ChainId, number>>): TokenAssessment {
  const rule = GAS_RULES[token.chain]
  const meta = CHAIN_META[token.chain]
  const nativePrice = nativePrices[token.chain]
  const gasCostUsd = nativePrice === undefined ? null : (Number(rule.cost) / 10 ** meta.nativeDecimals) * nativePrice
  const reasons: NonViableReason[] = []
  let note: string | null = null
  let depositRaw = token.rawBalance

  if (token.usdValue === null) reasons.push('no_price')
  else if (token.usdValue <= config.dustMinUsd) reasons.push('below_dust_min')
  else if (token.usdValue >= config.dustMaxUsd) reasons.push('above_dust_max')

  if (reasons.length === 0 && !token.assetId) reasons.push('unsupported_asset')

  if (reasons.length === 0) {
    if (!token.contractAddress) {
      const deposit = BigInt(token.rawBalance) - rule.reserve
      if (deposit <= 0n) {
        reasons.push('gas_exceeds_value')
        note = 'This balance has to stay in the wallet to pay for gas.'
      } else {
        depositRaw = deposit.toString()
      }
    } else {
      const native = natives.get(token.chain) ?? 0n
      if (native < rule.required) {
        reasons.push('no_gas')
        note = `About ${formatAmount(formatUnits(rule.required, meta.nativeDecimals))} ${meta.nativeSymbol} is needed for fees.`
      } else if (gasCostUsd !== null && gasCostUsd >= (token.usdValue ?? 0)) {
        reasons.push('gas_exceeds_value')
        note = `Fees of about ${formatUsd(gasCostUsd, true)} would exceed this balance.`
      }
    }
  }

  return { token, depositRaw, gasCostUsd, quoteState: 'pending', quote: null, reasons, note }
}

async function requestQuote(item: TokenAssessment, options: AssessOptions): Promise<QuoteOutcome> {
  const token = item.token
  const key = `${token.assetId}:${item.depositRaw}:${options.addresses.near}`
  const cached = quoteCache.get(key)
  // Only settled answers are cached; failures should retry at once.
  if (cached && cached.expiresAt > Date.now()) return cached.outcome

  try {
    const outcome = await requestDryQuote({
      assetId: token.assetId as string,
      destinationAssetId: options.destinationAssetId as string,
      amount: item.depositRaw,
      recipient: options.addresses.near,
      refundTo: token.ownerAddress,
      decimals: token.decimals,
      symbol: token.symbol,
    })
    const settled: QuoteOutcome = outcome.ok
      ? { kind: 'quoted', quote: outcome.quote }
      : { kind: 'rejected', reason: outcome.reason, note: outcome.note }
    quoteCache.set(key, { expiresAt: Date.now() + QUOTE_TTL_MS, outcome: settled })
    return settled
  } catch (error) {
    return { kind: 'error', message: error instanceof Error ? lowerFirst(error.message) : 'the quote request failed' }
  }
}

function applyQuote(item: TokenAssessment, outcome: QuoteOutcome): TokenAssessment {
  if (outcome.kind === 'error') {
    // No blocking reason is added, so the token stays a candidate that can be retried.
    return { ...item, quoteState: 'failed', note: `Quote failed: ${outcome.message}` }
  }
  if (outcome.kind === 'rejected') {
    return { ...item, quoteState: 'failed', reasons: [...item.reasons, outcome.reason], note: outcome.note }
  }

  const netUsd = Number(outcome.quote.netUsdcUnits) / 10 ** USDC_DECIMALS
  if (netUsd <= 0) {
    return { ...item, quoteState: 'quoted', quote: outcome.quote, reasons: [...item.reasons, 'gas_exceeds_value'], note: 'Solver and network fees consume this entire balance.' }
  }
  if (item.gasCostUsd !== null && netUsd - item.gasCostUsd <= 0) {
    return { ...item, quoteState: 'quoted', quote: outcome.quote, reasons: [...item.reasons, 'gas_exceeds_value'], note: `Gas of about ${formatUsd(item.gasCostUsd, true)} would exceed what this swap returns.` }
  }
  return { ...item, quoteState: 'quoted', quote: outcome.quote }
}

/** Assesses every token, quoting the ones that pass the balance, routing and gas checks. */
export async function assessTokens(tokens: DustToken[], options: AssessOptions): Promise<TokenAssessment[]> {
  const natives = new Map<ChainId, bigint>()
  for (const token of tokens) {
    if (!token.contractAddress) natives.set(token.chain, BigInt(token.rawBalance))
  }

  const latest = new Map<string, TokenAssessment>()
  const queue: TokenAssessment[] = []
  for (const token of tokens) {
    const assessment = checkWithoutQuote(token, natives, options.nativePrices)
    latest.set(token.id, assessment)
    if (assessment.reasons.length === 0) queue.push(assessment)
  }

  const update = (assessment: TokenAssessment) => {
    latest.set(assessment.token.id, assessment)
    options.onUpdate?.(assessment)
  }
  queue.forEach((item) => update({ ...item, quoteState: 'quoting' }))

  if (!options.destinationAssetId) {
    for (const item of queue) update({ ...item, quoteState: 'failed', note: 'Routable assets are unavailable. Refresh to try again.' })
  } else {
    await mapWithConcurrency(queue, QUOTE_CONCURRENCY, async (item) => {
      options.signal?.throwIfAborted()
      update(applyQuote(item, await requestQuote(item, options)))
    })
  }

  return tokens.map((token) => latest.get(token.id) as TokenAssessment)
}
