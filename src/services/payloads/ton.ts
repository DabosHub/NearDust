import { Address, beginCell, toNano } from '@ton/core'
import type { DustToken } from '../../types/dust'
import type { TonSendTransactionRequest } from '../hotWallet'
import type { CommittedQuote } from '../intentsService'

/** Jetton transfer op code from the TON jetton standard. */
const JETTON_TRANSFER_OPCODE = 0xf8a7ea5
/** TonConnect rejects messages that are older than ten minutes. */
const VALID_FOR_SECONDS = 600

/**
 * Builds the TON Connect request that moves one balance into its 1Click deposit
 * address. Layout and gas follow the TON deposit example in the near-intents skill.
 */
export function buildTonDepositRequest(token: DustToken, committed: CommittedQuote, ownerAddress: string): TonSendTransactionRequest {
  const validUntil = Math.floor(Date.now() / 1000) + VALID_FOR_SECONDS

  if (!token.contractAddress) {
    return { validUntil, messages: [{ address: committed.depositAddress, amount: committed.quote.amountIn }] }
  }

  // A jetton lives in a per-owner wallet contract, not under the jetton master.
  if (!token.holderAddress) throw new Error('The jetton wallet address is missing.')

  const body = beginCell()
    .storeUint(JETTON_TRANSFER_OPCODE, 32)
    .storeUint(0, 64)
    .storeCoins(BigInt(committed.quote.amountIn))
    .storeAddress(Address.parse(committed.depositAddress))
    .storeAddress(Address.parse(ownerAddress))
    .storeBit(0)
    .storeCoins(toNano('0.01'))
    .storeBit(1)
    .storeRef(beginCell().endCell())
    .endCell()

  return {
    validUntil,
    // 0.1 TON is attached for gas; whatever the transfer does not spend returns to the owner.
    messages: [{ address: token.holderAddress, amount: toNano('0.1').toString(), payload: body.toBoc().toString('base64') }],
  }
}
