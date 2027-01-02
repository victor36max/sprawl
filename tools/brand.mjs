// Run `bun tools/brand.mjs` to regenerate the mark, icon and README banner.
import { writeFileSync } from 'node:fs'
import { colorToHex, parseColor } from '@earendil-works/pi-tui'
import { CubicBezierCurve3, PerspectiveCamera, Vector3 } from 'three'
import { EXPOSURE_DARK_RAW_TOKENS as zones, ZONE_SWATCH_TOKENS } from '../src/tui/theme.ts'

const pink = colorToHex(parseColor(zones.FILTRATION))
const white = zones.Z10
const width = 1440
const height = 420

function save(name, w, h, description, body) {
  writeFileSync(
    new URL(`../site/assets/${name}.svg`, import.meta.url),
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-labelledby="title desc">
  <title id="title">Sprawl</title>
  <desc id="desc">${description}</desc>
${body}
</svg>
`,
  )
}

// A half-turn maps the top track to the bottom one. Keep the gap open even at 16px.
const rail = 'M63 2H22L2 22V28L14 40H41L35 46H16L10 52H38L50 40L44 34H17L8 25L25 8H57Z'
const mark = `  <g fill="${white}">
    <path d="${rail}"/>
    <path transform="rotate(180 32 32)" d="${rail}"/>
  </g>`
save('sprawl', 64, 64, 'Two parallel tracks fold into an angular S.', mark)

save(
  'icon',
  76,
  76,
  'Sprawl symbol on charcoal.',
  `  <rect width="76" height="76" fill="${zones.Z0}"/>
  <g transform="translate(6 6)">
${mark}
  </g>`,
)

// Draw the remaining five capitals on the same 60-unit cap height as the S.
const word = `  <g transform="translate(65 146) scale(2)" fill="${white}" fill-rule="evenodd">
${mark}
    <path transform="translate(68 2)" d="M0 0H40L50 10V32L40 42H15V60H0Z M15 13V29H35V13Z"/>
    <path transform="translate(126 2)" d="M0 0H40L50 10V31L42 39L55 60H37L26 40H15V60H0Z M15 13V27H35V13Z"/>
    <path transform="translate(185 2)" d="M0 60L19 0H43L62 60H46L43 50H19L16 60Z M23 37H39L32 13H30Z"/>
    <path transform="translate(240 2)" d="M0 0H15L23 39L32 0H49L58 39L66 0H81L67 60H49L40.5 26L32 60H14Z"/>
    <path transform="translate(327 2)" d="M0 0H15V46H49L35 60H0Z"/>
  </g>`

// Coordinates are local to the centre of the swarm. Project each strand through
// a perspective camera so foreground loops grow as the bundle turns toward us.
const camera = new PerspectiveCamera(25, width / height, 1, 2000)
camera.position.z = height / (2 * Math.tan((camera.fov * Math.PI) / 360))
camera.updateMatrixWorld()

function project(point) {
  const { x, y } = point.project(camera)
  return [Math.round(1110 + (x * width) / 2), Math.round(((1 - y) * height) / 2)]
}

const spine = [
  [
    [-650, -420, -60],
    [-415, 30, 70],
    [165, -238, 190],
    [165, -84, 135],
  ],
  [
    [165, -84, 135],
    [165, 70, 80],
    [-185, -47, -40],
    [-185, 101, -10],
  ],
  [
    [-185, 101, -10],
    [-185, 249, 20],
    [180, 68, 90],
    [460, 270, 120],
  ],
].map((points) => new CubicBezierCurve3(...points.map((p) => new Vector3(...p))))

// Sweep six bundles of rails around the cubic spine. The rotating cross
// section opens up between turns and narrows as the branches converge.
function strand(angle, drift = 0) {
  const points = []
  for (const [i, curve] of spine.entries()) {
    for (let step = i === 0 ? 0 : 1; step <= 14; step++) {
      const t = step / 14
      const u = (i + t) / spine.length
      const phi = angle + u * 7.9 - 0.64
      const radius =
        50 +
        35 * Math.cos(u * 4 * Math.PI) +
        drift * (1 + Math.cos(phi) * Math.cos(3 * Math.PI * u))
      const p = curve.getPoint(t)
      const tangent = curve.getTangent(t)
      const side = new Vector3(-tangent.y, tangent.x, 0).normalize()
      p.addScaledVector(side, Math.cos(phi) * radius)
      p.z += Math.sin(phi) * radius * 1.5
      points.push(project(p))
    }
  }
  return points
}

// Quadratic splines through midpoints keep SVG paths short without faceting.
function path(points) {
  const midpoints = points
    .slice(1)
    .map(([x, y], i) => [(x + points[i][0]) / 2, (y + points[i][1]) / 2])
  return `M${midpoints[0]}Q${points[1]} ${midpoints[1]}T${midpoints.slice(2).join(' ')}`
}

// Fine strands swing wide on the outside of each bend. Stagger their square
// signals, keeping enough margin that none of the signals clip at the trim.
function satellites(index, color) {
  const lines = []
  for (let i = 0; i < 5; i++) {
    const angle = ((index - 0.2 * i) * Math.PI) / 3
    const points = strand(angle, 6.5 * (i + 1))
    const dotted = i % 2 === 0
    lines.push(
      `    <path d="${path(points)}" stroke="${color}" stroke-opacity="${dotted ? 0.44 : 0.36}" stroke-width="${dotted ? 2 : 0.75}" stroke-dasharray="${dotted ? '0.5 10' : '32 3'}"/>`,
    )
    const [x, y] = points[7 + ((5 * i + 4 * index) % 30)]
    if (x < 16 || x > width - 16 || y < 16 || y > height - 16) continue
    const size = 4 + ((i * 5 + index * 2) % 7)
    lines.push(
      `    <rect x="${x - size / 2}" y="${y - size / 2}" width="${size}" height="${size}" fill="${color}"/>`,
    )
  }
  return lines.join('\n')
}

function branch(index, stroke) {
  const rails = []
  for (let i = 0; i < 20; i++) {
    const angle = ((index + (0.56 * i) / 19) * Math.PI) / 3
    const points = strand(angle)
    const dashed = i % 3 === 0 ? ' stroke-dasharray="1 5"' : ''
    const opacity = (0.22 + 0.76 * (i / 19) ** 2).toFixed(2)
    rails.push(
      `    <path d="${path(points)}" stroke="${stroke}" stroke-opacity="${opacity}" stroke-width="${i % 3 === 0 ? 2.3 : 1.15}"${dashed}/>`,
    )
  }
  return rails.join('\n')
}

const swatch = ZONE_SWATCH_TOKENS.map(
  (zone, i) =>
    `    <rect x="${67 + 19 * i}" y="351" width="18" height="18" fill="${zones[zone]}"/>`,
).join('\n')
const branches = [white, white, pink, white, white, pink]
const banner = `  <rect width="${width}" height="${height}" fill="${zones.Z0}"/>
  <g fill="none" stroke-linecap="square">
${branches.map((color, i) => satellites(i, color)).join('\n')}
${branches.map((color, i) => branch(i, color)).join('\n')}
  </g>
${word}
  <g>
    <rect x="66" y="350" fill="${zones.Z5}" width="134" height="20"/>
${swatch}
    <path d="M67 60h20m-10 -10v20 M730 60h20m-10 -10v20" stroke="${zones.Z6}" stroke-width="1.5"/>
  </g>`
save(
  'banner',
  width,
  height,
  'Sprawl. Six branching streams of white and pink filaments weave into an S.',
  banner,
)
