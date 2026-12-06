import type { DustToken } from '../../types/dust'
import type { CommittedQuote } from '../intentsService'

/** Subset of HOT Wallet's transaction shape that a deposit needs. */
export interface NearFunctionCallAction {
  type: 'FunctionCall'
  params: {
    methodName: string
    args: object
    /** Gas in units of one yoctoNEAR. */
    gas: string
    deposit: string
  }
}

export interface NearDepositTransaction {
  receiverId: string
  actions: NearFunctionCallAction[]
}

const TGAS = 10n ** 12n

/** Gas and deposit amounts follow the NEAR deposit examples in the near-intents skill. */
const gas = (tgas: number) => (BigInt(tgas) * TGAS).toString()

/**
 * NEP-141 tokens are transferred with a plain `ft_transfer` to the deposit
 * address. Native NEAR has to be wrapped first, so both calls ride one transaction.
 */
export function buildNearDepositTransactions(token: DustToken, committed: CommittedQuote): NearDepositTransaction[] {
  const amount = committed.quote.amountIn
  const ftTransfer: NearFunctionCallAction = {
    type: 'FunctionCall',
    params: { methodName: 'ft_transfer', args: { receiver_id: committed.depositAddress, amount }, gas: gas(50), deposit: '1' },
  }

  if (token.contractAddress) return [{ receiverId: token.contractAddress, actions: [ftTransfer] }]

  return [
    {
      receiverId: 'wrap.near',
      actions: [
        { type: 'FunctionCall', params: { methodName: 'near_deposit', args: {}, gas: gas(30), deposit: amount } },
        ftTransfer,
      ],
    },
  ]
}
