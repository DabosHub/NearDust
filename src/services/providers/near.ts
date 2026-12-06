import { z } from 'zod'
import { ENDPOINTS } from '../../config'
import { mapWithConcurrency } from '../../lib/async'
import { base64ToBytes, bytesToBase64 } from '../../lib/bytes'
import { parseRawAmount } from '../../lib/format'
import type { RawBalance } from '../../types/dust'
import { fetchJson } from '../http'
import { findAssetByContract } from '../intentsService'
import { makeBalance, failureMessage, type BalanceProvider } from './types'

/**
 * NEAR balances. FastNear's index returns the native balance and every NEP-141
 * holding in one request but carries no token metadata. Metadata comes from the
 * 1Click list when a token is routable and from `ft_metadata` over RPC otherwise.
 */

/** Storage is staked at 10^19 yoctoNEAR per byte and cannot be moved. */
const YOCTO_PER_BYTE = 10n ** 19n
/** An index lists every token an account ever touched, so bound the RPC work per scan. */
const MAX_METADATA_CALLS = 60
const METADATA_CONCURRENCY = 4

const accountSchema = z.object({
  state: z
    .object({
      balance: z.string().optional(),
      locked: z.string().optional(),
      storage_bytes: z.number().optional(),
    })
    .nullable(),
  tokens: z.array(z.object({ contract_id: z.string(), balance: z.string().nullable().optional() })).optional(),
})

const metadataSchema = z.object({
  name: z.string().optional(),
  symbol: z.string().optional(),
  decimals: z.number().int().nonnegative().optional(),
  icon: z.string().optional(),
})

// NEAR reports call results as UTF-8 byte arrays. Older documentation shows base64, so accept both.
const callResultSchema = z.object({ result: z.union([z.array(z.number().int()), z.string()]) })

type TokenMetadata = z.infer<typeof metadataSchema>

/** Token metadata never changes, so it is kept for the lifetime of the session. */
const metadataCache = new Map<string, TokenMetadata | null>()

/** NEAR that can actually move: total minus locked stake minus the storage deposit. */
function spendableNear(state: z.infer<typeof accountSchema>['state']): bigint {
  const total = parseRawAmount(state?.balance)
  if (total === null) return 0n
  const spendable = total - (parseRawAmount(state?.locked) ?? 0n) - BigInt(state?.storage_bytes ?? 0) * YOCTO_PER_BYTE
  return spendable > 0n ? spendable : 0n
}

/** Read-only contract call through NEAR JSON-RPC. Returns `null` for missing or malformed results. */
async function callViewMethod(rpcUrl: string, contractId: string, methodName: string, args: object, signal: AbortSignal): Promise<unknown> {
  const response = await fetchJson<unknown>(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'neardust',
      method: 'query',
      params: {
        request_type: 'call_function',
        finality: 'final',
        account_id: contractId,
        method_name: methodName,
        args_base64: bytesToBase64(new TextEncoder().encode(JSON.stringify(args))),
      },
    }),
    signal,
  })
  const result = callResultSchema.safeParse(response)
  if (!result.success) return null
  const raw = result.data.result
  const bytes = typeof raw === 'string' ? base64ToBytes(raw) : Uint8Array.from(raw)
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return raw
  }
}

async function fetchTokenMetadata(rpcUrl: string, contractId: string, signal: AbortSignal): Promise<TokenMetadata | null> {
  try {
    const parsed = metadataSchema.safeParse(await callViewMethod(rpcUrl, contractId, 'ft_metadata', {}, signal))
    return parsed.success ? parsed.data : null
  } catch {
    // A broken contract should not fail the scan; the token is simply left out.
    return null
  }
}

export const nearProvider: BalanceProvider = {
  chains: ['near'],

  async scan({ addresses, config, knownAssets }, signal) {
    const accountId = addresses.near
    let account: z.infer<typeof accountSchema>
    try {
      account = accountSchema.parse(await fetchJson<unknown>(`${ENDPOINTS.fastnear}/v1/account/${encodeURIComponent(accountId)}/full`, { signal }))
    } catch (error) {
      if (signal.aborted) throw error
      return { near: { status: 'error', message: failureMessage(error, 'FastNear') } }
    }

    const balances: RawBalance[] = []
    const spendable = spendableNear(account.state)
    if (spendable > 0n) {
      balances.push(
        makeBalance({ chain: 'near', standard: 'native', contractAddress: null, ownerAddress: accountId, symbol: 'NEAR', name: 'NEAR', decimals: 24, rawBalance: spendable.toString() }),
      )
    }

    const held = (account.tokens ?? []).filter((entry) => {
      const amount = parseRawAmount(entry.balance)
      return amount !== null && amount > 0n
    })

    const needsRpc: { contract_id: string; balance: string }[] = []
    for (const entry of held) {
      const rawBalance = entry.balance as string
      const base = { chain: 'near', standard: 'nep141', contractAddress: entry.contract_id, ownerAddress: accountId, rawBalance } as const
      const asset = findAssetByContract(knownAssets, 'near', entry.contract_id)
      const cached = metadataCache.get(entry.contract_id)
      if (asset) {
        balances.push(makeBalance({ ...base, symbol: asset.symbol, name: asset.symbol, decimals: asset.decimals }))
      } else if (cached) {
        balances.push(
          makeBalance({ ...base, symbol: cached.symbol ?? entry.contract_id, name: cached.name ?? entry.contract_id, decimals: cached.decimals ?? 24, logoUri: cached.icon ?? null })
        )
      } else if (cached === undefined) {
        needsRpc.push({ contract_id: entry.contract_id, balance: rawBalance })
      }
    }

    await mapWithConcurrency(needsRpc.slice(0, MAX_METADATA_CALLS), METADATA_CONCURRENCY, async (entry) => {
      signal.throwIfAborted()
      const metadata = await fetchTokenMetadata(config.nearRpcUrl, entry.contract_id, signal)
      metadataCache.set(entry.contract_id, metadata)
      if (!metadata) return
      balances.push(
        makeBalance({
          chain: 'near',
          standard: 'nep141',
          contractAddress: entry.contract_id,
          ownerAddress: accountId,
          symbol: metadata.symbol ?? entry.contract_id,
          name: metadata.name ?? entry.contract_id,
          decimals: metadata.decimals ?? 24,
          rawBalance: entry.balance,
          logoUri: metadata.icon ?? null,
        }),
      )
    })

    return { near: { status: 'done', balances } }
  },
}
