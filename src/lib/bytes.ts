/** Base64 helpers that work in the browser without Node's `Buffer`. */

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value)
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, '')
  return Uint8Array.from(clean.match(/.{2}/g) ?? [], (pair) => parseInt(pair, 16))
}

export function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}
