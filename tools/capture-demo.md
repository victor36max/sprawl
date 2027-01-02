# Capture the Sprawl terminal

Use macOS or Linux with Bun 1.4.5, npm and Google Chrome. Run these commands from the repository root. The optional terminal, font and browser packages stay in an ignored directory.

```sh
bun install --frozen-lockfile
npm install --prefix node_modules/.sprawl-capture --ignore-scripts --no-audit --no-fund \
  @xterm/xterm@6.0.0 playwright-core@1.66.1 @fontsource/jetbrains-mono@6.0.3
```

First check the launcher and its logo.

```sh
bun tools/capture-demo.mjs --launcher
```

Open `node_modules/.sprawl-capture/launcher.png` and check the top strip and bottom action rail. This runs the bare Sprawl CLI in a pseudo-terminal, waits for the Quit action to appear and sends Ctrl+C. It leaves the site untouched.

To regenerate the example and its reading-order transcript, run

```sh
bun tools/capture-demo.mjs
```

The example uses simulated events and the production TUI. It makes no agent calls. The capture runs `bun tools/demo-run.ts` in a 128×42 pseudo-terminal with truecolor enabled. Once the demo signals readiness through `SPRAWL_DEMO_READY` and the terminal settles, the tool saves the bytes received so far and sends `q` to quit.

- `site/assets/agent-tree.png` shows the whole xterm.js screen in headless Chrome at 2× resolution. JetBrains Mono is loaded locally. Browser and system font differences can affect pixels.
- `site/assets/agent-tree.txt` comes from `bun tools/demo-run.ts --transcript` and presents the events in reading order.
- `node_modules/.sprawl-capture/agent-tree.ansi` contains the original bytes sent to xterm.js. The adjacent `agent-tree.txt` contains the screen rows read back from the terminal buffer. Use these local files to check what reached the terminal and what was visible.

Review the entire PNG, including the logo, both panes and the last line. Check the incident details against the published transcript before committing the two site assets.
