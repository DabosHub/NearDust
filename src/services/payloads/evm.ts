import type { DustToken } from '../../types/dust'
import type { CommittedQuote } from '../intentsService'

/** Transaction handed to the wallet through `eth_sendTransaction`. Amounts are hex. */
export interface EvmTransactionRequest {
  to: string
  value: string
  data: string
}

/** keccak-256 selector of `transfer(address,uint256)`. */
const ERC20_TRANSFER_SELECTOR = 'a9059cbb'

/** ABI-encodes a 32-byte big-endian word. */
function word(value: string): string {
  return BigInt(value).toString(16).padStart(64, '0')
}

/** Calldata for an ERC-20 `transfer`. */
export function encodeErc20Transfer(to: string, amount: string): string {
  return `0x${ERC20_TRANSFER_SELECTOR}${to.toLowerCase().replace(/^0x/, '').padStart(64, '0')}${word(amount)}`
}

/** Native tokens go straight to the deposit address; ERC-20 tokens move through `transfer`. */
export function buildEvmDepositTransaction(token: DustToken, committed: CommittedQuote): EvmTransactionRequest {
  const amount = committed.quote.amountIn
  if (!token.contractAddress) return { to: committed.depositAddress, value: `0x${BigInt(amount).toString(16)}`, data: '0x' }
  return { to: token.contractAddress, value: '0x0', data: encodeErc20Transfer(committed.depositAddress, amount) }
}
