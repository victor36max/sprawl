import {
  BufferGeometry,
  Float32BufferAttribute,
  OrthographicCamera,
  Points,
  Scene,
  ShaderMaterial,
  WebGLRenderer,
} from 'three'
import { strands } from './strands.js'

// Each strand is sampled only once. All particles on a section advance together,
// so a particle reaching the next sample hands off to its neighbor seamlessly.
function particles() {
  const paths = strands()
  const sections = paths.flatMap((strand) =>
    strand.curves.map((curve, section) => {
      curve.arcLengthDivisions = 48
      const count = Math.ceil(curve.getLength() / (strand.spacing || 0.8))
      return { curve, section, count, strand }
    }),
  )
  const total = sections.reduce((sum, path) => sum + path.count, 2)
  const position = new Float32BufferAttribute(total * 3, 3)
  const next = new Float32BufferAttribute(total * 3, 3)
  const flow = new Float32BufferAttribute(total * 4, 4)
  const ink = new Float32BufferAttribute(total * 4, 4)
  let index = 0
  for (const { curve, count, section, strand } of sections) {
    const { pink, opacity, spacing, size, speed, phase, signal } = strand
    const samples = curve.getSpacedPoints(count)
    for (let i = 0; i < count; i++) {
      samples[i].toArray(position.array, index * 3)
      samples[i + 1].toArray(next.array, index * 3)
      flow.setXYZW(index, phase, spacing ? speed / spacing : 0, (section + i / count) / 4, signal)
      ink.setXYZW(index, spacing ? size : 1, spacing ? opacity : opacity * 0.54, Number(pink), 0)
      index++
    }
  }

  // Pin the fork and join with the TUI's square cursor shape.
  const [first, , , last] = paths[0].curves
  for (const [i, point] of [first.v0, last.v3].entries()) {
    point.toArray(position.array, index * 3)
    point.toArray(next.array, index * 3)
    ink.setXYZW(index, 17, 1, i, 1)
    index++
  }

  const geometry = new BufferGeometry()
  geometry.setAttribute('position', position)
  geometry.setAttribute('nextPosition', next)
  geometry.setAttribute('flow', flow)
  geometry.setAttribute('ink', ink)
  return geometry
}

const vertexShader = `
  uniform float time;
  uniform float scale;
  attribute vec3 nextPosition;
  attribute vec4 flow;
  attribute vec4 ink;
  varying vec4 tint;
  varying float cursor;
  void main() {
    cursor = ink.w;
    float phase = fract(flow.x + flow.y * time);
    vec3 p = mix(position, nextPosition, phase);
    vec4 view = modelViewMatrix * vec4(p, 1.);
    gl_Position = projectionMatrix * view;
    float depth = smoothstep(-130., 130., view.z + 600.);
    float lag = fract(flow.w + time * .117 - flow.z + .018);
    float packet = smoothstep(0., .018, lag) * (1. - smoothstep(.018, .11, lag));
    vec3 silver = mix(vec3(.50, .54, .59), vec3(.94, .95, .96), depth);
    vec3 pink = mix(vec3(.86, .24, .60), vec3(1., .29, .69), depth);
    vec3 color = mix(silver, pink, ink.z);
    float size = ink.x * scale * (.87 + depth * .35 + packet * .8 + ink.z * .27);
    gl_PointSize = cursor > .5 ? ink.x * scale : max(size, 1.);
    tint = vec4(mix(color, vec3(1.), packet * .36), min(1., size) * ink.y * (.85 + packet + .3 * ink.z));
  }
`
const fragmentShader = `
  varying vec4 tint;
  varying float cursor;
  void main() {
    vec2 cell = abs(gl_PointCoord - .5);
    float edge = max(cell.x, cell.y);
    gl_FragColor = cursor > .5 && edge > .33 ? vec4(.063,.067,.075,1.) : tint;
  }
`

function sceneFor(canvas, context) {
  const renderer = new WebGLRenderer({ canvas, context, alpha: true })
  renderer.debug.onShaderError = () => {
    throw new Error('Swarm shader failed to compile')
  }
  const uniforms = { time: { value: 0 }, scale: { value: 1 } }
  const material = new ShaderMaterial({
    uniforms,
    vertexShader,
    fragmentShader,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  })
  const geometry = particles()
  const scene = new Scene()
  scene.add(new Points(geometry, material))
  const camera = new OrthographicCamera()
  camera.position.z = 600

  return {
    resize() {
      const { clientWidth: width, clientHeight: height } = canvas
      const ratio = Math.min(window.devicePixelRatio, 2)
      renderer.setPixelRatio(ratio)
      renderer.setSize(width, height, false)
      const scale = Math.min(width / 800, height / 640)
      uniforms.scale.value = scale * ratio
      camera.right = width / (2 * scale)
      camera.left = -camera.right
      camera.top = height / (2 * scale)
      camera.bottom = -camera.top
      camera.updateProjectionMatrix()
    },
    draw(time, x, y) {
      uniforms.time.value = time
      scene.rotation.y = Math.sin(time * 0.37) * 0.16 + x * 0.24
      scene.rotation.x = Math.sin(time * 0.58) * 0.12 + y * 0.2
      renderer.render(scene, camera)
    },
    dispose() {
      renderer.clear()
      geometry.dispose()
      material.dispose()
      renderer.dispose()
    },
  }
}

export function mountSwarm(canvas) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const listeners = new AbortController()
  const { signal } = listeners
  const poster = canvas.style.backgroundImage
  let scene
  let paused = false
  let visible = false
  let frame = 0
  let elapsed = 0
  let lastTime
  let x = 0
  let y = 0
  let targetX = 0
  let targetY = 0

  function stop() {
    cancelAnimationFrame(frame)
    lastTime = undefined
  }

  function fallback() {
    stop()
    canvas.style.backgroundImage = poster
    delete canvas.dataset.animated
    scene?.dispose()
    scene = null
  }

  function render(now) {
    const dt = Math.min((now - (lastTime ?? now)) / 1000, 0.05)
    lastTime = now
    elapsed += dt
    const ease = 1 - Math.exp(-dt * 4)
    x += (targetX - x) * ease
    y += (targetY - y) * ease
    scene.draw(elapsed, x, y)
    if (!paused) frame = requestAnimationFrame(render)
  }

  function sync() {
    stop()
    if (reduced.matches) {
      fallback()
      return
    }
    if (
      signal.aborted ||
      document.hidden ||
      !visible ||
      !canvas.clientWidth ||
      !canvas.clientHeight
    )
      return
    try {
      if (!scene) {
        const gl = canvas.getContext('webgl2', {
          alpha: true,
          depth: false,
          powerPreference: 'low-power',
        })
        if (!gl || gl.isContextLost()) return
        scene = sceneFor(canvas, gl)
      }
      scene.resize()
      render(performance.now())
      canvas.style.backgroundImage = 'none'
      canvas.dataset.animated = 'true'
    } catch {
      fallback()
    }
  }

  const intersection = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    sync()
  })
  const resize = new ResizeObserver(sync)
  intersection.observe(canvas)
  resize.observe(canvas)
  document.addEventListener('visibilitychange', sync, { signal })
  reduced.addEventListener('change', sync, { signal })
  canvas.addEventListener(
    'webglcontextlost',
    (event) => {
      event.preventDefault()
      fallback()
    },
    { signal },
  )
  canvas.addEventListener('webglcontextrestored', sync, { signal })
  canvas.addEventListener(
    'pointermove',
    (event) => {
      if (event.pointerType === 'touch' || paused) return
      const box = canvas.getBoundingClientRect()
      targetX = ((event.clientX - box.left) / box.width) * 2 - 1
      targetY = ((event.clientY - box.top) / box.height) * 2 - 1
    },
    { signal },
  )
  canvas.addEventListener(
    'pointerleave',
    () => {
      targetX = targetY = 0
    },
    { signal },
  )

  return {
    setPaused(value) {
      paused = value
      sync()
    },
    dispose() {
      listeners.abort()
      intersection.disconnect()
      resize.disconnect()
      fallback()
    },
  }
}
