import { z } from 'zod'

const optionalText = z.string().trim().min(1)
const optionalUrl = optionalText.url()
/** Named NEAR account (`bob.near`) or a 64-hex implicit account. */
const nearAccount = optionalText.regex(
  /^(?:[0-9a-f]{64}|(?=.{2,63}$)(?:[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?)$/,
)

/** Every variable is optional. Each one is validated on its own so a single bad value never breaks the app. */
const schema = z.object({
  VITE_NEAR_RPC_URL: optionalUrl.optional(),
  VITE_INTENTS_API_URL: optionalUrl.optional(),
  VITE_ALCHEMY_API_KEY: optionalText.optional(),
  VITE_HELIUS_API_KEY: optionalText.optional(),
  VITE_TONAPI_KEY: optionalText.optional(),
  VITE_APP_FEE_RECIPIENT: nearAccount.optional(),
  VITE_APP_FEE_BPS: z.coerce.number().int().min(0).max(10_000).optional(),
  VITE_REPO_URL: optionalUrl.optional(),
})

type EnvKey = keyof typeof schema.shape
type EnvValues = Partial<Record<EnvKey, string | number>>

export interface AppConfig {
  readonly nearRpcUrl: string
  readonly intentsApiUrl: string
  readonly alchemyApiKey: string | null
  readonly heliusApiKey: string | null
  readonly tonapiKey: string | null
  /** NEAR account that receives the app fee. `null` when no fee is configured. */
  readonly appFeeRecipient: string | null
  /** App fee in basis points. `0` disables the fee. */
  readonly appFeeBps: number
  /** Repository URL shown in the footer badge. `null` hides the badge. */
  readonly repoUrl: string | null
  /** Dust window in USD. Tokens outside it are listed but never auto-selected. */
  readonly dustMinUsd: number
  readonly dustMaxUsd: number
}

/** Public endpoints that need no key. The overridable ones live in `VITE_*` variables. */
export const ENDPOINTS = {
  fastnear: 'https://api.fastnear.com',
  defiLlamaPrices: 'https://coins.llama.fi/prices/current',
  tonapi: 'https://tonapi.io',
  heliusRpc: 'https://mainnet.helius-rpc.com',
  alchemySolanaRpc: 'https://solana-mainnet.g.alchemy.com',
} as const

function parseEnv(source: Record<string, unknown>): EnvValues {
  const values: EnvValues = {}
  for (const [key, field] of Object.entries(schema.shape) as [EnvKey, z.ZodTypeAny][]) {
    const raw = source[key]
    if (raw === undefined || raw === '') continue
    const parsed = field.safeParse(raw)
    if (parsed.success) values[key] = parsed.data as string | number
    else console.warn(`[neardust] Ignoring invalid ${key}: ${parsed.error.issues[0]?.message}`)
  }
  return values
}

/** Builds the app config from a `VITE_*` environment, falling back to public defaults. */
export function createConfig(source: Record<string, unknown>): AppConfig {
  const env = parseEnv(source)
  const text = (key: EnvKey): string | undefined => {
    const value = env[key]
    return typeof value === 'string' ? value : undefined
  }
  // A fee only applies when both a valid recipient and a positive rate are set.
  const appFeeRecipient = text('VITE_APP_FEE_RECIPIENT') ?? null
  const requestedBps = typeof env.VITE_APP_FEE_BPS === 'number' ? env.VITE_APP_FEE_BPS : 0
  const appFeeBps = appFeeRecipient ? requestedBps : 0

  return Object.freeze({
    nearRpcUrl: text('VITE_NEAR_RPC_URL') ?? 'https://rpc.mainnet.near.org',
    intentsApiUrl: text('VITE_INTENTS_API_URL') ?? 'https://1click.chaindefuser.com',
    alchemyApiKey: text('VITE_ALCHEMY_API_KEY') ?? null,
    heliusApiKey: text('VITE_HELIUS_API_KEY') ?? null,
    tonapiKey: text('VITE_TONAPI_KEY') ?? null,
    appFeeRecipient: appFeeBps > 0 ? appFeeRecipient : null,
    appFeeBps,
    repoUrl: text('VITE_REPO_URL') ?? null,
    dustMinUsd: 0.05,
    dustMaxUsd: 15,
  })
}

export const config: AppConfig = createConfig(import.meta.env as Record<string, unknown>)
