# Sprawl on GitHub Pages

## Preview locally

From the repository root, use the Bun and Node.js versions in [`.tool-versions`](../.tool-versions) and Python 3.7 or later.

```sh
bun install --frozen-lockfile
bun run build:site
python3 -m http.server 8000 --bind 127.0.0.1 --directory dist/site
```

Open [the preview](http://127.0.0.1:8000/). After editing `site/`, rerun `bun run build:site` and refresh. Keep asset links relative so they work under `/sprawl/`.

The page self-hosts [Mona Sans](https://github.com/github/mona-sans). The Latin variable WOFF2 and [license](assets/mona-sans-OFL.txt) come from `@fontsource-variable/mona-sans@6.0.2`.

## Regenerate the artwork

Edit [the logo and banner generator](../tools/brand.mjs) or [the swarm curves](strands.js), then run these commands from the repository root. Regeneration overwrites the SVGs in [assets](assets/). Commit the updated SVGs alongside the source changes.

```sh
bun tools/brand.mjs
bun tools/swarm-poster.mjs
bun run build:site
```

The first script draws the [transparent logo](assets/sprawl.svg), [square icon](assets/icon.svg) and [README banner](assets/banner.svg) using the terminal palette. The second projects the same [strands](strands.js) as the Three.js animation into a [still image](assets/swarm.svg) for reduced motion and browsers without JavaScript or WebGL.

## Refresh the terminal capture

The README and the site share one [screenshot](assets/agent-tree.png) of the real Sprawl TUI. The duplicate charge incident and the agents’ messages are simulated.

For a local preview or MP4, follow [Record a Sprawl demo](../tools/capture-demo.md). Those files go in `dist/demo/` and stay out of the site build.

To **replace the shared example**, use macOS or Linux with Google Chrome. After the frozen install above, run these commands from the repository root.

```sh
bun run demo:setup
bun tools/capture-demo.mjs
bun run build:site
```

The direct capture command writes the final `checkout` frame and [plain-text transcript](assets/agent-tree.txt). The site build embeds the transcript in the page so it wraps on phones and works without JavaScript. Check the walkthrough against the messages and commit both assets together.

## Publish

1. Once the [workflow](../.github/workflows/pages.yml) is on the default branch, select **GitHub Actions** under **Settings → Pages → Build and deployment → Source**.
2. Go to **Actions → Deploy GitHub Pages → Run workflow**, select the default branch, and run it.
3. Open the `github-pages` environment link in the completed run.

Only `dist/site/` is published. Each deployment requires a manual run. The workflow rejects tags and other branches before checkout.
