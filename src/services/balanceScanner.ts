import { config, type AppConfig } from '../config'
import { formatUnits, parseRawAmount } from '../lib/format'
import { CHAIN_META, CHAINS, type ChainId, type ChainScanState, type DustToken, type RawBalance, type WalletAddresses } from '../types/dust'
import { fetchSupportedAssets, findAssetByContract, type IntentsAsset } from './intentsService'
import { evmProvider } from './providers/evm'
import { nearProvider } from './providers/near'
import { fetchUsdPrices, priceKey } from './providers/prices'
import { TOKEN_2022_PROGRAM, solanaProvider } from './providers/solana'
import { tonProvider } from './providers/ton'
import { failureMessage, type BalanceProvider, type ChainOutcome } from './providers/types'

/**
 * Multi-chain balance scanner. Each network has its own provider; this module
 * runs them side by side, prices every balance through DefiLlama and keeps the
 * result for 45 seconds so remounts and quick refreshes spend no extra quota.
 */

export const CACHE_TTL_MS = 45_000

const PROVIDERS: BalanceProvider[] = [nearProvider, evmProvider, solanaProvider, tonProvider]

export interface ScanResult {
  tokens: DustToken[]
  chains: ChainScanState[]
  /** USD price of each chain's native coin, used to show gas costs. Absent when unknown. */
  nativePrices: Partial<Record<ChainId, number>>
  scannedAt: number
  /** `true` when this result was served from the cache. */
  cached: boolean
  /** Set when USD prices could not be loaded. Tokens then show without a value. */
  pricingError: string | null
  /** Set when the 1Click token list could not be loaded. Nothing is routable until it loads. */
  assetsError: string | null
}

interface CacheEntry {
  key: string
  expiresAt: number
  result: ScanResult
}

let cache: CacheEntry | null = null
let inflight: { key: string; promise: Promise<ScanResult> } | null = null

export function scanKey(addresses: WalletAddresses): string {
  return [addresses.near, addresses.evm, addresses.solana, addresses.ton].join('|')
}

/** Why a chain cannot be scanned at all, or `null` when it can. */
function skipReason(chain: ChainId, addresses: WalletAddresses, cfg: AppConfig): string | null {
  switch (chain) {
    case 'near':
      return null
    case 'base':
    case 'arbitrum':
      if (!addresses.evm) return 'No EVM address linked in HOT Wallet'
      if (!cfg.alchemyApiKey) return 'Alchemy key is not configured'
      return null
    case 'solana':
      if (!addresses.solana) return 'No Solana address linked in HOT Wallet'
      if (!cfg.heliusApiKey && !cfg.alchemyApiKey) return 'Helius or Alchemy key is not configured'
      return null
    case 'ton':
      if (!addresses.ton) return 'No TON address linked in HOT Wallet'
      return null
  }
}

function tokenId(chain: ChainId, contractAddress: string | null): string {
  return `${chain}:${(contractAddress ?? 'native').toLowerCase()}`
}

function toDustToken(balance: RawBalance, assets: IntentsAsset[], prices: Map<string, number>): DustToken {
  const priceUsd = prices.get(priceKey(balance.chain, balance.contractAddress)) ?? null
  const usdValue = priceUsd === null ? null : (Number(parseRawAmount(balance.rawBalance)) / 10 ** balance.decimals) * priceUsd
  const asset = balance.tokenProgram === TOKEN_2022_PROGRAM ? null : findAssetByContract(assets, balance.chain, balance.contractAddress)
  return {
    id: tokenId(balance.chain, balance.contractAddress),
    chain: balance.chain,
    standard: balance.standard,
    contractAddress: balance.contractAddress,
    ownerAddress: balance.ownerAddress,
    holderAddress: balance.holderAddress,
    tokenProgram: balance.tokenProgram,
    symbol: balance.symbol,
    name: balance.name,
    decimals: balance.decimals,
    rawBalance: balance.rawBalance,
    amount: formatUnits(balance.rawBalance, balance.decimals),
    priceUsd,
    usdValue,
    logoUri: balance.logoUri,
    assetId: asset?.assetId ?? null,
  }
}

async function priceBalances(
  balances: RawBalance[],
  scannedChains: ChainId[],
  assets: IntentsAsset[],
): Promise<Pick<ScanResult, 'tokens' | 'nativePrices' | 'pricingError'>> {
  const wanted = new Set<string>()
  for (const balance of balances) wanted.add(priceKey(balance.chain, balance.contractAddress))
  // Gas is paid in the native coin even when its own balance is zero, so every scanned chain gets a price.
  const nativeKeys = scannedChains.map((chain) => priceKey(chain, null))

  let prices = new Map<string, number>()
  let pricingError: string | null = null
  try {
    prices = await fetchUsdPrices([...wanted, ...nativeKeys])
  } catch (error) {
    pricingError = failureMessage(error, 'DefiLlama')
  }

  // Every chain key is created so a missing native price reads as `undefined`, never as another chain's price.
  const nativePrices = Object.fromEntries(CHAINS.map((chain) => [chain, prices.get(priceKey(chain, null))]))
  const tokens = balances
    .map((balance) => toDustToken(balance, assets, prices))
    .sort((a, b) => (b.usdValue ?? -1) - (a.usdValue ?? -1))
  return { tokens, nativePrices, pricingError }
}

async function runScan(addresses: WalletAddresses, signal?: AbortSignal): Promise<ScanResult> {
  const skipped = new Map<ChainId, string>()
  for (const chain of CHAINS) {
    const reason = skipReason(chain, addresses, config)
    if (reason) skipped.set(chain, reason)
  }

  // The 1Click list doubles as free token metadata, but losing it only costs routability.
  let assets: IntentsAsset[] = []
  let assetsError: string | null = null
  try {
    assets = await fetchSupportedAssets()
  } catch (error) {
    assetsError = failureMessage(error, '1Click')
  }

  const outcomes = new Map<ChainId, ChainOutcome>()
  await Promise.all(
    PROVIDERS.map(async (provider) => {
      try {
        const result = await provider.scan({ addresses, config, knownAssets: assets }, signal ?? new AbortController().signal)
        for (const [chain, outcome] of Object.entries(result)) outcomes.set(chain as ChainId, outcome as ChainOutcome)
      } catch (error) {
        if (signal?.aborted) throw error
        for (const chain of provider.chains) {
          if (!skipped.has(chain) && !outcomes.has(chain)) {
            outcomes.set(chain, { status: 'error', message: failureMessage(error, CHAIN_META[chain].label) })
          }
        }
      }
    }),
  )

  const balances: RawBalance[] = []
  const chains: ChainScanState[] = CHAINS.map((chain) => {
    const skipMessage = skipped.get(chain)
    if (skipMessage) return { chain, status: 'skipped', tokenCount: 0, message: skipMessage }
    const outcome = outcomes.get(chain)
    if (!outcome) return { chain, status: 'error', tokenCount: 0, message: 'The scan did not reach this chain.' }
    if (outcome.status === 'done') {
      balances.push(...outcome.balances)
      return { chain, status: 'done', tokenCount: outcome.balances.length, message: null }
    }
    return { chain, status: outcome.status, tokenCount: 0, message: outcome.message }
  })

  const priced = await priceBalances(balances, chains.filter((chain) => chain.status === 'done').map((chain) => chain.chain), assets)
  return { ...priced, chains, scannedAt: Date.now(), cached: false, assetsError }
}

/**
 * Scans every linked chain. A result younger than 45 seconds is reused unless
 * `force` is set, and concurrent calls for the same wallet share one scan.
 */
export async function scanBalances(
  addresses: WalletAddresses,
  options: { force?: boolean; signal?: AbortSignal } = {},
): Promise<ScanResult> {
  const key = scanKey(addresses)
  if (!options.force && cache && cache.key === key && cache.expiresAt > Date.now()) return { ...cache.result, cached: true }
  if (inflight && inflight.key === key) return inflight.promise

  const promise = runScan(addresses, options.signal).then((result) => {
    cache = { key, expiresAt: Date.now() + CACHE_TTL_MS, result }
    return result
  })
  inflight = { key, promise }
  try {
    return await promise
  } finally {
    if (inflight?.promise === promise) inflight = null
  }
}

/** Drops the cached scan so the next one hits every provider again. */
export function invalidateBalances(): void {
  cache = null
}
