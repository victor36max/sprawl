/**
 * Pinned Ed25519 release signing public key (SPKI PEM) for standalone OTA updates.
 *
 * Remains `undefined` until `OTA_SIGNING_KEY` is provisioned in GitHub Actions and
 * the corresponding `public.pem` is ready to pin. Existing unsigned releases stay
 * compatible while unset. Can also be injected at compile time via
 * `--define SPRAWL_OTA_PUBLIC_KEY_DEFINE='"-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n"'`.
 */
const CHECKED_IN_PUBLIC_KEY: string | undefined = undefined

export function normalizePublicKey(value: string | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? `${trimmed}\n` : undefined
}

export function resolveOtaPublicKey(override?: string): string | undefined {
  if (override !== undefined) {
    return normalizePublicKey(override)
  }
  const buildDefined =
    typeof SPRAWL_OTA_PUBLIC_KEY_DEFINE === 'string' ? SPRAWL_OTA_PUBLIC_KEY_DEFINE : undefined
  return normalizePublicKey(buildDefined) ?? normalizePublicKey(CHECKED_IN_PUBLIC_KEY)
}

export const SPRAWL_OTA_PUBLIC_KEY: string | undefined = resolveOtaPublicKey()
