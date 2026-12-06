#!/usr/bin/env node
/**
 * NearDust verification script.
 *
 * 1. Encoders. Checks the hand-written Solana and TON encoders against the
 *    canonical libraries, byte for byte. Runs offline.
 * 2. Live smoke. Runs the keyless providers and the assessment pipeline against
 *    the real APIs, so schema drift surfaces here before users hit it.
 *
 * Usage: npm run verify
 */
import { webcrypto } from 'node:crypto'
import { Address, Cell } from '@ton/core'
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js'
import { createServer } from 'vite'

const ATA_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
  if (!ok) process.exitCode = 1
}

function fail(name, detail) {
  results.push({ name, ok: false })
  console.log(`FAIL  ${name}  (${detail})`)
  process.exitCode = 1
}

const randomHex = (bytes) => webcrypto.getRandomValues(new Uint8Array(bytes)).reduce((hex, byte) => hex + byte.toString(16).padStart(2, '0'), '')
const associatedTokenAccount = (owner, mint) =>
  PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()], ATA_PROGRAM_ID)[0]

const u32le = (value) => Buffer.from([value, value >> 8, value >> 16, value >> 24])
const u64le = (value) => {
  const bytes = Buffer.alloc(8)
  bytes.writeBigUInt64LE(value)
  return bytes
}

/** What `@solana/spl-token` produces for an idempotent ATA create followed by a transfer. */
function referenceTokenTransfer(owner, mint, destination, amount, blockhash) {
  const source = associatedTokenAccount(owner, mint)
  const target = associatedTokenAccount(destination, mint)
  return new Transaction({ feePayer: owner, recentBlockhash: blockhash })
    .add(
      new TransactionInstruction({
        programId: ATA_PROGRAM_ID,
        keys: [
          { pubkey: owner, isSigner: true, isWritable: true },
          { pubkey: target, isSigner: false, isWritable: true },
          { pubkey: destination, isSigner: false, isWritable: false },
          { pubkey: mint, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        ],
        data: Buffer.from([1]),
      }),
    )
    .add(
      new TransactionInstruction({
        programId: TOKEN_PROGRAM_ID,
        keys: [
          { pubkey: source, isSigner: false, isWritable: true },
          { pubkey: target, isSigner: false, isWritable: true },
          { pubkey: owner, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([u32le(3), u64le(amount)]),
      }),
    )
    // An unsigned transaction is exactly what NearDust hands to the wallet.
    .serialize({ requireAllSignatures: false })
    .toString('base64')
}

// Vite transforms the TypeScript sources so the real modules run, not copies of them.
const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' })
const load = (path) => server.ssrLoadModule(path)

try {
  // ------------------------------------------------------------------ encoders
  const { friendlyToRaw, tonRawToFriendly } = await load('/src/lib/tonAddress.ts')

  let tonAddresses = true
  for (let round = 0; round < 200; round++) {
    const raw = `0:${randomHex(32)}`
    const expected = Address.parseRaw(raw).toString({ bounceable: true, testOnly: false })
    if (tonRawToFriendly(raw) !== expected || friendlyToRaw(expected) !== raw) tonAddresses = false
  }
  // TON USDT, as listed by 1Click and TonAPI.
  if (tonRawToFriendly('0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe') !== 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs') {
    tonAddresses = false
  }
  check('TON addresses match @ton/core', tonAddresses, '200 random addresses and a known jetton')

  const solana = await load('/src/services/payloads/solana.ts')

  let tokenAddresses = true
  let nativeTransfers = true
  let tokenTransfers = true
  for (let round = 0; round < 40; round++) {
    const owner = Keypair.generate().publicKey
    const mint = PublicKey.unique()
    const destination = Keypair.generate().publicKey
    const blockhash = Keypair.generate().publicKey.toBase58()
    const amount = BigInt(webcrypto.getRandomValues(new Uint32Array(1))[0])

    if ((await solana.associatedTokenAddress(destination.toBase58(), mint.toBase58())) !== associatedTokenAccount(destination, mint).toBase58()) {
      tokenAddresses = false
    }

    const mine = solana.encodeTransaction(owner.toBase58(), [solana.systemTransferInstruction(owner.toBase58(), destination.toBase58(), amount)], blockhash)
    const reference = new Transaction({ feePayer: owner, recentBlockhash: blockhash })
      .add(SystemProgram.transfer({ fromPubkey: owner, toPubkey: destination, lamports: amount }))
      .serialize({ requireAllSignatures: false })
      .toString('base64')
    if (mine !== reference) nativeTransfers = false

    const mineTokens = solana.encodeTransaction(
      owner.toBase58(),
      [
        solana.createAssociatedTokenAccountIdempotentInstruction(owner.toBase58(), associatedTokenAccount(destination, mint).toBase58(), destination.toBase58(), mint.toBase58()),
        solana.tokenTransferInstruction(associatedTokenAccount(owner, mint).toBase58(), associatedTokenAccount(destination, mint).toBase58(), owner.toBase58(), amount),
      ],
      blockhash,
    )
    if (mineTokens !== referenceTokenTransfer(owner, mint, destination, amount, blockhash)) tokenTransfers = false
  }
  check('Solana token accounts match PublicKey.findProgramAddressSync', tokenAddresses, '40 random owner and mint pairs')
  check('Solana native transfers match Transaction.serialize()', nativeTransfers, '40 random transactions')
  check('Solana token transfers match Transaction.serialize()', tokenTransfers, '40 random transactions')

  const { encodeErc20Transfer } = await load('/src/services/payloads/evm.ts')
  const recipient = '833589fcd6edb6e08f4c7c32d4f71b54bda02913'
  check(
    'ERC-20 calldata is a standard transfer(address,uint256)',
    encodeErc20Transfer(`0x${recipient}`, '1000000') ===
      `0xa9059cbb${'0'.repeat(24)}${recipient}${BigInt(1000000).toString(16).padStart(64, '0')}`,
  )

  const { buildNearDepositTransactions } = await load('/src/services/payloads/near.ts')
  // Deposit addresses seen in live 1Click quotes: a NEAR implicit account and a TON friendly address.
  const nearDeposit = { depositAddress: '8f5bcf355cbbf84963cc2dbf71f97e687692b8c915b4d37a962eeed9a1fd7932', quote: { amountIn: '1000000' } }
  const tonDeposit = { depositAddress: 'UQA01Ow0wxHEl5GoNTxfJhGemc1eWOQWuEQojtxCM5SybXy9', quote: { amountIn: '1000000' } }
  const nearToken = { contractAddress: 'usdt.tether-token.near' }
  check(
    'NEAR NEP-141 deposit is an ft_transfer to the deposit address',
    JSON.stringify(buildNearDepositTransactions(nearToken, nearDeposit)) ===
      JSON.stringify([
        {
          receiverId: 'usdt.tether-token.near',
          actions: [{ type: 'FunctionCall', params: { methodName: 'ft_transfer', args: { receiver_id: nearDeposit.depositAddress, amount: '1000000' }, gas: '50000000000000', deposit: '1' } }],
        },
      ]),
  )
  const nearNative = buildNearDepositTransactions({ contractAddress: null }, nearDeposit)[0]
  check(
    'NEAR native deposit wraps and transfers in one transaction',
    nearNative.receiverId === 'wrap.near' &&
      nearNative.actions.map((action) => action.params.methodName).join(',') === 'near_deposit,ft_transfer' &&
      nearNative.actions[0].params.deposit === '1000000',
  )

  const { buildTonDepositRequest } = await load('/src/services/payloads/ton.ts')
  const jetton = { contractAddress: 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs', holderAddress: '0:2f2f33ae6dd9c0b6fee08cef597eb00a9d5925152ff8c46ee2417ceb7f296598' }
  const request = buildTonDepositRequest(jetton, tonDeposit, 'EQCeofPGUzOpHg4KJulTD1BbncOXRVXne6sKhMRjstFREP2a')
  const body = Cell.fromBoc(Buffer.from(request.messages[0].payload, 'base64'))[0]
  const parsed = body.beginParse()
  check(
    'TON jetton transfer carries the jetton op code, amount and destination',
    request.messages[0].address === jetton.holderAddress &&
      request.messages[0].amount === '100000000' &&
      parsed.loadUint(32) === 0xf8a7ea5 &&
      parsed.loadUintBig(64) === 0n &&
      parsed.loadCoins() === 1000000n,
  )
  check('TON native deposit targets the deposit address with the quoted amount', buildTonDepositRequest({ contractAddress: null }, tonDeposit, 'x').messages[0].amount === '1000000')

  // ---------------------------------------------------------------- live smoke
  console.log('\nLive smoke (keyless providers)')
  const { createConfig } = await load('/src/config.ts')
  const scanner = await load('/src/services/balanceScanner.ts')
  const { assessTokens } = await load('/src/services/assessor.ts')
  const intents = await load('/src/services/intentsService.ts')
  void createConfig({})

  // Public, long-standing accounts: a FastNear documentation example and a TonAPI documentation example.
  const addresses = { near: 'here.tg', evm: null, solana: null, ton: 'EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N' }
  try {
    const scan = await scanner.scanBalances(addresses)
    const chain = (id) => scan.chains.find((item) => item.chain === id)
    if (chain('near')?.status !== 'done') fail('NEAR scan', chain('near')?.message ?? 'missing')
    else check('NEAR scan through FastNear and NEAR RPC', true, `${chain('near').tokenCount} balances`)
    if (chain('ton')?.status !== 'done') fail('TON scan', chain('ton')?.message ?? 'missing')
    else check('TON scan through TonAPI', true, `${chain('ton').tokenCount} balances`)
    check('chains without an address or key are skipped with a reason', ['base', 'arbitrum', 'solana'].every((id) => chain(id)?.status === 'skipped'))
    const priced = scan.tokens.filter((token) => token.usdValue !== null).length
    if (priced === 0) fail('USD pricing through DefiLlama', scan.pricingError ?? 'no token was priced')
    else check('USD pricing through DefiLlama', true, `${priced}/${scan.tokens.length} tokens priced`)
    check('native coin prices are collected for gas estimates', scan.nativePrices.near > 0 && scan.nativePrices.ton > 0)
    check('a second scan within 45 seconds is served from the cache', (await scanner.scanBalances(addresses)).cached === true)

    const destination = await intents.resolveDestinationAsset()
    check('USDC on NEAR resolves through the 1Click token list', destination.blockchain === 'near' && destination.symbol === 'USDC')

    const tiny = await intents.requestDryQuote({
      assetId: 'nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near',
      destinationAssetId: destination.assetId,
      amount: '100',
      recipient: 'intents.near',
      refundTo: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
      decimals: 6,
      symbol: 'USDC',
    })
    check('an amount below the solver minimum is reported, not thrown', !tiny.ok && tiny.reason === 'below_solver_min', tiny.ok ? '' : tiny.note ?? '')

    const assessments = await assessTokens(scan.tokens, { addresses, nativePrices: scan.nativePrices, destinationAssetId: destination.assetId })
    const viable = assessments.filter((item) => item.quoteState === 'quoted' && item.reasons.length === 0)
    const counts = {}
    for (const item of assessments) for (const reason of item.reasons) counts[reason] = (counts[reason] ?? 0) + 1
    check('every token receives an assessment', assessments.length === scan.tokens.length)
    console.log(`      viable: ${viable.length}, blocked: ${JSON.stringify(counts)}`)
    for (const item of viable) {
      console.log(`      ${item.token.symbol} on ${item.token.chain}: ${item.token.usdValue?.toFixed(4)} USD -> ~${item.quote.netUsdc} USDC`)
    }
  } catch (error) {
    fail('live smoke run', error instanceof Error ? error.message : String(error))
  }
} finally {
  await server.close()
}

const passed = results.filter((result) => result.ok).length
console.log(`\n${passed}/${results.length} checks passed`)
process.exit(process.exitCode ?? 0)
