# Lead as Sole Judge (No Separate Critic or Objective Verifier Runner)

Sprawl always starts with a mandatory **Lead** (`a0`) who owns verification, judging, and final **Deliverables**, rather than running a separate global Critic agent or a built-in `--verify` command runner. Separate zero-context critics added 30–180s of opaque latency, misgraded conversational **Follow-ups** against the original prompt, and suffered from ungrounded persuasion bias; meanwhile, the **Lead** already has full shell/workspace access to run tests, benchmarks, builds, and renders directly, and can dispatch an on-demand grounded **Falsifier** child whenever independent adversarial testing is warranted.

## Considered Options

- **Mandatory global Adversarial Critic + Human Gate:** Rejected after live dogfooding—slow, opaque, frequently timed out, and blocked natural iterative **Chat** and **Follow-ups**.
- **Built-in `--verify` pass/fail & numeric runner:** Rejected to keep configuration, CLI flags, and TUI chrome minimal; any test or benchmark command can be run directly by the **Lead** or a **Branch** inside its isolated workspace.

## Consequences

- Every **Run** has one clear owner (**Lead**) and direct-to-**Result** delivery with continuous **Chat**.
- Verification rigor depends on **Lead** prompt discipline and discretionary **Falsifier** use rather than a forced external gate, with the user acting as final judge in **Chat**.
