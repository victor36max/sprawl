/**
 * Pinned Ed25519 release signing public key (SPKI PEM) for standalone OTA updates.
 *
 * Matches the `OTA_SIGNING_KEY` GitHub Actions repository secret used by
 * `.github/workflows/release.yml` to sign `SHA256SUMS.txt` into `SHA256SUMS.txt.sig`.
 * Can be overridden at compile time via
 * `--define SPRAWL_OTA_PUBLIC_KEY_DEFINE='"-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n"'`.
 */
const CHECKED_IN_PUBLIC_KEY = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAAdQqtVuE5EnF1GKZWSZsDdlfzTFGZbjs4O3z3c1HI6E=',
  '-----END PUBLIC KEY-----',
  '',
].join('\n')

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

export const SPRAWL_OTA_PUBLIC_KEY: string = resolveOtaPublicKey() ?? CHECKED_IN_PUBLIC_KEY
