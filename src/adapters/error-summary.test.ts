import { describe, expect, it } from 'vitest'
import {
  isFatalProviderError,
  isHtmlErrorPayload,
  isUnfencedHtmlErrorPayload,
  summarizeErrorMessage,
} from '@/adapters/error-summary'

function buildBloatedCloudflareWafHtml(sizeBytes = 22_000): string {
  const cssLine = '.cf-grid-item { display: flex; background: #fff; margin: 4px; }\n'
  const paddingCss = cssLine.repeat(Math.ceil(sizeBytes / cssLine.length))
  const svgIcon =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><path d="M10 10 L110 110 Z"/></svg>'
  return [
    '403 Forbidden: <!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <title>Unable to load site</title>',
    `  <style>${paddingCss}</style>`,
    '  <script>window.__cf_chl_opt = { cType: "managed" };</script>',
    '</head>',
    '<body>',
    `  ${svgIcon}`,
    '  <main>',
    '    <h1>Unable to load site</h1>',
    '    <p>OpenAI&apos;s services are not available in your region &amp; access was blocked.</p>',
    '    <footer>Cloudflare Ray ID: 9a1b2c3d4e5f6789</footer>',
    '  </main>',
    '</body>',
    '</html>',
  ].join('\n')
}

describe('adapters/error-summary', () => {
  it('collapses a 20KB+ HTML WAF error page into a concise single-line summary without HTML/SVG/CSS', () => {
    const rawHtml = buildBloatedCloudflareWafHtml(22_000)
    expect(rawHtml.length).toBeGreaterThan(20_000)
    expect(isHtmlErrorPayload(rawHtml)).toBe(true)
    expect(isFatalProviderError(rawHtml)).toBe(true)

    const summary = summarizeErrorMessage(rawHtml)
    expect(summary.length).toBeLessThanOrEqual(280)
    expect(summary).not.toContain('\n')
    expect(summary).not.toContain('<style')
    expect(summary).not.toContain('<svg')
    expect(summary).not.toContain('<script')
    expect(summary).not.toContain('<!DOCTYPE')
    expect(summary).not.toContain('.cf-grid-item')
    expect(summary).toContain('403')
    expect(summary).toContain('Unable to load site')
    expect(summary).toContain(
      "OpenAI's services are not available in your region & access was blocked.",
    )
    expect(summary).toContain('Ray ID: 9a1b2c3d4e5f6789')
  })

  it('preserves short plain-text error messages intact', () => {
    expect(summarizeErrorMessage('Provider returned HTTP 429 rate_limit_exceeded')).toBe(
      'Provider returned HTTP 429 rate_limit_exceeded',
    )
    expect(summarizeErrorMessage('CLI segfaulted')).toBe('CLI segfaulted')
    expect(summarizeErrorMessage('   ')).toBe('')
  })

  it('summarizes raw HTML without prefix and handles numeric HTML entities & request IDs', () => {
    const nginx502 = [
      '<html>',
      '<head><title>502 Bad Gateway</title></head>',
      '<body><center><h1>502 Bad Gateway</h1></center><p>Upstream &#39;api&#39; &#x26; proxy failed (Request ID: req_abc12345)</p></body>',
      '</html>',
    ].join('\n')

    const summary = summarizeErrorMessage(nginx502)
    expect(summary).toContain('HTTP 502 Bad Gateway')
    expect(summary).toContain("Upstream 'api' & proxy failed")
    expect(summary).toContain('Request ID: req_abc12345')
    expect(summary).not.toContain('<h1>')
    expect(summary).not.toContain('\n')
  })

  it('truncates oversized non-HTML error payloads cleanly while preserving trace IDs', () => {
    const hugeBody = `API gateway error: ${'detail '.repeat(100)} Ray ID: 1122334455667788`
    const summary = summarizeErrorMessage(hugeBody, { maxChars: 140 })
    expect(summary.length).toBeLessThanOrEqual(140)
    expect(summary).not.toContain('\n')
    expect(summary).toContain('API gateway error:')
    expect(summary).toContain('Ray ID: 1122334455667788')
  })

  it('classifies fatal provider/auth/region/WAF errors vs transient errors accurately', () => {
    expect(isFatalProviderError('HTTP 401 Unauthorized: invalid_api_key')).toBe(true)
    expect(isFatalProviderError('HTTP 403 Forbidden: unsupported country or region')).toBe(true)
    expect(isFatalProviderError('Error: insufficient_quota for billing account')).toBe(true)
    expect(isFatalProviderError('connect ECONNREFUSED 127.0.0.1:443')).toBe(true)
    expect(isFatalProviderError('<!DOCTYPE html><html><body>Access denied</body></html>')).toBe(
      true,
    )

    expect(isFatalProviderError('Provider returned HTTP 429 rate_limit_exceeded')).toBe(false)
    expect(isFatalProviderError('Temporary upstream 503 service overloaded')).toBe(false)
    expect(isFatalProviderError('')).toBe(false)
  })

  it('does not misclassify normal prose mentioning HTML/SVG tags as an HTML error payload', () => {
    const proseSamples = [
      'I will fix the <svg> icon in the header.',
      'Check the <head> and <title> tags before shipping.',
      'Move inline <style> and <script> blocks out of <body>.',
      'Make sure <html> has lang="en" and <body> uses flexbox.',
      'In <html>, put metadata in <head> and content in <body>.',
      'Insert the analytics snippet right before </head> or </body>.',
      'Always start HTML files with <!DOCTYPE html> at the top.',
      'Use `<!DOCTYPE html>` and `<head><title>App</title></head>` in index.html.',
      'Change <title>Home</title> to <title>Dashboard</title> in the template.',
      'The button renders an <svg><path d="M0 0 L10 10"/></svg> arrow.',
      'Example: `<html><body>Hello</body></html>`',
    ]

    for (const sample of proseSamples) {
      expect(isHtmlErrorPayload(sample), `expected false for: ${sample}`).toBe(false)
      expect(isUnfencedHtmlErrorPayload(sample), `expected unfenced false for: ${sample}`).toBe(
        false,
      )
      expect(summarizeErrorMessage(sample)).toBe(sample)
    }

    const fencedHtml = '```html\n<!DOCTYPE html><html><body><h1>Hi</h1></body></html>\n```'
    expect(isUnfencedHtmlErrorPayload(fencedHtml)).toBe(false)
  })

  it('detects full and chunked Cloudflare/nginx HTML error pages reliably', () => {
    const htmlSamples = [
      '<!DOCTYPE html>',
      '403 Forbidden: <!DOCTYPE html>',
      '<html lang="en">\n<head>\n<title>Unable to load site</title>',
      '<html><body><h1>502 Bad Gateway</h1>',
      '<head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1>',
      '<p>Access restricted by WAF. Ray ID: fedcba0987654321</p></body></html>',
      '502 Bad Gateway: <title>502 Bad Gateway</title><h1>502 Bad Gateway</h1>',
      '<style>.err{color:red}</style><h1>Service Unavailable</h1>',
      '<svg viewBox="0 0 10 10"><path d="M0 0"/></svg><h1>Unable to load site</h1>',
    ]

    for (const sample of htmlSamples) {
      expect(isHtmlErrorPayload(sample), `expected true for: ${sample}`).toBe(true)
      expect(isUnfencedHtmlErrorPayload(sample), `expected unfenced true for: ${sample}`).toBe(true)
    }
  })
})
