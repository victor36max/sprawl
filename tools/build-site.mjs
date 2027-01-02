import { cpSync, readFileSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'

const root = join(import.meta.dirname, '..')
const site = join(root, 'site')
const outdir = join(root, 'dist/site')
const license = readFileSync(join(root, 'node_modules/three/LICENSE'), 'utf8')

rmSync(outdir, { recursive: true, force: true })
for (const file of ['index.html', 'style.css', 'assets']) {
  cpSync(join(site, file), join(outdir, file), {
    recursive: true,
    filter: (path) => !basename(path).startsWith('.') && !/\.([cm]?js|md)$/i.test(path),
  })
}

// Check the relative asset references as they will resolve from the published page.
for (const file of ['index.html', 'style.css']) {
  const output = join(outdir, file)
  const source = readFileSync(output, 'utf8')
  for (const [, path] of source.matchAll(
    /(?:href=|src=|url\()\s*["']?(\.\/assets\/[^)"'?#\s]+)/g,
  )) {
    if (!(await Bun.file(join(outdir, path)).exists()))
      throw new Error(`Missing ${path} from ${file}`)
  }

  if (file === 'index.html') {
    const transcript = readFileSync(join(outdir, 'assets/agent-tree.txt'), 'utf8')
    const page = source.replace('<!-- agent-tree.txt -->', () => Bun.escapeHTML(transcript))
    if (page === source) throw new Error('Missing transcript placeholder in index.html')
    await Bun.write(output, page)
  }
}

await Bun.build({
  entrypoints: [join(site, 'main.js')],
  outdir,
  target: 'browser',
  format: 'esm',
  minify: true,
  banner: `/*!\n${license}*/`,
})
