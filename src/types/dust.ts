/**
 * Shared domain types for NearDust. Services and components depend only on this
 * file, so nothing here may import from `src/services` or React.
 */

/** Chains NearDust scans for dust, in display order. */
export const CHAINS = ['near', 'base', 'arbitrum', 'solana', 'ton'] as const

export type ChainId = (typeof CHAINS)[number]

export type ChainFamily = 'near' | 'evm' | 'solana' | 'ton'

/** Token standard as reported by each chain provider. */
export type TokenStandard = 'native' | 'nep141' | 'erc20' | 'spl' | 'jetton'

export interface ChainMeta {
  readonly id: ChainId
  /** Badge label. */
  readonly label: string
  readonly family: ChainFamily
  /** Native gas token of the chain. */
  readonly nativeSymbol: string
  readonly nativeDecimals: number
  /** Explorer URL for a transaction hash. */
  readonly explorerUrl: (hash: string) => string
}

export const CHAIN_META: Record<ChainId, ChainMeta> = {
  near: {
    id: 'near',
    label: 'NEAR',
    family: 'near',
    nativeSymbol: 'NEAR',
    nativeDecimals: 24,
    explorerUrl: (hash) => `https://explorer.near.org/transactions/${hash}`,
  },
  base: {
    id: 'base',
    label: 'Base',
    family: 'evm',
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    explorerUrl: (hash) => `https://basescan.org/tx/${hash}`,
  },
  arbitrum: {
    id: 'arbitrum',
    label: 'Arbitrum',
    family: 'evm',
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    explorerUrl: (hash) => `https://arbiscan.io/tx/${hash}`,
  },
  solana: {
    id: 'solana',
    label: 'Solana',
    family: 'solana',
    nativeSymbol: 'SOL',
    nativeDecimals: 9,
    explorerUrl: (hash) => `https://solscan.io/tx/${hash}`,
  },
  ton: {
    id: 'ton',
    label: 'TON',
    family: 'ton',
    nativeSymbol: 'TON',
    nativeDecimals: 9,
    explorerUrl: (hash) => `https://tonviewer.com/transaction/${hash}`,
  },
}

/** The user's addresses on every chain, as reported by HOT Wallet. */
export interface WalletAddresses {
  /** NEAR account id. Always present once connected. */
  near: string
  /** Address shared by every EVM chain (Base and Arbitrum). */
  evm: string | null
  solana: string | null
  ton: string | null
}

/** Balance as reported by a chain provider, before pricing. */
export interface RawBalance {
  chain: ChainId
  standard: TokenStandard
  /** Token contract, mint or jetton master. `null` for the native token. */
  contractAddress: string | null
  /** The user's address on this chain. */
  ownerAddress: string
  /**
   * Account that actually holds the tokens when it differs from the default one,
   * e.g. a specific SPL token account or jetton wallet.
   */
  holderAddress: string | null
  /** Solana token program of an SPL account. Token-2022 accounts are listed but never swept. */
  tokenProgram: string | null
  symbol: string
  name: string
  decimals: number
  /** Integer amount in the token's smallest unit. */
  rawBalance: string
  logoUri: string | null
}

/** A priced token balance. */
export interface DustToken {
  /** Stable key: `${chain}:${contractAddress ?? 'native'}`. */
  id: string
  chain: ChainId
  standard: TokenStandard
  contractAddress: string | null
  ownerAddress: string
  holderAddress: string | null
  /** Solana token program for SPL tokens, `null` elsewhere. */
  tokenProgram: string | null
  symbol: string
  name: string
  decimals: number
  /** Integer amount in the token's smallest unit. */
  rawBalance: string
  /** Human-readable amount, e.g. `0.0042`. */
  amount: string
  priceUsd: number | null
  usdValue: number | null
  logoUri: string | null
  /** 1Click `assetId` when the token is routable through NEAR Intents, `null` otherwise. */
  assetId: string | null
}

/** Why a token cannot be swept. */
export type NonViableReason =
  | 'below_dust_min'
  | 'above_dust_max'
  | 'no_price'
  | 'unsupported_asset'
  | 'below_solver_min'
  | 'no_route'
  | 'gas_exceeds_value'
  | 'no_gas'

/** Short pill labels shown on dimmed tokens. */
export const REASON_LABELS: Record<NonViableReason, string> = {
  below_dust_min: 'Below dust minimum',
  above_dust_max: 'Above dust limit',
  no_price: 'No price data',
  unsupported_asset: 'Unsupported asset',
  below_solver_min: 'Below solver min',
  no_route: 'No route available',
  gas_exceeds_value: 'Gas > value',
  no_gas: 'No gas for fees',
}

/** A dry 1Click quote into USDC on NEAR. */
export interface DustQuote {
  /** 1Click quote id. */
  correlationId: string
  /** Input in the token's smallest unit. */
  amountIn: string
  /** Expected output in USDC's smallest unit (6 decimals). */
  amountOut: string
  /** Guaranteed minimum output after slippage. */
  minAmountOut: string
  /** Destination withdrawal fee in USDC's smallest unit. */
  withdrawFee: string
  /** `amountOut - withdrawFee`, in USDC's smallest unit. */
  netUsdcUnits: string
  /** `netUsdcUnits` formatted as a decimal string. */
  netUsdc: string
  /** Refund fee in the origin token's smallest unit. Only charged on a refund. */
  refundFee: string
  /** Estimated completion time in seconds. */
  timeEstimate: number
}

export type QuoteState = 'pending' | 'quoting' | 'quoted' | 'failed'

export interface TokenAssessment {
  token: DustToken
  /** Amount that will be deposited. Equals the balance except for native tokens, which keep gas in the wallet. */
  depositRaw: string
  /** Expected gas spend in USD. `null` when it cannot be estimated. */
  gasCostUsd: number | null
  quoteState: QuoteState
  quote: DustQuote | null
  /** Reasons the token cannot be swept. Empty while it is still being assessed and when it is viable. */
  reasons: NonViableReason[]
  /** Context for the reasons, such as the solver minimum reported by 1Click. */
  note: string | null
}

/** `true` when a token has a quote and nothing blocks it from being swept. */
export function isViable(assessment: TokenAssessment): boolean {
  return assessment.quoteState === 'quoted' && assessment.reasons.length === 0
}

/** `true` when a quote could not be fetched for a reason that may go away, e.g. a rate limit. */
export function isRetryable(assessment: TokenAssessment): boolean {
  return assessment.quoteState === 'failed' && assessment.reasons.length === 0
}

/** Lifecycle of one token inside a sweep run. */
export type SweepStep = 'pending' | 'quoting' | 'awaiting_confirmation' | 'awaiting_signature' | 'settling' | 'done' | 'failed'

export interface ExplorerLink {
  label: string
  url: string
}

export interface SweepProgressItem {
  tokenId: string
  step: SweepStep
  quote: DustQuote | null
  /** Output actually received, filled on `done`. */
  usdc: string | null
  txHash: string | null
  error: string | null
  explorerLinks: ExplorerLink[]
}

export type SweepItem = SweepProgressItem

export type ScanStatus = 'idle' | 'scanning' | 'ready' | 'error'

export type ChainScanStatus = 'idle' | 'scanning' | 'done' | 'error' | 'skipped'

export interface ChainScanState {
  chain: ChainId
  status: ChainScanStatus
  /** Token count found on the chain, or `0` while scanning. */
  tokenCount: number
  /** Shown when the chain was skipped or failed. */
  message: string | null
}
