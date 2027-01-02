import { CubicBezierCurve3, Vector3 } from 'three'

// Coordinates in the poster's 800 × 640 frame, with z toward the viewer.
function point(x, y, z) {
  return new Vector3(x - 400, 320 - y, z)
}

function path(angle, spread) {
  const start = point(46, 412, 0)
  const end = point(754, 228, 0)
  const mid = point(400, 320 + 60 * Math.sin(angle) + spread, 90 * Math.cos(angle))
  const across = new Vector3(130, 28 * Math.cos(angle), 60 * Math.sin(angle))
  const bends = [1, -1].map((sign) => {
    const outer = Math.cos(angle + sign * 1.1)
    const turn = point(
      400 + sign * (200 + 88 * outer + spread * 0.4),
      320 + sign * (96 + 48 * outer + spread),
      120 * Math.sin(angle + sign * 1.1),
    )
    const tangent = new Vector3(32, 122 + 56 * outer, 90 * Math.cos(angle))
    const tail = point(
      400 - sign * 176,
      320 + sign * (186 + 154 * Math.sin(angle + sign * 1.5) + spread),
      -120 * outer,
    )
    return { turn, tangent, tail }
  })
  const [lower, upper] = bends
  return [
    new CubicBezierCurve3(start, lower.tail, lower.turn.clone().sub(lower.tangent), lower.turn),
    new CubicBezierCurve3(
      lower.turn,
      lower.turn.clone().add(lower.tangent),
      mid.clone().add(across),
      mid,
    ),
    new CubicBezierCurve3(
      mid,
      mid.clone().sub(across),
      upper.turn.clone().sub(upper.tangent),
      upper.turn,
    ),
    new CubicBezierCurve3(upper.turn, upper.turn.clone().add(upper.tangent), upper.tail, end),
  ]
}

// Deterministic so the poster and the first frame use the very same filaments.
export function strands() {
  let seed = 83
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  const traces = []
  for (let arm = 0; arm < 6; arm++) {
    for (let i = 0; i < 52; i++) {
      const loose = i > 35
      const pink = arm === 0 && i < 28
      const angle = (arm * Math.PI) / 3 + (i - 16) * 0.019
      const spread = (random() - 0.5) * (loose ? 135 : 8)
      traces.push({
        curves: path(angle, spread),
        pink,
        opacity: loose ? 0.18 + random() * 0.32 : 0.36 + random() * 0.55,
        size: i === 16 ? 2.2 : 0.8 + random() ** 3 * 1.8,
        spacing: i % 5 === 1 && !loose ? 0 : (loose ? 17 : 4) + random() ** 2 * 20,
        speed: 82 + random() * 51,
        phase: random(),
        signal: (arm * 0.38 + 0.3) % 1,
      })
    }
  }
  return traces.toSorted((a, b) => Number(a.pink) - Number(b.pink))
}
