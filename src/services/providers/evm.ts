import { z } from 'zod'
import { mapWithConcurrency } from '../../lib/async'
import type { ChainId, RawBalance } from '../../types/dust'
import { fetchJson, HttpRequestError } from '../http'
import { failureMessage, makeBalance, type BalanceProvider, type ChainOutcome } from './types'

/**
 * Base and Arbitrum balances through Alchemy. The Portfolio API answers native
 * and ERC-20 balances for both chains, with metadata, in one paginated call.
 * The Token API is the documented fallback for keys without Portfolio access.
 */

type EvmChain = 'base' | 'arbitrum'

const EVM_CHAINS: readonly EvmChain[] = ['base', 'arbitrum']
/** Both chains use the same slugs on Alchemy. */
const NETWORK_SLUGS: Record<EvmChain, string> = { base: 'base-mainnet', arbitrum: 'arb-mainnet' }
/** Pages hold 100 tokens and include zero balances, so stop before an ever-transacted wallet exhausts quota. */
const MAX_PAGES = 10
const METADATA_CONCURRENCY = 5

const portfolioSchema = z.object({
  data: z
    .object({
      tokens: z
        .array(
          z.object({
            network: z.string(),
            tokenAddress: z.string().nullable().optional(),
            tokenBalance: z.string().nullable().optional(),
            tokenMetadata: z
              .object({
                decimals: z.number().nullable().optional(),
                logo: z.string().nullable().optional(),
                name: z.string().nullable().optional(),
                symbol: z.string().nullable().optional(),
              })
              .nullable()
              .optional(),
          }),
        )
        .optional(),
      pageKey: z.string().nullable().optional(),
    })
    .optional(),
  error: z
    .object({
      message: z.string().optional(),
      // A partial failure names the networks it could not serve; those chains fall back to the Token API.
      partialErrors: z.array(z.object({ network: z.string().optional() })).optional(),
    })
    .optional(),
})

const balancesSchema = z.object({
  tokenBalances: z.array(z.object({ contractAddress: z.string().optional(), tokenBalance: z.string().nullable().optional() })).optional(),
  pageKey: z.string().optional(),
})

const tokenMetadataSchema = z.object({
  name: z.string().nullable().optional(),
  symbol: z.string().nullable().optional(),
  decimals: z.number().nullable().optional(),
  logo: z.string().nullable().optional(),
})

function parseHexAmount(value: unknown): bigint | null {
  return typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value) ? BigInt(value) : null
}

function chainForSlug(slug: string): EvmChain | null {
  return EVM_CHAINS.find((chain) => NETWORK_SLUGS[chain] === slug) ?? null
}

function toBalance(chain: EvmChain, address: string, contractAddress: string | null, amount: bigint, metadata: z.infer<typeof tokenMetadataSchema>): RawBalance {
  const fallbackSymbol = contractAddress ? `${contractAddress.slice(2, 6)}…${contractAddress.slice(-4)}`.toUpperCase() : 'ETH'
  return makeBalance({
    chain,
    standard: contractAddress ? 'erc20' : 'native',
    contractAddress,
    ownerAddress: address,
    symbol: metadata.symbol ?? fallbackSymbol,
    name: metadata.name ?? fallbackSymbol,
    decimals: metadata.decimals ?? 18,
    rawBalance: amount.toString(),
    logoUri: metadata.logo ?? null,
  })
}

/** One paginated call for both chains. Chains that answer are marked so the others can fall back. */
async function fetchPortfolio(address: string, apiKey: string, signal: AbortSignal): Promise<Map<EvmChain, RawBalance[]>> {
  const results = new Map<EvmChain, RawBalance[]>()
  let pageKey: string | undefined

  for (let page = 0; page < MAX_PAGES; page++) {
    const json = await fetchJson<unknown>(`https://api.g.alchemy.com/data/v1/${encodeURIComponent(apiKey)}/assets/tokens/by-address`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        addresses: [{ address, networks: Object.values(NETWORK_SLUGS) }],
        withMetadata: true,
        withPrices: false,
        includeNativeTokens: true,
        includeErc20Tokens: true,
        ...(pageKey ? { pageKey } : {}),
      }),
      signal,
    })
    const parsed = portfolioSchema.safeParse(json)
    if (!parsed.success || !parsed.data.data) throw new Error(parsed.data?.error?.message ?? 'Alchemy Portfolio API returned no data')

    // A partial failure names the networks it could not serve. Those chains fall back to the Token API.
    const failed = new Set((parsed.data.error?.partialErrors ?? []).map((partial) => partial.network))
    for (const chain of EVM_CHAINS) if (failed.has(NETWORK_SLUGS[chain])) results.delete(chain)

    for (const item of parsed.data.data.tokens ?? []) {
      const chain = chainForSlug(item.network)
      const amount = parseHexAmount(item.tokenBalance)
      if (!chain || amount === null || amount <= 0n) continue
      const contractAddress = item.tokenAddress?.toLowerCase() ?? null
      const list = results.get(chain) ?? []
      list.push(toBalance(chain, address, contractAddress, amount, tokenMetadataSchema.parse(item.tokenMetadata ?? {})))
      results.set(chain, list)
    }
    for (const chain of EVM_CHAINS) if (!failed.has(NETWORK_SLUGS[chain]) && !results.has(chain)) results.set(chain, [])

    pageKey = parsed.data.data.pageKey ?? undefined
    if (!pageKey) break
  }
  return results
}

async function alchemyRpc<T>(slug: string, apiKey: string, method: string, params: unknown[], signal: AbortSignal): Promise<T> {
  const json = await fetchJson<{ result?: T; error?: { message?: string } }>(`https://${slug}.g.alchemy.com/v2/${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'neardust', method, params }),
    signal,
  })
  if (json.error || json.result === undefined) throw new HttpRequestError(json.error?.message ?? `Alchemy ${method} failed`, 200)
  return json.result
}

/** Token API path: native balance, then every ERC-20 holding, then metadata for the non-zero ones. */
async function fetchTokenApi(chain: EvmChain, address: string, apiKey: string, signal: AbortSignal): Promise<RawBalance[]> {
  const slug = NETWORK_SLUGS[chain]
  const balances: RawBalance[] = []

  const native = parseHexAmount(await alchemyRpc<unknown>(slug, apiKey, 'eth_getBalance', [address, 'latest'], signal))
  if (native !== null && native > 0n) balances.push(toBalance(chain, address, null, native, {}))

  const held: { contractAddress: string; amount: bigint }[] = []
  let pageKey: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = balancesSchema.parse(
      await alchemyRpc<unknown>(slug, apiKey, 'alchemy_getTokenBalances', pageKey ? [address, 'erc20', { pageKey }] : [address, 'erc20'], signal),
    )
    for (const entry of result.tokenBalances ?? []) {
      const amount = parseHexAmount(entry.tokenBalance)
      if (entry.contractAddress && amount !== null && amount > 0n) held.push({ contractAddress: entry.contractAddress.toLowerCase(), amount })
    }
    pageKey = result.pageKey
    if (!pageKey) break
  }

  const metadata = await mapWithConcurrency(held, METADATA_CONCURRENCY, (token) =>
    alchemyRpc<unknown>(slug, apiKey, 'alchemy_getTokenMetadata', [token.contractAddress], signal)
      .then((value) => tokenMetadataSchema.parse(value ?? {}))
      .catch(() => ({})),
  )
  held.forEach((token, index) => balances.push(toBalance(chain, address, token.contractAddress, token.amount, metadata[index])))

  return balances
}

export const evmProvider: BalanceProvider = {
  chains: [...EVM_CHAINS],

  async scan({ addresses, config }, signal) {
    const address = addresses.evm?.toLowerCase()
    const apiKey = config.alchemyApiKey
    if (!address || !apiKey) return {}

    let portfolio: Map<EvmChain, RawBalance[]> | null = null
    try {
      portfolio = await fetchPortfolio(address, apiKey, signal)
    } catch (error) {
      if (signal.aborted) throw error
    }

    const outcomes = await Promise.all(
      EVM_CHAINS.map(async (chain): Promise<[EvmChain, ChainOutcome]> => {
        if (portfolio?.has(chain)) return [chain, { status: 'done', balances: portfolio.get(chain) ?? [] }]
        try {
          return [chain, { status: 'done', balances: await fetchTokenApi(chain, address, apiKey, signal) }]
        } catch (error) {
          if (signal.aborted) throw error
          return [chain, { status: 'error', message: failureMessage(error, 'Alchemy') }]
        }
      }),
    )
    return Object.fromEntries(outcomes) as Partial<Record<ChainId, ChainOutcome>>
  },
}
