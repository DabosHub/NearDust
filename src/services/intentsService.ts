import { z } from 'zod'
import { config } from '../config'
import { formatAmount, formatUnits } from '../lib/format'
import { CHAIN_META, type ChainId, type DustQuote, type DustToken, type ExplorerLink, type NonViableReason } from '../types/dust'
import { buildNearDepositTransactions, type NearDepositTransaction } from './payloads/near'
import { buildEvmDepositTransaction, type EvmTransactionRequest } from './payloads/evm'
import type { TonSendTransactionRequest } from './hotWallet'
import { fetchJson, HttpRequestError } from './http'

/**
 * NEAR Intents 1Click client. Request and response shapes follow the installed
 * `near-intents` skill; where the live API differs it was verified by probing
 * `https://1click.chaindefuser.com` directly.
 */

/** USDC on NEAR, the asset every sweep settles into. */
export const USDC_DECIMALS = 6

/** 1% slippage, the value used by every example in the skill. */
const SLIPPAGE_BPS = 100
/** Preview quotes need a deadline although they create no deposit address. */
const QUOTE_TTL_MS = 3 * 60_000
/** The token list changes rarely. */
const ASSETS_TTL_MS = 5 * 60_000

const units = z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()])

const assetSchema = z.object({
  assetId: z.string(),
  decimals: z.number().int().nonnegative(),
  blockchain: z.string(),
  symbol: z.string(),
  price: z.number().optional(),
  priceUpdatedAt: z.string().optional(),
  contractAddress: z.string().optional(),
})

export type IntentsAsset = z.infer<typeof assetSchema>

/** 1Click `blockchain` ids for the chains NearDust scans. */
const BLOCKCHAIN: Partial<Record<ChainId, string>> = {
  near: 'near',
  base: 'base',
  arbitrum: 'arb',
  solana: 'sol',
  ton: 'ton',
}

let assetCache: { assets: IntentsAsset[]; expiresAt: number } | null = null

/** Lists every asset 1Click can route. Always take `assetId` from here; never build one by hand. */
export async function fetchSupportedAssets(): Promise<IntentsAsset[]> {
  if (assetCache && assetCache.expiresAt > Date.now()) return assetCache.assets
  const parsed = z.array(assetSchema).safeParse(await fetchJson<unknown>(`${config.intentsApiUrl}/v0/tokens`))
  if (!parsed.success) throw new Error('1Click returned an unexpected token list')
  assetCache = { assets: parsed.data, expiresAt: Date.now() + ASSETS_TTL_MS }
  return parsed.data
}

/**
 * Finds the 1Click asset for a token on a chain, or `null` when it cannot be routed.
 * EVM addresses are case-insensitive; TON addresses differ only by bounceable flag and checksum.
 */
export function findAssetByContract(assets: IntentsAsset[], chain: ChainId, contractAddress: string | null): IntentsAsset | null {
  const candidates = assets.filter((asset) => asset.blockchain === BLOCKCHAIN[chain])

  if (!contractAddress) {
    // Native tokens are deposited through the representation 1Click lists for them.
    if (chain === 'near') return candidates.find((asset) => asset.contractAddress === 'wrap.near') ?? null
    const nativeSymbol = CHAIN_META[chain].nativeSymbol
    return candidates.find((asset) => !asset.contractAddress && asset.symbol === nativeSymbol) ?? null
  }

  const comparable = (address: string) => {
    const lower = address.toLowerCase()
    return chain === 'ton' ? lower.slice(2, 44) : lower
  }
  const wanted = comparable(contractAddress)
  return candidates.find((asset) => asset.contractAddress && comparable(asset.contractAddress) === wanted) ?? null
}

/** Finds the 1Click asset that matches a wallet token, or `null` when it cannot be routed. */
export function findAsset(assets: IntentsAsset[], token: DustToken): IntentsAsset | null {
  return findAssetByContract(assets, token.chain, token.contractAddress)
}

/** USDC on NEAR, located by its listing rather than a hand-built asset id. */
export async function resolveDestinationAsset(): Promise<IntentsAsset> {
  const asset = (await fetchSupportedAssets()).find((item) => item.blockchain === 'near' && item.symbol === 'USDC')
  if (!asset) throw new Error('USDC on NEAR is not supported by 1Click')
  return asset
}

export interface QuoteInput {
  assetId: string
  destinationAssetId: string
  /** Input amount in the token's smallest unit. */
  amount: string
  recipient: string
  refundTo: string
  /** Only used to phrase the solver minimum in the token's own units. */
  decimals: number
  symbol: string
}

const quoteSchema = z.object({
  amountIn: units,
  amountOut: units,
  minAmountOut: units.optional(),
  withdrawFee: units.optional(),
  refundFee: units.optional(),
  timeEstimate: z.number().optional(),
  deadline: z.string().optional(),
  depositAddress: z.string().optional(),
  depositMemo: z.string().nullable().optional(),
})

const quoteResponseSchema = z.object({
  correlationId: z.string().optional(),
  quote: quoteSchema,
})

type RawQuote = z.infer<typeof quoteSchema>

function quoteRequestBody(input: QuoteInput, dry: boolean) {
  return {
    dry,
    swapType: 'EXACT_INPUT',
    slippageTolerance: SLIPPAGE_BPS,
    originAsset: input.assetId,
    destinationAsset: input.destinationAssetId,
    amount: input.amount,
    recipient: input.recipient,
    refundTo: input.refundTo,
    depositType: 'ORIGIN_CHAIN',
    refundType: 'ORIGIN_CHAIN',
    recipientType: 'DESTINATION_CHAIN',
    deadline: new Date(Date.now() + QUOTE_TTL_MS).toISOString(),
    quoteWaitingTimeMs: 0,
    referral: 'neardust',
    appFees: config.appFeeRecipient ? [{ recipient: config.appFeeRecipient, fee: config.appFeeBps }] : [],
  }
}

async function postQuote(input: QuoteInput, dry: boolean): Promise<{ correlationId: string; quote: RawQuote }> {
  const json = await fetchJson<unknown>(`${config.intentsApiUrl}/v0/quote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(quoteRequestBody(input, dry)),
    timeoutMs: 20_000,
  })
  const parsed = quoteResponseSchema.safeParse(json)
  if (!parsed.success) throw new Error('1Click returned an unexpected quote')
  return { correlationId: parsed.data.correlationId ?? '', quote: parsed.data.quote }
}

function toDustQuote(raw: RawQuote, correlationId: string): DustQuote {
  const withdrawFee = String(raw.withdrawFee ?? 0)
  // Net output is what reaches the user after the destination withdrawal fee.
  const netUnits = BigInt(raw.amountOut) - BigInt(withdrawFee)
  return {
    correlationId,
    amountIn: String(raw.amountIn),
    amountOut: String(raw.amountOut),
    minAmountOut: String(raw.minAmountOut ?? raw.amountOut),
    withdrawFee,
    netUsdcUnits: netUnits.toString(),
    netUsdc: formatUnits(netUnits, USDC_DECIMALS),
    refundFee: String(raw.refundFee ?? 0),
    timeEstimate: raw.timeEstimate ?? 30,
  }
}

export type DryQuoteResult = { ok: true; quote: DustQuote } | { ok: false; reason: NonViableReason; note: string | null }

/**
 * Requests a preview quote. A route that cannot carry this amount resolves to
 * `{ ok: false }`; network, rate-limit and server errors are thrown so the caller can retry.
 */
export async function requestDryQuote(input: QuoteInput): Promise<DryQuoteResult> {
  try {
    const { correlationId, quote } = await postQuote(input, true)
    return { ok: true, quote: toDustQuote(quote, correlationId) }
  } catch (error) {
    if (!(error instanceof HttpRequestError) || error.status === 429 || error.status >= 500) throw error
    const tooLow = /too low/i.test(error.message)
    const minimum = error.message.match(/at least (\d+)/)?.[1]
    return {
      ok: false,
      reason: tooLow ? 'below_solver_min' : 'no_route',
      note: tooLow && minimum ? `Solver minimum is ${formatAmount(formatUnits(minimum, input.decimals))} ${input.symbol}` : error.message,
    }
  }
}

/** A committed quote. Its deposit address stays valid until `deadline`. */
export interface CommittedQuote {
  quote: DustQuote
  depositAddress: string
  depositMemo: string | null
  deadline: string
}

/** Commits a quote and returns the address the tokens must be sent to. */
export async function requestDepositQuote(input: QuoteInput): Promise<CommittedQuote> {
  const { correlationId, quote } = await postQuote(input, false)
  if (!quote.depositAddress) throw new Error('1Click did not return a deposit address')
  return {
    quote: toDustQuote(quote, correlationId),
    depositAddress: quote.depositAddress,
    depositMemo: quote.depositMemo ?? null,
    deadline: quote.deadline ?? '',
  }
}

/** Tells 1Click that a deposit is on its way. Advisory only: deposits are also detected without it. */
export async function submitDepositTx(depositAddress: string, txHash: string, nearSenderAccount?: string): Promise<void> {
  try {
    await fetchJson(`${config.intentsApiUrl}/v0/deposit/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ txHash, depositAddress, ...(nearSenderAccount ? { nearSenderAccount } : {}) }),
      timeoutMs: 8_000,
    })
  } catch {
    // Nothing to recover here; the swap proceeds either way.
  }
}

const statusSchema = z.object({
  status: z.string(),
  swapDetails: z
    .object({
      amountOut: z.string().nullable().optional(),
      amountOutFormatted: z.string().nullable().optional(),
      refundReason: z.string().nullable().optional(),
      originChainTxHashes: z.array(z.object({ hash: z.string(), explorerUrl: z.string().optional() })).optional(),
      destinationChainTxHashes: z.array(z.object({ hash: z.string(), explorerUrl: z.string().optional() })).optional(),
    })
    .optional(),
})

export type SwapOutcome =
  | { status: 'SUCCESS'; usdc: string | null; links: ExplorerLink[] }
  | { status: 'REFUNDED' | 'FAILED'; reason: string | null; links: ExplorerLink[] }
  | { status: 'TIMEOUT'; links: ExplorerLink[] }

function collectLinks(details: z.infer<typeof statusSchema>['swapDetails']): ExplorerLink[] {
  const toLinks = (hashes: { hash: string; explorerUrl?: string }[] | undefined, label: string): ExplorerLink[] =>
    (hashes ?? []).filter((item) => item.explorerUrl).map((item) => ({ label, url: item.explorerUrl as string }))
  return [...toLinks(details?.originChainTxHashes, 'Deposit transaction'), ...toLinks(details?.destinationChainTxHashes, 'USDC transfer')]
}

/**
 * Polls a swap every two seconds until it reaches a terminal state, as the skill
 * prescribes. Resolves with `TIMEOUT` when the swap is still pending after `maxAttempts`.
 */
export async function waitForSwap(depositAddress: string, signal: AbortSignal, maxAttempts = 150): Promise<SwapOutcome> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    signal.throwIfAborted()
    const parsed = statusSchema.safeParse(
      await fetchJson<unknown>(`${config.intentsApiUrl}/v0/status?depositAddress=${encodeURIComponent(depositAddress)}`),
    )
    const status = parsed.success ? parsed.data.status : 'UNKNOWN'
    const details = parsed.success ? parsed.data.swapDetails : undefined
    if (status === 'SUCCESS') return { status, usdc: details?.amountOutFormatted ?? null, links: collectLinks(details) }
    if (status === 'REFUNDED' || status === 'FAILED') return { status, reason: details?.refundReason ?? null, links: collectLinks(details) }
    await sleep(2000, signal)
  }
  return { status: 'TIMEOUT', links: [] }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(signal.reason)
      },
      { once: true },
    )
  })
}

/** What HOT Wallet must sign to move one token into its deposit address. */
export type DepositPayload =
  | { kind: 'near'; transactions: NearDepositTransaction[] }
  | { kind: 'evm'; chainId: number; transaction: EvmTransactionRequest }
  | { kind: 'solana'; transaction: string }
  | { kind: 'ton'; request: TonSendTransactionRequest }

/**
 * Builds the deposit payload for a token. Solana and TON encoders are loaded on
 * demand so their libraries stay out of the initial bundle.
 */
export async function createDepositPayload(token: DustToken, committed: CommittedQuote, ownerAddress: string): Promise<DepositPayload> {
  switch (token.chain) {
    case 'near':
      return { kind: 'near', transactions: buildNearDepositTransactions(token, committed) }
    case 'base':
    case 'arbitrum':
      return { kind: 'evm', chainId: token.chain === 'base' ? 8453 : 42161, transaction: buildEvmDepositTransaction(token, committed) }
    case 'solana': {
      const { buildSolanaDepositTransaction } = await import('./payloads/solana')
      return { kind: 'solana', transaction: await buildSolanaDepositTransaction(token, committed, ownerAddress) }
    }
    case 'ton': {
      const { buildTonDepositRequest } = await import('./payloads/ton')
      return { kind: 'ton', request: buildTonDepositRequest(token, committed, ownerAddress) }
    }
  }
}
