import type { AppConfig } from '../../config'
import type { ChainId, RawBalance, WalletAddresses } from '../../types/dust'
import type { IntentsAsset } from '../intentsService'
import { HttpRequestError, isAbortError } from '../http'

export interface ScanRequest {
  addresses: WalletAddresses
  config: AppConfig
  /** Routable 1Click assets. Used as a free metadata source; never required. */
  knownAssets: IntentsAsset[]
}

export type ChainOutcome =
  | { status: 'done'; balances: RawBalance[] }
  | { status: 'skipped' | 'error'; message: string }

export interface BalanceProvider {
  /** Chains the provider is responsible for. */
  readonly chains: ChainId[]
  /** Returns one outcome per chain it attempted. Implementations must never throw. */
  scan(request: ScanRequest, signal: AbortSignal): Promise<Partial<Record<ChainId, ChainOutcome>>>
}

/** Fills the optional `RawBalance` fields with their defaults. */
export function makeBalance(input: Omit<RawBalance, 'holderAddress' | 'tokenProgram' | 'logoUri'> & Partial<RawBalance>): RawBalance {
  return { holderAddress: null, tokenProgram: null, logoUri: null, ...input }
}

/** Human-readable reason for a failed request, without leaking response bodies. */
export function failureMessage(error: unknown, source: string): string {
  if (error instanceof HttpRequestError) {
    if (error.status === 429) return `${source} rate limit reached. Try again in a minute.`
    if (error.status === 401 || error.status === 403) return `${source} rejected the API key.`
    return `${source} request failed (${error.status}).`
  }
  if (isAbortError(error)) return `${source} request timed out.`
  return error instanceof Error && error.message ? error.message : `${source} request failed.`
}
