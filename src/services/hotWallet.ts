import type { ChainId, WalletAddresses } from '../types/dust'
import type { EvmTransactionRequest } from './payloads/evm'
import type { NearDepositTransaction } from './payloads/near'

/**
 * Bridge to HOT Wallet through `@hot-wallet/sdk`.
 *
 * The SDK routes every request to the extension bridge, to the wallet's in-app
 * browser frame, or to its connect widget, depending on where the app runs.
 * Addresses come from each chain's own connect call because that call also
 * records the origin's consent, which signing later depends on.
 */

type HotModule = typeof import('@hot-wallet/sdk')
type Hot = HotModule['HOT']

type EvmChain = 'base' | 'arbitrum'

/** EVM chain ids of the chains NearDust sweeps from. */
export const EVM_CHAIN_IDS: Record<EvmChain, number> = { base: 8453, arbitrum: 42161 }

/** Wallet prompts wait for the user, so linking gets a long leash. */
const LINK_TIMEOUT_MS = 120_000
/** Chain queries answer immediately when the wallet is awake. */
const QUERY_TIMEOUT_MS = 20_000
/** Signing prompts wait for the user, so only an explicit cancel can end them. */
const SIGN_TIMEOUT_MS = 10 * 60_000

export class HotWalletError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HotWalletError'
  }
}

export interface HotSession {
  accountId: string
  publicKey: string
  addresses: WalletAddresses
  /** Chains HOT Wallet could not link, each with the reason it gave. */
  unlinked: Partial<Record<ChainId, string>>
}

/** A TON Connect `sendTransaction` request, which is what `ton:send` expects. */
export interface TonSendTransactionRequest {
  validUntil: number
  messages: { address: string; amount: string; payload?: string }[]
}

type AddressKey = 'evm' | 'solana' | 'ton'

interface LinkStep {
  message: string
  /** Field of `WalletAddresses` the linked address is stored in. */
  addressKey: AddressKey
  /** Chains that stay unscannable when this step fails. */
  chains: ChainId[]
  task: (hot: Hot) => Promise<string | null>
}

const LINK_STEPS: Record<AddressKey, LinkStep> = {
  evm: {
    message: 'Linking EVM address',
    addressKey: 'evm',
    chains: ['base', 'arbitrum'],
    task: (hot) => hot.request('ethereum', { method: 'eth_requestAccounts', params: [] }).then(firstString),
  },
  solana: {
    message: 'Linking Solana address',
    addressKey: 'solana',
    chains: ['solana'],
    task: (hot) => hot.request('solana:connect', {}).then((result) => pickString(result.publicKey)),
  },
  ton: {
    message: 'Linking TON address',
    addressKey: 'ton',
    chains: ['ton'],
    task: (hot) => hot.request('ton:connect', {}).then((result) => findTonAddress(result)),
  },
}

let hotModule: Promise<HotModule> | null = null

/** Loads the SDK on first use. It is heavy, so it stays out of the initial bundle. */
export function loadHotWallet(): Promise<HotModule> {
  hotModule ??= import('@hot-wallet/sdk')
  return hotModule
}

function describe(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string' && error.trim()) return error.trim()
  return 'No reason was given.'
}

function toHotWalletError(error: unknown, label: string): unknown {
  if (error instanceof HotWalletError) return error
  return new HotWalletError(`${label} failed: ${describe(error)}`)
}

/** Races a wallet request against a deadline and an abort signal. The SDK cannot cancel requests on its own. */
function runWalletRequest<T>(label: string, task: () => Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = () => settle({ ok: false, error: new HotWalletError(`${label} was cancelled.`) })
    const settle = (outcome: { ok: true; value: T } | { ok: false; error: unknown }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (outcome.ok) resolve(outcome.value)
      else reject(outcome.error)
    }
    const timer = setTimeout(
      () => settle({ ok: false, error: new HotWalletError(`${label} timed out. Open NearDust inside HOT Wallet and try again.`) }),
      timeoutMs,
    )
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) return onAbort()
    task().then(
      (value) => settle({ ok: true, value }),
      (error) => settle({ ok: false, error: toHotWalletError(error, label) }),
    )
  })
}

function pickString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function firstString(value: unknown): string | null {
  return Array.isArray(value) ? pickString(value[0]) : pickString(value)
}

/** Finds the first string field called `name` anywhere inside a wallet response. */
function findField(value: unknown, name: string, depth = 0): string | null {
  if (depth > 3 || value === null || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const direct = pickString(record[name])
  if (direct) return direct
  for (const child of Object.values(record)) {
    const found = findField(child, name, depth + 1)
    if (found) return found
  }
  return null
}

const TON_ADDRESS = /^(?:[EUQ][Qf]?[A-Za-z0-9_-]{46}|-?\d+:[0-9a-fA-F]{64})$/

/** TON Connect connect events wrap the address differently per wallet, so search the payload for it. */
function findTonAddress(value: unknown, depth = 0): string | null {
  if (depth > 5 || value === null || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  for (const key of ['address', 'addr']) {
    const candidate = pickString(record[key])
    if (candidate && TON_ADDRESS.test(candidate)) return candidate
  }
  // TON Connect items look like `{ name: "addr", value: "0:..." }`.
  if (record.name === 'addr' || record.name === 'address') {
    const inner = record.value
    const candidate = typeof inner === 'object' && inner !== null ? pickString((inner as Record<string, unknown>).address) : pickString(inner)
    if (candidate && TON_ADDRESS.test(candidate)) return candidate
  }
  for (const child of Object.values(record)) {
    const found = findTonAddress(child, depth + 1)
    if (found) return found
  }
  return null
}

/** `true` when the app runs where HOT Wallet injects itself: the extension, or its in-app browser. */
export async function isHotWalletInjected(): Promise<boolean> {
  return (await loadHotWallet()).HOT.isInjected
}

/**
 * Signs in to HOT Wallet and links every chain it can. NEAR is required; each
 * other chain that fails is reported in `unlinked` instead of failing the whole session.
 */
export async function connectHotWallet(signal: AbortSignal, onProgress?: (message: string) => void): Promise<HotSession> {
  const hot = (await loadHotWallet()).HOT

  onProgress?.('Signing in to HOT Wallet')
  const near = await runWalletRequest('NEAR sign-in', () => hot.request('near:signIn', {}), LINK_TIMEOUT_MS, signal)
  const accountId = pickString(near.accountId)
  if (!accountId) throw new HotWalletError('HOT Wallet did not return a NEAR account.')

  const addresses: WalletAddresses = { near: accountId, evm: null, solana: null, ton: null }
  const unlinked: Partial<Record<ChainId, string>> = {}
  for (const step of Object.values(LINK_STEPS)) {
    if (signal.aborted) signal.throwIfAborted()
    onProgress?.(step.message)
    try {
      addresses[step.addressKey] = await runWalletRequest(step.message, () => step.task(hot), LINK_TIMEOUT_MS, signal)
    } catch (error) {
      if (signal.aborted) throw error
      for (const chain of step.chains) unlinked[chain] = describe(error)
    }
  }

  return { accountId, publicKey: pickString(near.publicKey) ?? '', addresses, unlinked }
}

/** Signs out where the wallet supports it. Best effort: the app drops its session either way. */
export async function disconnectHotWallet(): Promise<void> {
  try {
    const hot = (await loadHotWallet()).HOT
    await Promise.allSettled([hot.request('near:signOut', {}), hot.request('ton:disconnect', {})])
  } catch {
    // Nothing to recover here.
  }
}

export interface HotWalletEvents {
  onSignedOut?: () => void
  onAccountsChanged?: () => void
}

/** Listens for account changes broadcast by the HOT extension. Returns an unsubscribe function. */
export async function subscribeHotWallet(events: HotWalletEvents): Promise<() => void> {
  const hot = (await loadHotWallet()).HOT
  const subscriptions = [
    events.onSignedOut && hot.subscribe('near:signedOut', events.onSignedOut),
    events.onAccountsChanged && hot.subscribe('near:accountsChanged', events.onAccountsChanged),
  ].filter((item): item is () => void => typeof item === 'function')
  return () => subscriptions.forEach((off) => off())
}

/** Sends NEAR transactions and returns the hash of the first one. */
export async function sendNearTransactions(transactions: NearDepositTransaction[]): Promise<string> {
  const hot = (await loadHotWallet()).HOT
  const label = 'NEAR transaction'
  const result = await runWalletRequest(label, () => hot.request('near:signAndSendTransactions', { transactions }), SIGN_TIMEOUT_MS)
  const first = result.transactions?.[0] as { hash?: unknown; transaction?: { hash?: unknown } } | undefined
  return pickString(first?.hash) ?? pickString(first?.transaction?.hash) ?? ''
}

/** Sends an EVM deposit, after making sure the wallet signs for the expected chain. */
export async function sendEvmTransaction(chain: EvmChain, address: string, transaction: EvmTransactionRequest): Promise<string> {
  const hot = (await loadHotWallet()).HOT
  const chainId = EVM_CHAIN_IDS[chain]
  const chainLabel = chain === 'base' ? 'Base' : 'Arbitrum'
  const account = { chain: chainId, address }
  const label = `${chainLabel} transaction`
  const activeChain = async () =>
    parseInt(pickString(await runWalletRequest(label, () => hot.request('ethereum', { account, method: 'eth_chainId', params: [] }), QUERY_TIMEOUT_MS)) ?? '', 16)

  // A transaction signed for the wrong chain sends funds to an unusable address, so verify before signing.
  if ((await activeChain()) !== chainId) {
    await runWalletRequest(
      label,
      () => hot.request('ethereum', { account, method: 'wallet_switchEthereumChain', params: [{ chainId: `0x${chainId.toString(16)}` }] }),
      QUERY_TIMEOUT_MS,
    ).catch(() => undefined)
    if ((await activeChain()) !== chainId) {
      throw new HotWalletError(`Switch HOT Wallet to ${chainLabel} and sweep again.`)
    }
  }

  const hash = await runWalletRequest(
    label,
    () => hot.request('ethereum', { account, method: 'eth_sendTransaction', params: [{ from: address, to: transaction.to, value: transaction.value, data: transaction.data }] }),
    SIGN_TIMEOUT_MS,
  )
  return pickString(hash) ?? ''
}

/** Sends a serialized Solana transaction and returns its signature. */
export async function sendSolanaTransaction(transaction: string): Promise<string> {
  const hot = (await loadHotWallet()).HOT
  const result = await runWalletRequest(
    'Solana transaction',
    () => hot.request('solana:signAndSendTransaction', { transaction, sendOptions: {} }),
    SIGN_TIMEOUT_MS,
  )
  return pickString(result.signature) ?? ''
}

/** Sends a TON Connect transaction and returns the signed message body. */
export async function sendTonTransaction(request: TonSendTransactionRequest): Promise<string> {
  const hot = (await loadHotWallet()).HOT
  const envelope: Record<string, unknown> = { method: 'sendTransaction', params: [request], id: Date.now() }
  const response: unknown = await runWalletRequest('TON transaction', () => hot.request('ton:send', envelope), SIGN_TIMEOUT_MS)
  return findField(response, 'boc') ?? ''
}
