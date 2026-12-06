import { z } from 'zod'
import { config } from '../../config'
import { bytesToBase64, hexToBytes } from '../../lib/bytes'
import type { DustToken } from '../../types/dust'
import type { CommittedQuote } from '../intentsService'
import { resolveSolanaProvider, solanaRpc } from '../providers/solana'

/**
 * Solana deposit transactions, encoded by hand. A sweep needs three instructions
 * whose wire formats are stable, so this avoids shipping a full Solana library
 * inside a Mini App. The output matches `Transaction.serialize()` of
 * `@solana/web3.js` byte for byte.
 */

const SYSTEM_PROGRAM = '11111111111111111111111111111111'
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'

/** Instruction discriminators. */
const SYSTEM_TRANSFER = 2
const TOKEN_TRANSFER = 3
const ATA_CREATE_IDEMPOTENT = 1

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const PDA_MARKER = 'ProgramDerivedAddress'

// ---------------------------------------------------------------------------
// Base58
// ---------------------------------------------------------------------------

function base58Decode(value: string): Uint8Array {
  let leadingZeros = 0
  while (leadingZeros < value.length && value[leadingZeros] === '1') leadingZeros++
  let number = 0n
  for (const char of value) {
    const digit = BASE58_ALPHABET.indexOf(char)
    if (digit < 0) throw new Error('Invalid base58 string')
    number = number * 58n + BigInt(digit)
  }
  // Leading `1`s are zero bytes, so an all-zero value must not add one more.
  const hex = number.toString(16).padStart(2, '0')
  const significant = number === 0n ? new Uint8Array() : hexToBytes(hex.length % 2 ? `0${hex}` : hex)
  const bytes = new Uint8Array(leadingZeros + significant.length)
  bytes.set(significant, leadingZeros)
  return bytes
}

function base58Encode(bytes: Uint8Array): string {
  let number = 0n
  for (const byte of bytes) number = (number << 8n) | BigInt(byte)
  let encoded = ''
  while (number > 0n) {
    encoded = BASE58_ALPHABET[Number(number % 58n)] + encoded
    number /= 58n
  }
  let leadingZeros = 0
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) leadingZeros++
  return '1'.repeat(leadingZeros) + encoded
}

// ---------------------------------------------------------------------------
// Program derived addresses
// ---------------------------------------------------------------------------

const FIELD_PRIME = 2n ** 255n - 19n
const CURVE_D = mod(-121665n * modPow(121666n, FIELD_PRIME - 2n))

function mod(value: bigint): bigint {
  return ((value % FIELD_PRIME) + FIELD_PRIME) % FIELD_PRIME
}

function modPow(base: bigint, exponent: bigint): bigint {
  let result = 1n
  let factor = mod(base)
  while (exponent > 0n) {
    if (exponent & 1n) result = mod(result * factor)
    factor = mod(factor * factor)
    exponent >>= 1n
  }
  return result
}

/** Whether 32 bytes are a valid Ed25519 public key, meaning they decode to a point on the curve. */
function isOnCurve(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false
  let y = 0n
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i])
  y &= (1n << 255n) - 1n
  const ySquared = mod(y * y)
  // A point exists for this y when (y² - 1) / (d·y² + 1) is a quadratic residue.
  const xSquared = mod(mod(ySquared - 1n) * modPow(mod(CURVE_D * ySquared + 1n), FIELD_PRIME - 2n))
  return xSquared === 0n || modPow(xSquared, (FIELD_PRIME - 1n) / 2n) === 1n
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

async function sha256(chunks: Uint8Array[]): Promise<Uint8Array> {
  if (!globalThis.crypto?.subtle) throw new Error('Solana deposits need a secure context.')
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new Uint8Array(concat(chunks))))
}

/** Finds an address off the curve the way `PublicKey.findProgramAddress` does. */
async function findProgramAddress(seeds: Uint8Array[], programId: Uint8Array): Promise<Uint8Array> {
  const marker = new TextEncoder().encode(PDA_MARKER)
  for (let bump = 255; bump >= 0; bump--) {
    const hash = await sha256([...seeds, Uint8Array.of(bump), programId, marker])
    if (!isOnCurve(hash)) return hash
  }
  throw new Error('No viable program address')
}

/** Associated token account of `owner` for `mint`. */
export async function associatedTokenAddress(owner: string, mint: string): Promise<string> {
  return base58Encode(await findProgramAddress([base58Decode(owner), base58Decode(TOKEN_PROGRAM), base58Decode(mint)], base58Decode(ATA_PROGRAM)))
}

// ---------------------------------------------------------------------------
// Wire format
// ---------------------------------------------------------------------------

export interface AccountMeta {
  pubkey: string
  signer: boolean
  writable: boolean
}

export interface Instruction {
  programId: string
  keys: AccountMeta[]
  data: Uint8Array
}

const u32 = (value: number) => Uint8Array.from([value, value >> 8, value >> 16, value >> 24])

function u64(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8)
  for (let i = 0; i < 8; i++) {
    bytes[i] = Number(value & 0xffn)
    value >>= 8n
  }
  return bytes
}

/** Length prefix used by Solana: little-endian base-128 with a continuation bit. */
function shortvec(length: number): number[] {
  const out: number[] = []
  let rest = length
  for (;;) {
    let digit = rest & 0x7f
    rest >>= 7
    if (rest === 0) {
      out.push(digit)
      return out
    }
    digit |= 0x80
    out.push(digit)
  }
}

export function systemTransferInstruction(from: string, to: string, lamports: bigint): Instruction {
  return {
    programId: SYSTEM_PROGRAM,
    keys: [
      { pubkey: from, signer: true, writable: true },
      { pubkey: to, signer: false, writable: true },
    ],
    data: concat([u32(SYSTEM_TRANSFER), u64(lamports)]),
  }
}

export function tokenTransferInstruction(source: string, destination: string, authority: string, amount: bigint): Instruction {
  return {
    programId: TOKEN_PROGRAM,
    keys: [
      { pubkey: source, signer: false, writable: true },
      { pubkey: destination, signer: false, writable: true },
      { pubkey: authority, signer: true, writable: false },
    ],
    data: concat([u32(TOKEN_TRANSFER), u64(amount)]),
  }
}

export function createAssociatedTokenAccountIdempotentInstruction(payer: string, tokenAccount: string, owner: string, mint: string): Instruction {
  return {
    programId: ATA_PROGRAM,
    keys: [
      { pubkey: payer, signer: true, writable: true },
      { pubkey: tokenAccount, signer: false, writable: true },
      { pubkey: owner, signer: false, writable: false },
      { pubkey: mint, signer: false, writable: false },
      { pubkey: SYSTEM_PROGRAM, signer: false, writable: false },
      { pubkey: TOKEN_PROGRAM, signer: false, writable: false },
    ],
    data: Uint8Array.of(ATA_CREATE_IDEMPOTENT),
  }
}

function compileMessage(payer: string, instructions: Instruction[], blockhash: string): Uint8Array {
  const metas: AccountMeta[] = []
  const index = new Map<string, number>()
  const register = (pubkey: string, signer: boolean, writable: boolean) => {
    const existing = index.get(pubkey)
    if (existing === undefined) {
      index.set(pubkey, metas.length)
      metas.push({ pubkey, signer, writable })
      return
    }
    metas[existing] = { pubkey, signer: metas[existing].signer || signer, writable: metas[existing].writable || writable }
  }
  register(payer, true, true)
  for (const instruction of instructions) {
    // `@solana/web3.js` registers the program before the accounts it is called with.
    register(instruction.programId, false, false)
    for (const key of instruction.keys) register(key.pubkey, key.signer, key.writable)
  }

  // Legacy message keys sort by signer/writable privilege, then base58 key.
  const rank = (meta: AccountMeta) => (meta.signer ? (meta.writable ? 0 : 1) : meta.writable ? 2 : 3)
  const ordered = metas
    .map((meta, position) => ({ meta, position }))
    .sort(
      (a, b) =>
        rank(a.meta) - rank(b.meta) ||
        a.meta.pubkey.localeCompare(b.meta.pubkey, 'en', {
          localeMatcher: 'best fit',
          usage: 'sort',
          sensitivity: 'variant',
          ignorePunctuation: false,
          numeric: false,
          caseFirst: 'lower',
        }) ||
        a.position - b.position,
    )
    .map((entry) => entry.meta)
  const positionOf = new Map(ordered.map((meta, position) => [meta.pubkey, position]))
  const signers = ordered.filter((meta) => meta.signer).length
  const readonlySigned = ordered.filter((meta) => meta.signer && !meta.writable).length
  const readonlyUnsigned = ordered.filter((meta) => !meta.signer && !meta.writable).length

  const out: number[] = [signers, readonlySigned, readonlyUnsigned, ...shortvec(ordered.length)]
  for (const meta of ordered) out.push(...base58Decode(meta.pubkey))
  out.push(...base58Decode(blockhash), ...shortvec(instructions.length))
  for (const instruction of instructions) {
    out.push(positionOf.get(instruction.programId) as number, ...shortvec(instruction.keys.length))
    for (const key of instruction.keys) out.push(positionOf.get(key.pubkey) as number)
    out.push(...shortvec(instruction.data.length), ...instruction.data)
  }
  return Uint8Array.from(out)
}

/** Serialises a legacy transaction with one empty signature, exactly as `Transaction.serialize()` does. */
export function encodeTransaction(payer: string, instructions: Instruction[], blockhash: string): string {
  const message = compileMessage(payer, instructions, blockhash)
  return bytesToBase64(concat([Uint8Array.from(shortvec(1)), new Uint8Array(64), message]))
}

const blockhashSchema = z.object({ value: z.object({ blockhash: z.string() }) })

/** Builds the transaction that moves one Solana balance into its 1Click deposit address. */
export async function buildSolanaDepositTransaction(token: DustToken, committed: CommittedQuote, ownerAddress: string): Promise<string> {
  const provider = resolveSolanaProvider(config)
  if (!provider) throw new Error('No Solana RPC provider is configured.')
  const { value } = blockhashSchema.parse(await solanaRpc<unknown>(provider, 'getLatestBlockhash', []))
  const amount = BigInt(committed.quote.amountIn)

  let instructions: Instruction[]
  if (!token.contractAddress) {
    instructions = [systemTransferInstruction(ownerAddress, committed.depositAddress, amount)]
  } else {
    const destination = await associatedTokenAddress(committed.depositAddress, token.contractAddress)
    const source = token.holderAddress ?? (await associatedTokenAddress(ownerAddress, token.contractAddress))
    instructions = [
      // A no-op when the deposit address already holds an account for this mint.
      createAssociatedTokenAccountIdempotentInstruction(ownerAddress, destination, committed.depositAddress, token.contractAddress),
      tokenTransferInstruction(source, destination, ownerAddress, amount),
    ]
  }
  return encodeTransaction(ownerAddress, instructions, value.blockhash)
}
