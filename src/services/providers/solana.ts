import { z } from 'zod'
import { ENDPOINTS, type AppConfig } from '../../config'
import { parseRawAmount } from '../../lib/format'
import type { RawBalance } from '../../types/dust'
import { fetchJson, HttpRequestError } from '../http'
import { findAssetByContract } from '../intentsService'
import { failureMessage, makeBalance, type BalanceProvider } from './types'

/**
 * Solana balances over the standard JSON-RPC methods that every Solana node
 * serves. `getTokenAccountsByOwner` reports exact integer amounts, which DAS
 * cannot guarantee because it serialises balances as JSON numbers.
 */

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
/** Token-2022 holdings are listed for completeness but NearDust does not build their transfers. */
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'

export interface SolanaRpcProvider {
  /** Helius when configured, Alchemy otherwise. */
  name: 'Helius' | 'Alchemy'
  url: string
}

/** Picks the Solana RPC to use: Helius first, Alchemy as fallback, nothing without a key. */
export function resolveSolanaProvider(cfg: AppConfig): SolanaRpcProvider | null {
  if (cfg.heliusApiKey) return { name: 'Helius', url: `${ENDPOINTS.heliusRpc}/?api-key=${encodeURIComponent(cfg.heliusApiKey)}` }
  if (cfg.alchemyApiKey) return { name: 'Alchemy', url: `${ENDPOINTS.alchemySolanaRpc}/v2/${encodeURIComponent(cfg.alchemyApiKey)}` }
  return null
}

const nativeSchema = z.object({ value: z.number().int().nonnegative() })

const tokenAccountsSchema = z.object({
  value: z.array(
    z.object({
      pubkey: z.string(),
      account: z.object({
        data: z.object({
          parsed: z.object({
            info: z.object({
              mint: z.string().optional(),
              isNative: z.boolean().optional(),
              tokenAmount: z.object({ amount: z.string(), decimals: z.number().int().nonnegative() }).optional(),
            }),
          }),
        }),
      }),
    }),
  ),
})

const assetItemSchema = z.object({
  id: z.string().optional(),
  content: z
    .object({
      metadata: z.object({ name: z.string().nullish(), symbol: z.string().nullish() }).nullish(),
      links: z.object({ image: z.string().nullish() }).nullish(),
    })
    .nullish(),
})

const assetsSchema = z.object({ items: z.array(assetItemSchema).nullish() })

type TokenAccount = z.infer<typeof tokenAccountsSchema>['value'][number]

/** Calls a Solana JSON-RPC method and unwraps its result. */
export async function solanaRpc<T>(provider: SolanaRpcProvider, method: string, params: unknown[], signal?: AbortSignal): Promise<T> {
  const json = await fetchJson<{ result?: T; error?: { message?: string } }>(provider.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'neardust', method, params }),
    signal,
  })
  if (json.error || json.result === undefined) throw new HttpRequestError(json.error?.message ?? `Solana ${method} failed`, 200)
  return json.result
}

const rawAmount = (account: TokenAccount): bigint => parseRawAmount(account.account.data.parsed.info.tokenAmount?.amount) ?? 0n

export const solanaProvider: BalanceProvider = {
  chains: ['solana'],

  async scan({ addresses, config, knownAssets }, signal) {
    const owner = addresses.solana
    const provider = resolveSolanaProvider(config)
    if (!owner || !provider) return {}

    const tokenAccounts = (programId: string) =>
      solanaRpc(provider, 'getTokenAccountsByOwner', [owner, { programId }, { encoding: 'jsonParsed' }], signal).then(tokenAccountsSchema.parse)

    try {
      const [native, legacy, token2022] = await Promise.all([
        solanaRpc(provider, 'getBalance', [owner], signal).then(nativeSchema.parse),
        tokenAccounts(TOKEN_PROGRAM),
        tokenAccounts(TOKEN_2022_PROGRAM),
      ])

      // Names and icons are cosmetic, so a metadata failure only costs prettier labels.
      const metadata = new Map<string, z.infer<typeof assetItemSchema>>()
      try {
        const assets = assetsSchema.parse(await solanaRpc(provider, 'searchAssets', [{ ownerAddress: owner, tokenType: 'fungible', page: 1, limit: 1000 }], signal))
        for (const item of assets.items ?? []) if (item.id) metadata.set(item.id, item)
      } catch {
        // The 1Click list and abbreviated mints take over below.
      }

      // A wallet normally holds one account per mint. When it holds several, only the largest can move in one transfer.
      const largestByMint = new Map<string, TokenAccount>()
      const tokenProgramByMint = new Map<string, string>()
      for (const [accounts, tokenProgram] of [
        [legacy.value, TOKEN_PROGRAM],
        [token2022.value, TOKEN_2022_PROGRAM],
      ] as const) {
        for (const account of accounts) {
          const mint = account.account.data.parsed.info.mint
          const current = largestByMint.get(mint ?? '')
          if (mint && rawAmount(account) > 0n && (!current || rawAmount(account) > rawAmount(current))) {
            largestByMint.set(mint, account)
            tokenProgramByMint.set(mint, tokenProgram)
          }
        }
      }

      const balances: RawBalance[] = []
      if (native.value > 0) {
        balances.push(
          makeBalance({ chain: 'solana', standard: 'native', contractAddress: null, ownerAddress: owner, symbol: 'SOL', name: 'Solana', decimals: 9, rawBalance: String(native.value) }),
        )
      }
      for (const [mint, account] of largestByMint) {
        const info = account.account.data.parsed.info
        const asset = findAssetByContract(knownAssets, 'solana', mint)
        const content = metadata.get(mint)?.content
        balances.push(
          makeBalance({
            chain: 'solana',
            standard: 'spl',
            contractAddress: mint,
            ownerAddress: owner,
            holderAddress: account.pubkey,
            tokenProgram: tokenProgramByMint.get(mint) ?? TOKEN_PROGRAM,
            symbol: content?.metadata?.symbol ?? asset?.symbol ?? (info.isNative ? 'wSOL' : `${mint.slice(0, 4)}…${mint.slice(-4)}`),
            name: content?.metadata?.name ?? asset?.symbol ?? (info.isNative ? 'Wrapped SOL' : 'Unknown token'),
            decimals: info.tokenAmount?.decimals ?? asset?.decimals ?? 9,
            rawBalance: info.tokenAmount?.amount ?? '0',
            logoUri: content?.links?.image ?? null,
          }),
        )
      }

      return { solana: { status: 'done', balances } }
    } catch (error) {
      if (signal.aborted) throw error
      return { solana: { status: 'error', message: failureMessage(error, provider.name) } }
    }
  },
}
