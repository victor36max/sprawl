import { strands } from '../site/strands.js'

const xy = (p) => Math.round(p.x + 400) + ' ' + Math.round(320 - p.y)
const svg = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 640" fill="none">',
  '<title>Sprawl — six streams converge</title>',
  '<g stroke="#f0f2f5" stroke-linecap="square">',
]
const paths = strands()
for (const { curves, pink, opacity, size, spacing, phase } of paths) {
  const [a, b, c, d] = curves
  const path =
    'M' +
    xy(a.v0) +
    'C' +
    [a.v1, a.v2, a.v3].map(xy).join(' ') +
    'S' +
    [b.v2, b.v3, c.v2, c.v3, d.v2, d.v3].map(xy).join(' ')
  const ink = pink ? ' stroke="#ff47a8"' : ''
  const dots = spacing
    ? ` stroke-dasharray=".1 ${spacing.toFixed(1)}" stroke-dashoffset="${(phase * spacing).toFixed(1)}"`
    : ''
  svg.push(
    `<path d="${path}"${ink} stroke-width="${((spacing ? size : size * 0.5) * (pink ? 1.32 : 1)).toFixed(1)}" opacity="${Math.min(1, opacity * (spacing ? 0.85 : 0.65) * (pink ? 1.5 : 1)).toFixed(2)}"${dots}/>`,
  )
}
svg.push('</g>')
const [first, , , last] = paths[0].curves
for (const [i, point] of [first.v0, last.v3].entries()) {
  svg.push(
    `<rect transform="translate(${xy(point)})" x="-7" y="-7" width="14" height="14" fill="${i ? '#ff47a8' : '#f0f2f5'}" stroke="#101113" stroke-width="3"/>`,
  )
}
svg.push('</svg>')
await Bun.write(new URL('../site/assets/swarm.svg', import.meta.url), svg.join('\n') + '\n')
