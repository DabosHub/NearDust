import { z } from 'zod'
import { ENDPOINTS } from '../../config'
import type { ChainId } from '../../types/dust'
import { fetchJson } from '../http'

/**
 * USD prices from DefiLlama. Keys, limits and CORS were verified against the
 * live API: `{chain}:{address}` for tokens and `coingecko:{id}` for native coins.
 */

/** CoinGecko ids of the native gas tokens. Their wrapped twins are less fresh and carry lower confidence. */
const NATIVE_COIN_IDS: Record<ChainId, string> = {
  near: 'near',
  base: 'ethereum',
  arbitrum: 'ethereum',
  solana: 'solana',
  ton: 'the-open-network',
}

/** DefiLlama accepts 200 coins and 9000 URL characters per request. Stay well under both. */
const MAX_COINS_PER_REQUEST = 150
const MAX_URL_LENGTH = 8000

const responseSchema = z.object({
  coins: z.record(
    z.string(),
    z.object({
      price: z.number(),
      timestamp: z.number().optional(),
      confidence: z.number().optional(),
    }),
  ),
})

/** DefiLlama key for a token. Unknown keys are simply omitted from the response. */
export function priceKey(chain: ChainId, contractAddress: string | null): string {
  if (!contractAddress) return `coingecko:${NATIVE_COIN_IDS[chain]}`
  return `${chain}:${chain === 'base' || chain === 'arbitrum' ? contractAddress.toLowerCase() : contractAddress}`
}

/** Prices a list of DefiLlama keys. Keys without a price are left out of the result. */
export async function fetchUsdPrices(keys: string[]): Promise<Map<string, number>> {
  const prices = new Map<string, number>()
  const base = ENDPOINTS.defiLlamaPrices.length

  let batch: string[] = []
  let urlLength = base

  const flush = async () => {
    if (batch.length === 0) return
    const parsed = responseSchema.safeParse(await fetchJson<unknown>(`${ENDPOINTS.defiLlamaPrices}/${batch.join(',')}`))
    if (parsed.success) {
      for (const [key, coin] of Object.entries(parsed.data.coins)) {
        if (Number.isFinite(coin.price)) prices.set(key, coin.price)
      }
    }
    batch = []
    urlLength = base
  }

  for (const key of new Set(keys)) {
    const keyLength = key.length + 1
    if (batch.length >= MAX_COINS_PER_REQUEST || urlLength + keyLength > MAX_URL_LENGTH) await flush()
    batch.push(key)
    urlLength += keyLength
  }
  await flush()
  return prices
}
