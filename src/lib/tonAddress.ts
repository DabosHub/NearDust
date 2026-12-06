import { bytesToHex, hexToBytes } from './bytes'

/**
 * TON address helpers that avoid pulling in a blockchain library.
 * TonAPI returns raw addresses (`0:<hex>`) while 1Click and DefiLlama expect
 * the bounceable friendly form (`EQ…`).
 */

const CRC16_POLYNOMIAL = 0x1021

/** CRC-16/XMODEM, the checksum TON appends to friendly addresses. */
function crc16(bytes: Uint8Array): number {
  let crc = 0
  for (const byte of bytes) {
    crc ^= byte << 8
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ CRC16_POLYNOMIAL) & 0xffff : (crc << 1) & 0xffff
    }
  }
  return crc
}

export function isTonRawAddress(value: string): boolean {
  return /^-?\d+:[0-9a-fA-F]{64}$/.test(value)
}

/** Converts a raw TON address to its mainnet bounceable friendly form. Returns the input when it is not raw. */
export function tonRawToFriendly(raw: string): string {
  if (!isTonRawAddress(raw)) return raw
  const [workchain, hash] = raw.split(':')
  // Byte 0 holds the bounceable mainnet flags, byte 1 the signed workchain id, then the hash and the checksum.
  const payload = new Uint8Array(36)
  payload[0] = 0x11
  payload[1] = parseInt(workchain, 10) & 0xff
  payload.set(hexToBytes(hash), 2)
  const checksum = crc16(payload.subarray(0, 34))
  payload[34] = checksum >> 8
  payload[35] = checksum & 0xff

  let binary = ''
  for (const byte of payload) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function friendlyToRaw(friendly: string): string {
  const normalized = friendly.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '='))
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  if (bytes.length !== 36) throw new Error('Invalid TON friendly address')
  const workchain = bytes[1] > 127 ? -1 : bytes[1]
  return `${workchain}:${bytesToHex(bytes.subarray(2, 34))}`
}
