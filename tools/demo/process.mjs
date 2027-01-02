// Bun's PTY and ordinary pipes share the same detached process-group lifecycle.
import { isProcessGroupAlive, signalProcessGroup } from '../../src/adapters/process.ts'

export async function withInterrupts(work) {
  const controller = new AbortController()
  const cancel = () => controller.abort(new Error('Capture interrupted'))
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  for (const name of signals) process.on(name, cancel)
  try {
    return await work(controller.signal)
  } finally {
    for (const name of signals) process.off(name, cancel)
  }
}

export async function runCommand(
  argv,
  { signal, cwd, env, timeoutMs = 120_000, graceMs = 250, terminal, onPoll } = {},
) {
  signal?.throwIfAborted()
  const child = Bun.spawn(argv, {
    cwd,
    env,
    detached: true,
    ...(terminal ? { terminal } : { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }),
  })
  let output
  try {
    // Drain both pipes while the command runs. Wait for EOF after terminating
    // surviving descendants, which may still have the write ends open.
    if (!terminal)
      output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    const deadline = performance.now() + timeoutMs
    while (child.exitCode === null && child.signalCode === null) {
      signal?.throwIfAborted()
      if (performance.now() > deadline) throw new Error(`Timed out running ${argv[0]}`)
      onPoll?.(child.terminal)
      await Bun.sleep(20)
    }
  } finally {
    if (isProcessGroupAlive(child.pid)) {
      signalProcessGroup(child, 'SIGTERM')
      await Bun.sleep(graceMs)
      if (isProcessGroupAlive(child.pid)) signalProcessGroup(child, 'SIGKILL')
    }
    await child.exited
    child.terminal?.close()
  }
  const [stdout, stderr] = (await output) ?? ['', '']
  signal?.throwIfAborted()
  if (child.exitCode !== 0)
    throw new Error(
      `${argv[0]} exited with ${child.signalCode ?? child.exitCode}. ${stderr.trim()}`,
    )
  return stdout
}
