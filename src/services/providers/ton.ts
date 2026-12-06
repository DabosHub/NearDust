import { z } from 'zod'
import { ENDPOINTS, type AppConfig } from '../../config'
import { sleep } from '../../lib/async'
import { parseRawAmount } from '../../lib/format'
import { tonRawToFriendly } from '../../lib/tonAddress'
import type { RawBalance } from '../../types/dust'
import { fetchJson, HttpRequestError } from '../http'
import { findAssetByContract } from '../intentsService'
import { failureMessage, makeBalance, type BalanceProvider } from './types'

/**
 * TON balances through TonAPI. Native TON and jettons live on separate
 * endpoints, so a scan costs two requests. Responses carry raw addresses
 * (`0:<hex>`); 1Click and DefiLlama expect the friendly form, so jettons are
 * converted on the way out.
 */

const accountSchema = z.object({ balance: z.number().int().nonnegative().optional() })

const jettonsSchema = z.object({
  balances: z
    .array(
      z.object({
        balance: z.string().optional(),
        wallet_address: z.object({ address: z.string().optional() }).optional(),
        jetton: z
          .object({
            address: z.string().optional(),
            name: z.string().optional(),
            symbol: z.string().optional(),
            decimals: z.number().int().nonnegative().optional(),
            image: z.string().nullable().optional(),
            verification: z.string().optional(),
          })
          .optional(),
      }),
    )
    .optional(),
})

/** Calls TonAPI and retries once when the keyless rate limit answers with 429. */
async function tonApi<T>(path: string, cfg: AppConfig, signal: AbortSignal): Promise<T> {
  const headers: Record<string, string> = cfg.tonapiKey ? { Authorization: `Bearer ${cfg.tonapiKey}` } : {}
  try {
    return await fetchJson<T>(`${ENDPOINTS.tonapi}${path}`, { headers, signal })
  } catch (error) {
    if (!(error instanceof HttpRequestError) || error.status !== 429 || signal.aborted) throw error
    await sleep(4000, signal)
    return fetchJson<T>(`${ENDPOINTS.tonapi}${path}`, { headers, signal })
  }
}

export const tonProvider: BalanceProvider = {
  chains: ['ton'],

  async scan({ addresses, config, knownAssets }, signal) {
    const owner = addresses.ton
    if (!owner) return {}
    const accountPath = `/v2/accounts/${encodeURIComponent(owner)}`

    try {
      const account = accountSchema.parse(await tonApi(accountPath, config, signal))
      // Without a key TonAPI documents a limit of one request every four seconds.
      if (!config.tonapiKey) await sleep(500, signal)
      const jettons = jettonsSchema.parse(await tonApi(`${accountPath}/jettons?limit=1000`, config, signal))

      const balances: RawBalance[] = []
      if ((account.balance ?? 0) > 0) {
        balances.push(makeBalance({ chain: 'ton', standard: 'native', contractAddress: null, ownerAddress: owner, symbol: 'TON', name: 'Toncoin', decimals: 9, rawBalance: String(account.balance) }))
      }

      for (const entry of jettons.balances ?? []) {
        const amount = parseRawAmount(entry.balance)
        const rawMaster = entry.jetton?.address
        // Tokens TonAPI flags as scams are left out entirely.
        if (amount === null || amount <= 0n || !rawMaster || entry.jetton?.verification === 'blacklist') continue
        const master = tonRawToFriendly(rawMaster)
        const asset = findAssetByContract(knownAssets, 'ton', master)
        balances.push(
          makeBalance({
            chain: 'ton',
            standard: 'jetton',
            contractAddress: master,
            ownerAddress: owner,
            holderAddress: entry.wallet_address?.address ?? null,
            symbol: entry.jetton?.symbol ?? asset?.symbol ?? master.slice(0, 6),
            name: entry.jetton?.name ?? asset?.symbol ?? master,
            decimals: entry.jetton?.decimals ?? asset?.decimals ?? 9,
            rawBalance: entry.balance as string,
            logoUri: entry.jetton?.image ?? null,
          }),
        )
      }

      return { ton: { status: 'done', balances } }
    } catch (error) {
      if (signal.aborted) throw error
      return { ton: { status: 'error', message: failureMessage(error, 'TonAPI') } }
    }
  },
}
