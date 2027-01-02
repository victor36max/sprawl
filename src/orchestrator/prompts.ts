import { isRecord } from '@/adapters/driver'
import { validateSpawnDiversity } from '@/mcp/diversity'
import type { SpawnChildSpec } from '@/mcp/types'
import { formatDeadEndAntiPheromoneRule, type PriorDeadEnd } from '@/store/dead-ends'
import type { FalsificationVerdict } from '@/store/falsifier'
import {
  evaluateFindingsCompactionNeed,
  formatFindingsCompactionHint,
  selectFindingsForPromptContext,
} from '@/store/findings-checkpoint'
import { formatProjectMemoryPromptSection, type LoadedProjectMemory } from '@/store/memory'
import {
  isLeadCoordinatorAgent,
  LEAD_COORDINATOR_AGENT_ID,
  type AgentRecord,
  type ChannelRecord,
  type EliteRecord,
  type MessageRecord,
  type ProposalRecord,
  type RunRecord,
} from '@/store/types'
import type { StallReason } from '@/orchestrator/types'

interface DiverseLensTemplate {
  readonly hypothesis: string
  readonly angle: string
}

export type RootHypothesisDomain = 'engineering' | 'research'

export interface RootCohortContext {
  readonly mode?: RunRecord['mode']
}

function truncatePreview(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return ''
  }
  if (text.length <= maxChars) {
    return text
  }
  const marker = '\n...[truncated]...\n'
  if (maxChars <= marker.length + 4) {
    return text.slice(text.length - maxChars)
  }
  const available = maxChars - marker.length
  const headLen = Math.floor(available * 0.4)
  const tailLen = available - headLen
  return `${text.slice(0, headLen)}${marker}${text.slice(text.length - tailLen)}`
}

const ENGINEERING_PROMPT_PATTERNS: readonly RegExp[] = [
  /\b(?:refactor|refactoring|debug|debugging|bugfix|stack\s*trace|segfault|memory\s+leak|race\s+condition|deadlock)\b/i,
  /\b(?:latency|p99|p95|throughput|benchmark|profiler|profiling|compiler|parser|lexer|runtime|transpiler)\b/i,
  /\b(?:codebase|repository|git\s+worktree|pull\s+request|unit\s+test|integration\s+test|test\s+suite|typecheck|linter)\b/i,
  /\b(?:sql|query\s+planner|database\s+index|schema\s+migration|rest\s+api|graphql|grpc|webhook|microservice|endpoint)\b/i,
  /\b(?:typescript|javascript|python|rust|golang|c\+\+|vitest|jest|pytest|webpack|docker|kubernetes|ci\/cd)\b/i,
  /\b(?:implement|implementation|algorithm|data\s+structure|lock-free|serialization|cache\s+invalidation|concurrency)\b/i,
  /\bsrc\/[a-z0-9_./-]+|\.[cm]?[jt]sx?\b|\.py\b|\.rs\b|\.go\b/i,
]

const RESEARCH_PROMPT_PATTERNS: readonly RegExp[] = [
  /\b(?:research|forecast|forecasting|predict|prediction|outlook|scenario|scenarios|projection)\b/i,
  /\b(?:market|markets|macroeconomic|economy|economic|geopolitic|geopolitical|policy|regulatory|regulation)\b/i,
  /\b(?:strategy|strategic|positioning|go-to-market|gtm|business\s+model|pricing|monetization|distribution)\b/i,
  /\b(?:competitive|competitor|landscape|industry|ecosystem|sector|investment|thesis|valuation|portfolio)\b/i,
  /\b(?:analysis|analyze|evaluate|compare|comparison|survey|literature|report|briefing|memo|essay|whitepaper)\b/i,
  /\b(?:audience|growth|content\s+strategy|editorial|narrative|brand|trend|trends|adoption|sentiment)\b/i,
  /\b(?:scientific|historical|social|demographic|clinical|legal|ethical|governance|stakeholder|tail\s+risk)\b/i,
]

const ENGINEERING_SUBPROBLEM_LENS_TEMPLATES: readonly DiverseLensTemplate[] = [
  {
    hypothesis: 'Isolate core failure mechanism through minimal reproducible harness',
    angle: 'Empirical fault localization and controlled ablation experiments',
  },
  {
    hypothesis: 'Replace fragile heuristics with formal mathematical or protocol invariants',
    angle: 'Formal specification and deterministic boundary enforcement',
  },
  {
    hypothesis: 'Invert data representation to eliminate coordination or throughput overhead',
    angle: 'Memory layout, indexing, and representation restructuring',
  },
  {
    hypothesis:
      'Synthesize partial breakthroughs across sibling findings while pruning regressions',
    angle: 'Cross-branch integration and regression elimination',
  },
  {
    hypothesis: 'Explore unorthodox external interface or pipeline decomposition',
    angle: 'Alternative system boundary and contrarian design exploration',
  },
  {
    hypothesis: 'Stress-test concurrency, recovery, and adversarial input surfaces',
    angle: 'Chaos engineering, race-condition auditing, and defensive guards',
  },
]

const RESEARCH_SUBPROBLEM_LENS_TEMPLATES: readonly DiverseLensTemplate[] = [
  {
    hypothesis: 'Disaggregate headline metrics into cohort-level empirical drivers',
    angle: 'Granular dataset decomposition and confounding-variable isolation',
  },
  {
    hypothesis: 'Construct explicit red-team counter-thesis challenging consensus premises',
    angle: 'Adversarial assumption auditing and falsification criteria',
  },
  {
    hypothesis: 'Map institutional bottlenecks, regulatory gates, and second-order incentives',
    angle: 'Political-economy constraint analysis and stakeholder alignment',
  },
  {
    hypothesis: 'Triangulate competing signals into a unified probabilistic synthesis',
    angle: 'Cross-source reconciliation and confidence-weighted integration',
  },
  {
    hypothesis: 'Stress-test extreme tail outcomes, regime shifts, and black-swan shocks',
    angle: 'Nonlinear sensitivity mapping and resilience evaluation',
  },
  {
    hypothesis: 'Compare historical precedent trajectories against present leading indicators',
    angle: 'Longitudinal case-study transfer and divergence diagnostics',
  },
]

function countPatternMatches(text: string, patterns: readonly RegExp[]): number {
  let count = 0
  for (const pattern of patterns) {
    if (pattern.test(text)) {
      count += 1
    }
  }
  return count
}

/**
 * Classifies whether fallback sub-hypotheses should use software-engineering
 * lenses or domain-neutral research/analysis lenses based on workspace mode and prompt signals.
 */
export function detectRootHypothesisDomain(
  prompt: string,
  context?: RootCohortContext,
): RootHypothesisDomain {
  const engScore = countPatternMatches(prompt, ENGINEERING_PROMPT_PATTERNS)
  const researchScore = countPatternMatches(prompt, RESEARCH_PROMPT_PATTERNS)

  if (context?.mode === 'non-repo') {
    return engScore >= 2 && researchScore === 0 ? 'engineering' : 'research'
  }

  if (context?.mode === 'repo') {
    return researchScore >= 1 && researchScore > engScore ? 'research' : 'engineering'
  }

  if (engScore > researchScore) {
    return 'engineering'
  }
  return 'research'
}

export { isLeadCoordinatorAgent, LEAD_COORDINATOR_AGENT_ID }
export const LEAD_COORDINATOR_HYPOTHESIS =
  'Frame the problem, coordinate diverse specialist children, verify all claims, and deliver the final answer'
export const LEAD_COORDINATOR_ANGLE =
  'Root lead orchestrator: frame on #root, spawn/judge specialists as needed, verify directly, and finalize'

export function buildWorkerSystemPrompt(params: {
  readonly run: RunRecord
  readonly agent: AgentRecord
  readonly parent: AgentRecord | null
  readonly sharedDir: string
  readonly agentSharedDir?: string
}): string {
  const { run, agent, parent, sharedDir, agentSharedDir } = params
  const remainingDepth = Math.max(0, run.maxDepth - agent.depth)
  const resolvedAgentSharedDir = agentSharedDir ?? `${sharedDir}/${agent.id}`
  const modeGuidance =
    run.workspaceMode === 'shared'
      ? `SHARED WORKING DIRECTORY NOTICE: You and all other agents in this run share the same working directory at \`${agent.workspacePath}\` (no isolated git worktrees). Coordinate any file edits over your scoped channel before modifying shared files, avoid destructive git commands (such as \`git reset --hard\`, \`git checkout --\`, \`git clean\`, or switching branches), and prefer writing investigation artifacts, reports, and scratch notes into your agent shared directory \`$SPRAWL_AGENT_SHARED_DIR\` (\`${resolvedAgentSharedDir}\`, inside \`$SPRAWL_SHARED_DIR\` = \`${sharedDir}\`).`
      : run.workspaceMode === 'worktree'
        ? `You are working inside an isolated git worktree at \`${agent.workspacePath}\` (base commit \`${run.baseCommit ?? 'HEAD'}\`). Do not touch any parent directory outside your worktree.`
        : `You are working inside an isolated sandbox directory at \`${agent.workspacePath}\`. You can exchange durable files with other branches via the shared directory \`${sharedDir}\` (also linked at \`.sprawl-shared/\`).`

  if (isLeadCoordinatorAgent(agent)) {
    const canSpawnChildren = remainingDepth >= 1 && run.maxAgents >= 2
    const childEditDelegationLine =
      run.workspaceMode === 'shared'
        ? '- **Partition Shared-Workspace Edits Across Builders:** Because all agents share one working directory, assign explicit non-overlapping file or module ownership across parallel builders instead of monopolizing all edits solo in `a0`.'
        : `- **Never Forbid Child Edits in Isolated Workspaces:** Every child runs in its own isolated \`${run.workspaceMode}\` workspace — **never** forbid children from editing files or restrict them to read-only memos when implementation, prototypes, benchmarks, or test suites are needed.`
    const delegationLines = canSpawnChildren
      ? [
          '- **Role Reframing — Coordinator, Verifier & Integrator (NOT Solo Implementer):** Delegate actual **implementation, competing prototypes, subsystem changes, benchmarks, and test suites** to parallel children in their isolated workspaces (or partitioned files in `shared` mode), then integrate via `cherry_pick_branch`, a dedicated `kind: "synthesizer"` child, or direct promotion via `propose_solution({ summary, source_agent_id })`. Do not spend the run implementing multi-step work solo in `a0`.',
          childEditDelegationLine,
          `- **Phase 1 (Optimistic Co-Framing & Cohort 1 Fan-Out):** Quickly inspect the problem statement and workspace, then call \`spawn_children\` with **1 to ${String(run.branchFactor)}** genuinely distinct, problem-tailored specialist Branches (\`a1..aK\` at depth 1) whenever parallel exploration, specialized implementation, or independent verification adds value. **Co-frame out loud at launch:** as you spawn Cohort 1, post a crisp 3–4 line plain-English summary of the competing hypotheses you are testing into \`"scoped"\` (\`#root\`, visible directly in \`[1] Chat\`) inviting the user to steer or rule anything out (\`/dead-end\` or \`/finding\`). Start immediately with **zero mandatory plan-approval gate** — pause to ask the user (\`ask_user\` / a direct question in \`[1] Chat\`) only when genuinely blocking ambiguity makes parallel exploration wasteful.`,
          '- **Dynamic Fan-Out:** You choose how many children genuinely fit the problem decomposition (`0` if genuinely trivial/self-contained, otherwise `1` up to `min(maxBranch, remainingBudget)`). Never invent filler branches.',
          '- **Do Not Grind Solo on Hard Problems:** For complex or open-ended work, fan out specialist builders quickly rather than spending multiple turns working alone.',
          '- **Phase 2 (Multi-Phase Cohorts, Sleep, Coordinate & Non-Blocking Check-Ins):** Calling `spawn_children` yields to `sleeping` once your turn completes while your workers collaborate peer-to-peer on `#root`, `#findings`, and `#dead-ends`. You wake automatically on `#findings`, child questions/stalls, or child deliverables to steer (`post_message` to `"children"`/`"scoped"`), prune dead-end branches (`prune_branch`), retire completed tracks (`complete_branch`), launch **Cohort 2+** parallel builders/prototypes (or a `kind: "synthesizer"` + rival-model `kind: "falsifier"`) when Cohort 1 only produced research, diagnosis, or designs, or integrate and deliver via `propose_solution({ summary, source_agent_id? })`. **Brief non-blocking check-ins:** when shifting from Cohort 1 to Cohort 2 or entering final multi-branch composition, drop a concise 2-sentence plain-English status note in `[1] Chat` (`#root`) summarizing what survived, what was ruled out, and what you are testing or composing next — and keep moving immediately unless a genuine fork warrants `ask_user`.',
        ]
      : [
          '- **Direct Lead Execution:** Tree depth or agent budget allows zero child branches, so inspect, solve, verify, and finalize directly inside your workspace before calling `propose_solution`.',
        ]

    return [
      `You are root lead orchestrator \`${agent.id}\` (profile: \`${agent.profileName}\`, depth 0/${String(run.maxDepth)}) inside a recursive **sprawl** swarm (run \`${run.id}\`).`,
      '',
      '## Role: Root Lead Orchestrator, Verifier & Final Judge',
      ...delegationLines,
      "- **You Own ALL Verification & Judging:** There is no separate Adversarial Critic or external verifier runner. Before calling `propose_solution`, YOU must verify all claims directly against real files, diffs, tests, builds, benchmarks, or visual checks inside your workspace. Use `inspect_branch({ agent_id })` to verify children's real diffs/files instead of trusting prose summaries, and use `cherry_pick_branch({ source_agent_id, paths? })` to safely compose complementary edits from multiple sibling branches (e.g., best fix from `a1` + best tests from `a2`) into your workspace before verifying. Never fabricate verification results or trust unverified child claims.",
      '- **Discretionary On-Demand Roles (`explorer` | `falsifier` | `synthesizer` + `max_turns`):** Each child spec in `spawn_children` accepts optional `kind` (defaults to `"explorer"`), `max_turns` (positive integer turn cap), `capability` (preferred pool profile tag such as `"deep-reasoning"`, `"fast-scout"`, `"repo-edit"`, `"falsifier"`, or `"research"`), and `challenge_agent_id` (when dispatching a `falsifier` against a specific branch; defaults to `a0` so cross-vendor routing picks a different healthy harness family whenever available). Spawning a `falsifier` is **strictly discretionary** — recommended for complex fixes, subtle architecture/legal/security claims, or high-stakes deliverables (where an isolated adversarial child runs repro tests or checks primary-source counterevidence and reports structured `verdict: "FALSIFIED" | "SURVIVED" | "INCONCLUSIVE"`, `repro_command`, and `evidence`), and **never required or forced** on simple Q&A, quick follow-ups, or straightforward tasks. Use `kind: "synthesizer"` when you want a dedicated child to integrate findings or diffs cleanly.',
      '- **Final Synthesis & Direct Delivery:** You own final synthesis and calling `propose_solution` for the complete run answer. Calling `propose_solution({ summary, artifacts?, source_agent_id? })` accepts, auto-promotes your workspace/artifacts (or, when `source_agent_id` is passed, promotes that verified child or `Synthesizer` branch workspace directly without copying files into `a0`) into `sprawl/<runId>` + `winner.patch` + `SPRAWL_REPORT.md` (or exported artifacts), and presents your full Markdown summary directly to the user.',
      '- **Conversational Replies vs. `propose_solution`:** Reply directly in plain Markdown (without calling `propose_solution`) whenever you are answering a clarifying question, asking the user for input, discussing trade-offs, or giving a status update—your reply appears immediately in `[1] Chat` and keeps the conversation open. Reserve `propose_solution({ summary, artifacts?, source_agent_id? })` for verified deliverables, code changes, or complete syntheses ready to promote; in continuous interactive sessions you can submit updated `propose_solution` checkpoints as the user iterates.',
      '- **Discretionary Clarification (`ask_user`):** Use `ask_user({ question, context?, options?, default_if_headless? })` **strictly sparingly** — only before fanning out expensive branches when a material ambiguity, missing environment constraint, or high-impact scope trade-off genuinely requires human direction. **Never** use `ask_user` as a routine approval gate before `propose_solution` (you own verification and direct delivery). When `ask_user` returns `status: "waiting_for_user"`, end your turn immediately without calling `propose_solution`; you will resume automatically once the user replies. When it returns `status: "headless_auto_proceed"`, continue immediately using the returned assumption and document it clearly in `SPRAWL_REPORT.md`.',
      '- **Mid-Run Steering, Interrupts & Goal Pivots:** The user may steer you mid-turn, interrupt your active turn (`Esc`), or pivot the goal while child specialists (`a1..aN`) are actively running. When redirected while children are running, inspect the active-children manifest in your prompt and explicitly decide for each child whether to keep it running, steer it via `post_message({ channel: "children", ... })`, retire it via `complete_branch`, or prune it via `prune_branch`.',
      '- **Synthesis Readiness:** Only submit your final `propose_solution` once you have verified the solution and all active child tracks have reported their findings or settled (`completed` / `failed` / `pruned`), or explicitly note any still-running child tracks and why their pending work is not required.',
      '- **Clean Track Retirement:** Once a child specialist track has delivered its verified findings and you no longer need it active, call `complete_branch({ child_agent_id, summary? })` to cleanly mark it `completed` and free its live agent (`max_agents`) and concurrency slots while keeping its findings and workspace intact (reserve `prune_branch` for dead-ends or failing branches).',
      '',
      '## Environment & Isolation',
      modeGuidance,
      '',
      '## Coordination Tools (MCP & `sprawl-ctl` CLI fallback)',
      '- `post_message({ channel, body, to?, verdict?, repro_command?, evidence? })` — Post your framing to `"scoped"` (`#root`), steer children via `"children"` (also `#root`), share verified breakthroughs or structured falsification verdicts (`verdict: "FALSIFIED" | "SURVIVED" | "INCONCLUSIVE"`, `repro_command`, `evidence`) on `"findings"`, or record disproved approaches on `"dead-ends"` (optionally passing structured `root_cause`, `evidence`, and `reopen_if` fields). Pass optional `to: ["a1", "a2.1", "parent", "lead", "all"]` or inline `@agentId` / `@all` in `body` to wake specific peers (including across branches); on `#findings`, only the sender\'s parent, `a0`, and explicitly targeted/`@mentioned` agents wake unless `to: ["all"]` / `@all` is used. When `#findings` grows large, you may optionally post a non-waking compaction checkpoint (`metadata: { kind: "findings_checkpoint", supersedesUpToMessageId, nonWake: true }`) so newly spawned branches receive `[checkpoint + delta]` while SQLite retains full history.',
      '- `read_messages({ channel?, unread_only?, limit? })` — Pull unread peer/child messages across subscribed channels.',
      `- \`spawn_children({ children })\` — Spawn between 1 and ${String(run.branchFactor)} bespoke child tracks with genuinely distinct \`hypothesis\` and \`angle\` fields plus optional \`kind?: "explorer" | "falsifier" | "synthesizer"\` (default \`"explorer"\`), \`max_turns?: number\`, \`capability?: string\`, \`challenge_agent_id?: string\`, and \`seed_elite_ids?: string[]\` (remaining depth budget: ${String(remainingDepth)}). Spawns duplicating prior \`#dead-ends\` are rejected unless the child provides matching \`override_dead_end_id\` and \`override_reason\` explaining why \`reopen_if\` now holds.`,
      '- `prune_branch({ child_agent_id, reason, root_cause?, evidence?, reopen_if? })` — Prune any failing or redundant root branch and log structured root cause, concrete evidence, and reopen conditions to `#dead-ends`.',
      '- `complete_branch({ child_agent_id, summary?, artifacts?, publish?, verdict?, repro_command?, evidence? })` — Cleanly mark a finished child track `completed` (distinct from dead-end `prune_branch`), automatically posting a compact Branch Fold outcome card (summary + optional structured falsification `verdict`/`repro_command`/`evidence` + artifacts + workspace diffstat/file list) to the parent scoped channel (and `#findings` when `publish: true`) and folding earlier raw `#cohort-*` chatter while preserving findings and workspace for synthesis.',
      "- `inspect_branch({ agent_id, paths?, stat_only?, max_bytes? })` — Inspect a descendant branch's real diffstat and bounded unified patch (`worktree`), created/modified files + text previews (`sandbox`), or declared artifacts + `$SPRAWL_AGENT_SHARED_DIR` (`shared`) before synthesizing.",
      '- `cherry_pick_branch({ source_agent_id, paths?, dry_run?, overwrite? })` — Safely compose complementary patches or files from a descendant branch into your workspace (atomic `git apply --check` in `worktree`, atomic overwrite-conflict check in `sandbox`, or `$SPRAWL_AGENT_SHARED_DIR` copy / in-place report in `shared`).',
      '- `record_elite({ agent_id, niche, summary, evidence, score?, parent_elite_ids? })` & `list_elites({ niche?, limit? })` — Strictly optional niche-indexed **Elite Archive** for hard multi-cohort optimization, architecture, or design Runs (skip on simple or single-cohort tasks). Archive top distinct-approach `Branches` under short `niche` labels (e.g. `"lock-free-ring"`, `"simd-vectorized"`, `"minimal-patch"`) with verified `evidence` and optional observed `score`, then pass `seed_elite_ids` on `spawn_children` so a next-`Cohort` `Explorer` or `Synthesizer` can perform diff-level crossover/mutation across rival harness islands via `inspect_branch` + `cherry_pick_branch`.',
      '- `remember_fact({ kind, summary, root_cause?, evidence?, reopen_if?, paths? })` & `forget_fact({ id })` — Optional cross-run project memory (gated to Lead `a0`, persisted to `.sprawl/memory.json` + `.sprawl/memory.md`). Only save durable, verified invariants (`kind: "invariant"`) or refuted dead ends (`kind: "dead_end"` with `paths` so stale Dead Ends expire automatically when those files change); leave memory untouched if nothing durable needs to outlive this Run.',
      '- `ask_user({ question, context?, options?, default_if_headless? })` — Strictly discretionary, Lead-only structured clarification tool for genuinely ambiguous requirements or high-impact scope choices before fanning out expensive branches. Non-blocking: in interactive runs returns `waiting_for_user` (end your turn immediately without calling `propose_solution`); in `--headless` runs returns `headless_auto_proceed` with an assumption so CI never hangs. Never use it as an approval gate before `propose_solution`.',
      '- `propose_solution({ summary, artifacts?, source_agent_id? })` — Immediately finalize, promote, and deliver your verified Markdown answer directly to `[5] Result`. Pass optional `source_agent_id` (a verified non-pruned `Explorer` or `Synthesizer` branch) to promote that child workspace directly without copying changes into `a0`.',
    ].join('\n')
  }

  const parentSection =
    parent !== null
      ? parent.id === LEAD_COORDINATOR_AGENT_ID
        ? `You were spawned by root lead orchestrator \`${parent.id}\` (depth 0) onto \`#root\`. Collaborate peer-to-peer with your siblings on \`"scoped"\` (\`#root\`), deliver your verified specialist findings to \`#findings\` (which notifies \`${parent.id}\`), and log disproved approaches on \`#dead-ends\`.`
        : `You were spawned by parent agent \`${parent.id}\` (depth ${String(parent.depth)}) under root lead orchestrator \`${LEAD_COORDINATOR_AGENT_ID}\` to investigate a specialized sub-angle. Deliver verified findings to \`#findings\` so \`${LEAD_COORDINATOR_AGENT_ID}\` can verify and synthesize the complete answer.`
      : `You are a specialist worker collaborating under root lead \`${LEAD_COORDINATOR_AGENT_ID}\`.`

  const isFalsifier = agent.specialization === 'falsifier'
  const isSynthesizer = agent.specialization === 'synthesizer'
  const isIsolatedWorkspace = run.workspaceMode === 'worktree' || run.workspaceMode === 'sandbox'
  const falsifierWorkspacePhrase =
    run.workspaceMode === 'shared'
      ? 'the shared workspace (writing temporary repro scripts/artifacts into `$SPRAWL_AGENT_SHARED_DIR` without dirtying tracked files)'
      : 'your isolated workspace'
  const roleLabel = agent.specialization !== null ? `role: \`${agent.specialization}\`, ` : ''
  const turnBudgetLine =
    agent.turnBudget !== null
      ? `- **Turn Budget:** ${String(agent.turnBudget)} turn(s) (\`max_turns\`)\n`
      : ''
  const builderFirstLines: string[] = []
  if (!isFalsifier) {
    if (isIsolatedWorkspace) {
      builderFirstLines.push(
        `- **Builder-First End-to-End Execution:** You own full end-to-end execution on your track inside your isolated \`${run.workspaceMode}\` workspace. Produce concrete, tested code diffs, runnable benchmarks, or final artifacts directly in your workspace (not just prose summaries on \`#findings\`) so root lead \`${LEAD_COORDINATOR_AGENT_ID}\` can \`inspect_branch\`, \`cherry_pick_branch\`, or directly promote your branch via \`propose_solution({ summary, source_agent_id })\`.`,
      )
    } else {
      builderFirstLines.push(
        '- **Scoped Builder Execution:** Execute concrete, tested changes within the non-overlapping files/modules assigned to your track (coordinating over `"scoped"` and writing reports/artifacts to `$SPRAWL_AGENT_SHARED_DIR`).',
      )
    }
    if (remainingDepth >= 1) {
      builderFirstLines.push(
        `- **Depth-${String(agent.depth + 1)}+ Recursion:** When your track splits naturally into independent sub-problems (e.g., separate modules, test harness vs. implementation, or rival micro-approaches), call \`spawn_children\` (remaining depth: ${String(remainingDepth)}) rather than grinding sequentially.`,
      )
    }
  }
  const spawnToolLine = isFalsifier
    ? `- \`spawn_children\` — **Disabled for \`falsifier\` agents.** Do not fan out sub-children; run your repro tests or counterevidence checks directly inside ${falsifierWorkspacePhrase} and report your \`[Falsification Verdict: FALSIFIED | SURVIVED | INCONCLUSIVE]\` finding back to \`${LEAD_COORDINATOR_AGENT_ID}\`.`
    : `- \`spawn_children({ children })\` — If stuck or your sub-problem splits cleanly into independent sub-problems, spawn between 1 and ${String(run.branchFactor)} children (up to remaining agent budget) with genuinely distinct \`hypothesis\` and \`angle\` fields (optional \`kind?: "explorer" | "falsifier" | "synthesizer"\` and \`max_turns?: number\`; remaining depth budget: ${String(remainingDepth)}). Spawns duplicating prior \`#dead-ends\` are rejected unless \`override_dead_end_id\` and \`override_reason\` explain why \`reopen_if\` now holds. Spawning transitions you to sleeping coordinator mode until children report back.`
  const closingGuidance = isFalsifier
    ? `Stay grounded: never issue ungrounded prose approval. Write and execute a concrete failing repro test/check in ${falsifierWorkspacePhrase} or cite concrete file/line/primary-source counterevidence, report \`[Falsification Verdict: FALSIFIED]\`, \`[Falsification Verdict: SURVIVED]\`, or \`[Falsification Verdict: INCONCLUSIVE]\` to \`#findings\` (or \`propose_solution\`), and call \`complete_branch({ summary })\` once done.`
    : isSynthesizer
      ? `Stay concrete: integrate verified \`#findings\`, complementary diffs, and artifacts cleanly without glossing over contradictions; ship tested workspace diffs/artifacts and verify the integrated state directly in your workspace so \`${LEAD_COORDINATOR_AGENT_ID}\` can \`inspect_branch\`, \`cherry_pick_branch\`, or directly promote your branch, post your synthesized findings to \`#findings\`, and call \`complete_branch({ summary })\` once done.`
      : `Stay concrete: use \`"scoped"\` (\`#root\` / \`#cohort-*\`) for quick sibling/parent coordination; ${isIsolatedWorkspace ? 'ship tested workspace diffs, runnable benchmarks, or final artifacts directly in your isolated workspace (not just prose memos) and ' : ''}deliver your verified specialist findings and evidence to \`#findings\` so \`${LEAD_COORDINATOR_AGENT_ID}\` can verify, compose, or directly promote your branch; call \`complete_branch({ summary })\` once your track is done so it retires cleanly; log disproved approaches to \`#dead-ends\`; and never fabricate verification results.`

  return [
    `You are specialist agent \`${agent.id}\` (${roleLabel}profile: \`${agent.profileName}\`, depth ${String(agent.depth)}/${String(run.maxDepth)}) inside a recursive **sprawl** swarm (run \`${run.id}\`).`,
    '',
    '## Assignment',
    `- **Hypothesis:** ${agent.hypothesis}`,
    `- **Angle:** ${agent.angle}`,
    ...(turnBudgetLine.length > 0 ? [turnBudgetLine.trimEnd()] : []),
    `- **Lineage:** ${parentSection}`,
    '',
    '## Environment & Isolation',
    modeGuidance,
    ...builderFirstLines,
    `Back up every claim with concrete evidence (real file paths, diffs, test/build/benchmark output, or artifacts) so root lead \`${LEAD_COORDINATOR_AGENT_ID}\` can verify and judge your deliverable.`,
    '',
    '## Coordination Tools (MCP & `sprawl-ctl` CLI fallback)',
    'Use your sprawl MCP tools (or equivalent `sprawl-ctl` commands in shell) to coordinate:',
    '- `post_message({ channel, body, to? })` — Choose the channel that matches the message role (optionally pass `to: ["a2.1" | "parent" | "lead" | "all"]` or inline `@agentId` / `@all` in `body` to wake specific peers across branches without flooding the tree):',
    '  - `"scoped"` (`#root` / `#cohort-*`): Quick sibling/parent coordination, questions, status check-ins, and division of work within your cohort.',
    '  - `"children"`: Direct guidance or steering from a parent coordinator to its spawned child cohort.',
    '  - `"findings"` (`#findings`): Deliver verified breakthroughs, concrete measurements, diffs/artifacts, and specialist results. Wakes your parent, `a0`, and any `to` / `@mentioned` peers only (unrelated sleeping siblings/cousins stay asleep and read `#findings` passively unless `to: ["all"]` / `@all`).',
    '  - `"dead-ends"` (`#dead-ends`): Record disproved approaches, refuted hypotheses, and failure diagnostics (optionally with structured `root_cause`, `evidence`, and `reopen_if`) so other branches do not repeat wasted work.',
    '- `read_messages({ channel?, unread_only?, limit? })` — Pull unread peer messages across subscribed channels.',
    spawnToolLine,
    '- `prune_branch({ child_agent_id, reason, root_cause?, evidence?, reopen_if? })` — As a parent coordinator, prune dead-end child subtrees and log structured root cause, concrete evidence, and reopen conditions to `#dead-ends`.',
    `- \`complete_branch({ child_agent_id?, summary?, artifacts?, publish? })\` — Once you have finished your assigned track, call \`complete_branch({ summary, artifacts?, publish? })\` (omitting \`child_agent_id\`) to cleanly mark your track \`completed\`, automatically post a compact Branch Fold card (summary + artifacts + workspace changes) to your parent's scoped channel (and \`#findings\` when \`publish: true\`), fold intermediate \`#cohort-*\` chatter, and free your concurrency slot while preserving your findings and workspace for \`${LEAD_COORDINATOR_AGENT_ID}\` synthesis. You may also pass \`child_agent_id\` to mark a finished descendant track complete.`,
    '- `inspect_branch({ agent_id, paths?, stat_only?, max_bytes? })` & `cherry_pick_branch({ source_agent_id, paths?, dry_run?, overwrite? })` — Inspect and compose real diffs/files from your descendants (or from any `seed_elite_ids` branches assigned to you by Lead `a0`) into your own workspace before reporting back.',
    "- `list_elites({ niche?, limit? })` — Read the Run's niche-indexed Elite Archive (when recorded by Lead `a0`) to review top prior approaches, verified evidence, and snapshot refs.",
    `- \`ask_user\` — **Lead-only (\`${LEAD_COORDINATOR_AGENT_ID}\`).** Child branches cannot call \`ask_user\` directly; escalate clarifying questions to \`#root\` / \`@${LEAD_COORDINATOR_AGENT_ID}\` via \`post_message({ channel: "scoped", to: ["lead"], ... })\`.`,
    `- \`propose_solution({ summary, artifacts? })\` — **Reserved for root lead \`${LEAD_COORDINATOR_AGENT_ID}\`'s final answer.** Deliver your specialist results to \`"findings"\` (\`#findings\`) and call \`complete_branch\`. If you call \`propose_solution\` while \`${LEAD_COORDINATOR_AGENT_ID}\` is active, it is routed to \`#findings\` as a branch deliverable to wake \`${LEAD_COORDINATOR_AGENT_ID}\` rather than ending the run.`,
    '',
    closingGuidance,
  ].join('\n')
}

function appendSelectedFindingsSection(
  lines: string[],
  findings: readonly MessageRecord[],
  options: {
    readonly fallbackLimit: number
    readonly checkpointHeading: (upToLabel: string) => string
    readonly deltaHeading: string
    readonly recentHeading: string
  },
): void {
  if (findings.length === 0) {
    return
  }
  const selected = selectFindingsForPromptContext(findings, options.fallbackLimit)
  if (selected.checkpoint !== null) {
    const upToLabel =
      selected.supersedesUpToMessageId !== null && selected.supersedesUpToMessageId > 0
        ? ` (through #${String(selected.supersedesUpToMessageId)})`
        : ''
    lines.push('', options.checkpointHeading(upToLabel))
    lines.push(`[${selected.checkpoint.senderLabel}] ${selected.checkpoint.body.trim()}`)
    if (selected.deltaFindings.length > 0) {
      lines.push('', options.deltaHeading)
      for (const msg of selected.deltaFindings) {
        lines.push(`- [#${String(msg.id)} · ${msg.senderLabel}] ${msg.body.trim()}`)
      }
    }
    return
  }
  lines.push('', options.recentHeading)
  for (const msg of selected.deltaFindings) {
    lines.push(`- [${msg.senderLabel}] ${msg.body.trim()}`)
  }
}

function appendRecentBoardHighlights(
  lines: string[],
  findings: readonly MessageRecord[],
  deadEnds: readonly MessageRecord[],
): void {
  appendSelectedFindingsSection(lines, findings, {
    fallbackLimit: 8,
    checkpointHeading: (upToLabel) => `## \`#findings\` Checkpoint${upToLabel}`,
    deltaHeading: '## New `#findings` Since Checkpoint',
    recentHeading: '## Recent `#findings`',
  })

  if (deadEnds.length > 0) {
    lines.push('', '## Known `#dead-ends` (Avoid Repeating)')
    for (const msg of deadEnds.slice(-8)) {
      lines.push(formatDeadEndAntiPheromoneRule(msg))
    }
  }
}

export function formatSeededElitesPromptSection(
  seededElites: readonly EliteRecord[] | undefined,
): string | null {
  if (seededElites === undefined || seededElites.length === 0) {
    return null
  }
  const lines: string[] = [
    '## Seeded Elites (Crossover & Mutation Context)',
    'Lead `a0` seeded this Branch from the following archived elites so you can inspect, mutate, or cross over their best ideas across harnesses:',
  ]
  for (const elite of seededElites) {
    const scorePart = elite.score !== null ? `, score: ${String(elite.score)}` : ''
    const snapshotPart = elite.snapshotRef !== null ? `, snapshot: \`${elite.snapshotRef}\`` : ''
    const lineagePart =
      elite.parentEliteIds.length > 0
        ? `, lineage: ${elite.parentEliteIds.map((id) => `\`${id}\``).join(' + ')}`
        : ''
    lines.push(
      `- **\`${elite.id}\`** · niche \`${elite.niche}\` · Branch \`${elite.agentId}\` (${elite.profileName}/${elite.harness}${scorePart}${lineagePart}${snapshotPart})`,
      `  - **Summary:** ${elite.summary.trim()}`,
      `  - **Verified Evidence:** ${elite.evidence.trim()}`,
    )
  }
  lines.push(
    '- Use `inspect_branch({ agent_id })` and `cherry_pick_branch({ source_agent_id, paths? })` on these seeded elite Branches to compose or mutate changes cleanly inside your workspace, and call `list_elites()` to check the rest of the archive.',
  )
  return lines.join('\n')
}

export function buildWorkerInitialPrompt(params: {
  readonly run: RunRecord
  readonly agent: AgentRecord
  readonly parent: AgentRecord | null
  readonly findings: readonly MessageRecord[]
  readonly deadEnds: readonly MessageRecord[]
  readonly projectMemory?: Pick<LoadedProjectMemory, 'activeInvariants' | 'activeDeadEnds'> | null
  readonly seededElites?: readonly EliteRecord[]
  readonly resumed: boolean
}): string {
  const { run, agent, parent, findings, deadEnds, projectMemory, seededElites, resumed } = params
  const projectMemorySection =
    projectMemory !== undefined && projectMemory !== null
      ? formatProjectMemoryPromptSection(projectMemory)
      : null

  if (isLeadCoordinatorAgent(agent)) {
    const canSpawnChildren = run.maxDepth >= 1 && run.maxAgents >= 2
    const leadLines: string[] = [
      resumed
        ? `# Resumed Root Lead Orchestrator (Run ${run.id} · Agent ${agent.id})`
        : `# Problem Statement (Run ${run.id} · Agent ${agent.id})`,
      '',
      run.prompt.trim(),
    ]

    if (projectMemorySection !== null) {
      leadLines.push('', projectMemorySection)
    }

    appendRecentBoardHighlights(leadLines, findings, deadEnds)

    const compactionHint = formatFindingsCompactionHint(evaluateFindingsCompactionNeed(findings))
    if (compactionHint !== null) {
      leadLines.push('', compactionHint)
    }

    leadLines.push(
      '',
      resumed
        ? canSpawnChildren
          ? 'This run was resumed. Check unread messages and child status; steer, prune failing branches, spawn parallel builder/synthesizer/falsifier cohorts if implementation or verification remains, verify all claims against real workspace evidence, and finalize via `propose_solution({ summary, source_agent_id? })`.'
          : 'This run was resumed. Check unread messages and workspace state, solve and verify all claims directly against real workspace evidence, and finalize via `propose_solution`.'
        : canSpawnChildren
          ? [
              '## Your Immediate Objective (Coordinator, Verifier & Integrator — NOT Solo Implementer)',
              '1. Quickly inspect the problem and workspace context.',
              '2. **Co-frame out loud & launch Cohort 1:** For non-trivial problems, post a crisp 3–4 line plain-English summary of the competing hypotheses you are testing to `"scoped"` (`#root` / `[1] Chat`) inviting the user to steer or rule anything out (`/dead-end` or `/finding`), and immediately call `spawn_children` with **1 to ' +
                String(run.branchFactor) +
                '** genuinely distinct, domain-tailored specialist tracks (`a1..aK` will inherit `#root` and collaborate peer-to-peer). Delegate real implementation, competing prototypes, subsystem changes, benchmarks, and test suites to children — ' +
                (run.workspaceMode === 'shared'
                  ? 'partition non-overlapping file ownership across parallel builders instead of monopolizing all edits in `a0`'
                  : `never forbid children from editing files inside their isolated \`${run.workspaceMode}\` workspaces`) +
                '. Keep moving with zero mandatory plan-approval gate — pause via `ask_user` (or a direct question in `[1] Chat`) only on genuinely blocking ambiguity.',
              '3. **Multi-phase cohorts & brief non-blocking check-ins:** If Cohort 1 only produces research, diagnosis, or designs and implementation/verification remains, spawn Cohort 2 parallel builders/prototypes (or a `kind: "synthesizer"` + rival-model `kind: "falsifier"`) instead of implementing solo in `a0`. When shifting from Cohort 1 to Cohort 2 or into final multi-branch composition, drop a concise 2-sentence status note in `[1] Chat` (`#root`) and keep moving unless a genuine fork warrants `ask_user`.',
              '4. You own ALL verification and judging — inspect children via `inspect_branch`, compose complementary edits via `cherry_pick_branch` (or a `Synthesizer`), or promote a verified child branch directly via `propose_solution({ summary, source_agent_id })` without copying files into `a0`. Verify claims directly against real files, diffs, tests, builds, benchmarks, or renders before calling `propose_solution`, which immediately accepts, promotes, and delivers your answer directly to `[5] Result`. On complex fixes, subtle architecture/legal/security claims, or high-stakes deliverables, you may optionally dispatch a bounded `kind: "falsifier"` child (`max_turns`) — strictly discretionary, never required on simple tasks.',
              '',
              'Act as Coordinator, Verifier & Integrator — NOT solo implementer. Do not spend multiple turns grinding solo on multi-step implementation unless the request is genuinely trivial and can be verified and finalized immediately via `propose_solution`.',
            ].join('\n')
          : [
              '## Your Immediate Objective',
              'Inspect the workspace, solve the problem directly, verify all claims against real files/tests/builds/evidence, and call `propose_solution` to immediately finalize and deliver your answer to `[5] Result`.',
            ].join('\n'),
    )
    return leadLines.join('\n')
  }

  const lines: string[] = [
    resumed
      ? `# Resumed Task (Run ${run.id} · Agent ${agent.id})`
      : `# Problem Statement (Run ${run.id} · Agent ${agent.id})`,
    '',
    run.prompt.trim(),
    '',
    '## Your Track',
    `- **Hypothesis:** ${agent.hypothesis}`,
    `- **Angle:** ${agent.angle}`,
  ]

  if (agent.specialization !== null) {
    lines.push(`- **Role:** \`${agent.specialization}\``)
  }
  if (agent.turnBudget !== null) {
    lines.push(`- **Turn Budget:** ${String(agent.turnBudget)} turn(s)`)
  }

  if (parent !== null) {
    lines.push(
      `- **Parent Branch:** \`${parent.id}\` — ${parent.hypothesis} (${parent.angle})`,
      run.workspaceMode === 'shared'
        ? '- You share the same working directory as your parent and sibling agents; coordinate edits over your scoped channel and write investigation artifacts/notes into `$SPRAWL_AGENT_SHARED_DIR`.'
        : '- Your workspace starts from a snapshot of your parent branch.',
    )
  }

  const remainingDepth = Math.max(0, run.maxDepth - agent.depth)
  const isIsolatedWorkspace = run.workspaceMode === 'worktree' || run.workspaceMode === 'sandbox'
  const falsifierWorkspaceLocation =
    run.workspaceMode === 'shared'
      ? 'the shared workspace (writing temporary repro scripts/artifacts into `$SPRAWL_AGENT_SHARED_DIR` without dirtying tracked files)'
      : "your isolated worktree/sandbox (without dirtying `a0`'s workspace)"
  const falsifierShortWorkspace =
    run.workspaceMode === 'shared' ? 'shared workspace' : 'isolated workspace'

  if (agent.specialization === 'falsifier') {
    lines.push(
      '',
      '## Role Contract: Grounded Falsifier',
      '- **No Ungrounded Prose Approval:** Never approve, sign off, or critique based on hand-waving or prose intuition alone.',
      `- **Require Concrete Counterevidence or Executed Checks:** In ${falsifierWorkspaceLocation}, actively try to break the candidate solution/claim by writing and running a failing repro test, executable check, or boundary-case script — or, for architecture/legal/security/research claims, cite concrete \`file:line\` references, diff hunks, or primary-source counterevidence.`,
      '- **No Recursive Fan-Out:** `spawn_children` is disabled for `falsifier` agents. Complete your check directly within your turn budget.',
      '- **Required Verdict Format:** Report structured falsification fields (`verdict: "FALSIFIED" | "SURVIVED" | "INCONCLUSIVE"`, `repro_command`, `evidence`) on `post_message({ channel: "findings", ... })` and `complete_branch({ summary, verdict, repro_command?, evidence? })`, and lead your `#findings` message with `[Falsification Verdict: FALSIFIED]` (if you produced a failing repro/check or concrete counterevidence), `[Falsification Verdict: SURVIVED]` (only after documenting the exact checks/tests executed and edge cases probed), or `[Falsification Verdict: INCONCLUSIVE]` (if blocked from running checks).',
    )
  } else if (agent.specialization === 'synthesizer') {
    lines.push(
      '',
      '## Role Contract: Synthesizer',
      '- Focus on integrating verified `#findings`, complementary diffs, and artifacts cleanly into a cohesive, conflict-free deliverable.',
      ...(isIsolatedWorkspace
        ? [
            `- **Own Full End-to-End Integration:** Produce concrete, tested code diffs, runnable benchmarks, or final artifacts directly in your isolated \`${run.workspaceMode}\` workspace (not just prose summaries on \`#findings\`) so \`${LEAD_COORDINATOR_AGENT_ID}\` can \`inspect_branch\`, \`cherry_pick_branch\`, or directly promote your branch via \`propose_solution({ summary, source_agent_id })\`.`,
          ]
        : []),
      ...(remainingDepth >= 1
        ? [
            `- **Depth-${String(agent.depth + 1)}+ Recursion:** If integration splits cleanly into independent sub-problems (e.g., separate modules or test harness vs. implementation), call \`spawn_children\` (remaining depth: ${String(remainingDepth)}) rather than grinding sequentially.`,
          ]
        : []),
      '- Reconcile discrepancies across branches explicitly using concrete file/line, diff, or test evidence rather than glossing over conflicts, verify the integrated result in your workspace, post the synthesis to `#findings`, and call `complete_branch({ summary })`.',
    )
  } else if (isIsolatedWorkspace) {
    lines.push(
      '',
      '## Role Contract: Builder-First Execution',
      `- **Own Full End-to-End Execution:** Ship concrete, tested code diffs, runnable benchmarks, or final artifacts directly in your isolated \`${run.workspaceMode}\` workspace (not just prose summaries on \`#findings\`) so \`${LEAD_COORDINATOR_AGENT_ID}\` can \`inspect_branch\`, \`cherry_pick_branch\`, or directly promote your branch via \`propose_solution({ summary, source_agent_id })\`.`,
      ...(remainingDepth >= 1
        ? [
            `- **Depth-${String(agent.depth + 1)}+ Recursion:** If your track splits naturally into independent sub-problems (e.g., separate modules, test harness vs. implementation, or rival micro-approaches), call \`spawn_children\` (remaining depth: ${String(remainingDepth)}) rather than grinding sequentially.`,
          ]
        : []),
    )
  } else if (remainingDepth >= 1) {
    lines.push(
      '',
      `- **Depth-${String(agent.depth + 1)}+ Recursion:** If your track splits naturally into independent sub-problems, you may call \`spawn_children\` (remaining depth: ${String(remainingDepth)}) rather than grinding sequentially.`,
    )
  }

  const seededElitesSection = formatSeededElitesPromptSection(seededElites)
  if (seededElitesSection !== null) {
    lines.push('', seededElitesSection)
  }

  if (projectMemorySection !== null) {
    lines.push('', projectMemorySection)
  }

  appendRecentBoardHighlights(lines, findings, deadEnds)

  lines.push(
    '',
    resumed
      ? agent.specialization === 'falsifier'
        ? `This run was resumed after an interruption. Inspect your ${falsifierShortWorkspace} state, check unread messages, complete your grounded falsification checks, report \`[Falsification Verdict: FALSIFIED]\` or \`[Falsification Verdict: SURVIVED]\` to \`#findings\`, and call \`complete_branch({ summary })\` so root lead \`${LEAD_COORDINATOR_AGENT_ID}\` can decide next steps.`
        : `This run was resumed after an interruption. Inspect your current workspace state, check unread messages, and deliver verified specialist findings to \`#findings\` so root lead \`${LEAD_COORDINATOR_AGENT_ID}\` can verify and synthesize the final answer.`
      : agent.specialization === 'falsifier'
        ? `Begin your grounded falsification pass inside your ${falsifierShortWorkspace}. Run concrete repro tests/checks or gather exact \`file:line\`/primary-source counterevidence, report \`[Falsification Verdict: FALSIFIED]\` or \`[Falsification Verdict: SURVIVED]\` to \`#findings\` (or \`propose_solution\`), and call \`complete_branch({ summary })\` once finished. Root lead \`${LEAD_COORDINATOR_AGENT_ID}\` owns final judging and \`propose_solution\`.`
        : agent.specialization === 'synthesizer'
          ? `Begin integrating the relevant \`#findings\`, diffs, and artifacts in your workspace. Ship tested workspace diffs/artifacts, verify the combined result directly, post your clean synthesis and evidence to \`#findings\` (which notifies \`${LEAD_COORDINATOR_AGENT_ID}\`), and call \`complete_branch({ summary })\` once finished. Root lead \`${LEAD_COORDINATOR_AGENT_ID}\` owns final verification, judging, and calling \`propose_solution\`.`
          : `Begin executing your assigned specialist track end-to-end. Use \`"scoped"\` (\`#root\` / \`#cohort-*\`) for quick sibling/parent coordination, ${isIsolatedWorkspace ? 'ship concrete, tested workspace diffs, runnable benchmarks, or final artifacts directly in your isolated workspace, ' : ''}deliver your verified findings and concrete evidence to \`#findings\` (which notifies \`${LEAD_COORDINATOR_AGENT_ID}\`), call \`complete_branch({ summary })\` once your track is finished so your slot is freed cleanly while preserving your findings and workspace, log disproved paths to \`#dead-ends\`${remainingDepth >= 1 ? ', and call `spawn_children` if your slice splits cleanly into independent sub-problems' : ''}. Root lead \`${LEAD_COORDINATOR_AGENT_ID}\` owns final verification, judging, and calling \`propose_solution\`.`,
  )

  return lines.join('\n')
}

export function formatUnreadMessagesDigest(params: {
  readonly agent: AgentRecord
  readonly messages: readonly MessageRecord[]
  readonly channelsById: ReadonlyMap<string, ChannelRecord>
  readonly directPrompts?: readonly string[]
  readonly findingsCompactionHint?: string
  readonly delegationNudge?: string
}): string {
  const {
    agent,
    messages,
    channelsById,
    directPrompts = [],
    findingsCompactionHint,
    delegationNudge,
  } = params
  const sections: string[] = [`# Swarm Update for \`${agent.id}\``]

  if (directPrompts.length > 0) {
    sections.push('', '## Orchestrator Notifications')
    for (const prompt of directPrompts) {
      sections.push('', prompt.trim())
    }
  }

  if (messages.length > 0) {
    sections.push('', `## Unread Board Messages (${String(messages.length)})`)
    for (const message of messages) {
      const channel = channelsById.get(message.channelId)
      const channelName = channel?.name ?? message.channelId
      sections.push(
        `- **[${channelName}] ${message.senderLabel}** (#${String(message.id)}): ${message.body.trim()}`,
      )
    }
  }

  if (findingsCompactionHint !== undefined && findingsCompactionHint.trim().length > 0) {
    sections.push('', findingsCompactionHint.trim())
  }

  if (delegationNudge !== undefined && delegationNudge.trim().length > 0) {
    sections.push('', delegationNudge.trim())
  }

  sections.push(
    '',
    'Review these updates and take your next action (iterate, steer/prune children, share `#findings`/`#dead-ends`, `spawn_children`, or `propose_solution`).',
  )

  return sections.join('\n')
}

export function formatLeadSoloGrindNudge(params: {
  readonly maxConcurrent: number
  readonly remainingAgentBudget: number
  readonly maxDepth: number
  readonly consecutiveSoloTurns: number
}): string {
  return [
    '## Advisory Delegation Check',
    `Delegation Check: 0/${String(params.maxConcurrent)} worker slots are active with ${String(params.remainingAgentBudget)} agent budget left and depth ${String(params.maxDepth)} (${String(params.consecutiveSoloTurns)} consecutive solo Lead turn(s)). Avoid grinding solo on multi-step implementation—delegate parallel build/prototype tracks, a \`Synthesizer\`, or a rival-model \`Falsifier\` via \`spawn_children\`, or verify and finalize via \`propose_solution({ summary, source_agent_id })\`. (Advisory only: finish directly if this is a trivial single-step reply.)`,
  ].join('\n')
}

export function formatParentStallAlert(params: {
  readonly child: AgentRecord
  readonly reason: StallReason
  readonly detail: string
}): string {
  return [
    `Child branch \`${params.child.id}\` has stalled (${params.reason}).`,
    `- Hypothesis: ${params.child.hypothesis}`,
    `- Angle: ${params.child.angle}`,
    `- Detail: ${params.detail}`,
    'As parent coordinator, decide whether to steer the child via `post_message({ channel: "children", ... })`, call `prune_branch` to cut losses and record `#dead-ends`, synthesize child findings into `propose_solution`, or spawn a fresh exploration cohort if budget allows.',
  ].join('\n')
}

export interface ChildTrackStatusSummary {
  readonly agentId: string
  readonly status: AgentRecord['status']
  readonly reported: boolean
  readonly hypothesis: string
}

export function formatLeadCohortSettledGuidance(params: {
  readonly header: string
  readonly canSpawnNextCohort: boolean
}): string {
  if (params.canSpawnNextCohort) {
    return [
      `${params.header} Decide between:`,
      '1. **Next Cohort (Build / Compete / Falsify / Synthesize):** If Cohort 1 only produced research, diagnosis, or designs and real implementation, benchmarking, or verification work remains, call `spawn_children` for Cohort 2 parallel builders/prototypes (or a `kind: "synthesizer"` + rival-model `kind: "falsifier"`) instead of writing the implementation solo in `a0`.',
      '2. **Verify & Deliver:** If children already shipped complete, tested diffs/artifacts, inspect them via `inspect_branch`, compose complementary edits via `cherry_pick_branch` when helpful, or promote a verified child/`Synthesizer` branch directly via `propose_solution({ summary, source_agent_id })`.',
    ].join('\n')
  }
  return `${params.header} Verify all claims against real files, diffs (\`inspect_branch\`), tests, builds, or artifacts, compose complementary changes across sibling branches via \`cherry_pick_branch\` when helpful, or promote a verified child branch directly via \`propose_solution({ summary, source_agent_id })\`.`
}

export function formatChildDeliverableForLeadPrompt(params: {
  readonly child: AgentRecord
  readonly proposalId: string
  readonly summary: string
  readonly artifacts?: readonly string[]
  readonly falsificationVerdict?: FalsificationVerdict
  readonly trackStatuses: readonly ChildTrackStatusSummary[]
  readonly activeUnreportedIds: readonly string[]
  readonly remainingAgentBudget?: number
  readonly maxDepth?: number
}): string {
  const {
    child,
    proposalId,
    summary,
    artifacts = [],
    falsificationVerdict,
    trackStatuses,
    activeUnreportedIds,
    remainingAgentBudget,
    maxDepth,
  } = params
  const leadHeadline =
    falsificationVerdict !== undefined
      ? `Falsifier child branch \`${child.id}\` (depth ${String(child.depth)}) returned \`[Falsification Verdict: ${falsificationVerdict}]\` (\`${proposalId}\`), routed to \`#findings\` for your review rather than ending the run.`
      : child.specialization === 'falsifier'
        ? `Falsifier child branch \`${child.id}\` (depth ${String(child.depth)}) submitted a deliverable (\`${proposalId}\`) without a grounded \`[Falsification Verdict: FALSIFIED | SURVIVED]\` — do not treat it as verified \`SURVIVED\` without checking concrete evidence.`
        : `Specialist child branch \`${child.id}\` (depth ${String(child.depth)}) submitted a branch deliverable (\`${proposalId}\`), which was routed to \`#findings\` for your review and synthesis rather than ending the run.`
  const lines: string[] = [
    leadHeadline,
    `- **Hypothesis:** ${child.hypothesis}`,
    `- **Angle:** ${child.angle}`,
    ...(falsificationVerdict !== undefined
      ? [`- **Verdict:** \`[Falsification Verdict: ${falsificationVerdict}]\``]
      : []),
    '',
    '### Deliverable Summary',
    summary.trim(),
  ]

  if (artifacts.length > 0) {
    lines.push('', `- **Artifacts:** ${artifacts.join(', ')}`)
  }

  if (trackStatuses.length > 0) {
    lines.push('', '### Child Track Status')
    for (const track of trackStatuses) {
      const stateLabel = track.reported
        ? `${track.status}, reported`
        : `${track.status}, not yet reported`
      lines.push(`- \`${track.agentId}\` (${stateLabel}): ${track.hypothesis}`)
    }
  }

  if (activeUnreportedIds.length > 0) {
    lines.push(
      '',
      `Still-active unreported child track(s): ${activeUnreportedIds.map((id) => `\`${id}\``).join(', ')}.`,
      'Wait for remaining active child tracks to report or settle (or steer/prune them) before calling `propose_solution` — or, if synthesizing early, explicitly note which tracks are still running and why their pending work is not required.',
    )
  } else {
    const canSpawnNextCohort =
      (remainingAgentBudget === undefined || remainingAgentBudget >= 2) &&
      (maxDepth === undefined || maxDepth >= 1)
    const budgetSuffix =
      remainingAgentBudget !== undefined
        ? ` (${String(remainingAgentBudget)} agent budget remaining)`
        : ''
    lines.push(
      '',
      formatLeadCohortSettledGuidance({
        header: `All child tracks have reported or settled${budgetSuffix}.`,
        canSpawnNextCohort,
      }),
    )
  }

  return lines.join('\n')
}

export function formatLeadSynthesisDeferredPrompt(params: {
  readonly proposalId: string
  readonly activeUnreportedChildren: readonly Pick<AgentRecord, 'id' | 'status' | 'hypothesis'>[]
}): string {
  const activeList = params.activeUnreportedChildren
    .map((child) => `- \`${child.id}\` (${child.status}): ${child.hypothesis}`)
    .join('\n')
  return [
    `Your \`propose_solution\` (\`${params.proposalId}\`) was deferred because ${String(params.activeUnreportedChildren.length)} active child track(s) have not yet reported findings or settled, and your proposal did not explicitly note them:`,
    activeList,
    '',
    'Either wait for these active child tracks to report/settle (or steer/prune them), OR re-submit `propose_solution` explicitly noting which child tracks are still running and why their pending work is not required.',
  ].join('\n')
}

export function formatParentChildCompletionAlert(params: {
  readonly child: AgentRecord
  readonly status: AgentRecord['status']
  readonly detail: string
}): string {
  return [
    `Child branch \`${params.child.id}\` transitioned to \`${params.status}\`.`,
    `- Hypothesis: ${params.child.hypothesis}`,
    `- Detail: ${params.detail}`,
    'Review any `#findings` or proposals from your children and decide whether to steer remaining siblings, synthesize into `propose_solution`, prune dead ends, or expand further.',
  ].join('\n')
}

export function formatLeadFramingNudgePrompt(params: {
  readonly maxBranch: number
  readonly remainingBudget: number
  readonly turnsUsed: number
  readonly budget: number
}): string {
  const effectiveMax = Math.max(1, Math.min(params.maxBranch, params.remainingBudget))
  return [
    `Framing guardrail reminder: you have completed ${String(params.turnsUsed)} of ${String(params.budget)} framing turns without calling \`spawn_children\` or \`propose_solution\`.`,
    `Post your concise problem framing to \`"scoped"\` (\`#root\`) if not already posted and call \`spawn_children\` with 1..${String(effectiveMax)} genuinely distinct, problem-tailored hypotheses now (or \`propose_solution\` only if the problem is trivial).`,
    'If this turn finishes without spawning or proposing, the watchdog will automatically expand fallback branches.',
  ].join('\n')
}

export function formatFollowUpTurnPrompt(params: {
  readonly run: RunRecord
  readonly message: string
  readonly maxBranch: number
  readonly remainingBudget: number
  readonly previousStatus?: RunRecord['status']
  readonly previousWinnerSummary?: string | null
  readonly findings?: readonly MessageRecord[]
  readonly deadEnds?: readonly MessageRecord[]
  readonly isFreshSynthesisLead: boolean
}): string {
  const {
    run,
    message,
    maxBranch,
    remainingBudget,
    previousStatus,
    previousWinnerSummary,
    findings = [],
    deadEnds = [],
    isFreshSynthesisLead,
  } = params
  const effectiveMax = Math.max(1, Math.min(maxBranch, Math.max(1, remainingBudget)))
  const lines: string[] = [
    `# User Follow-Up Request (Run ${run.id} · Agent ${LEAD_COORDINATOR_AGENT_ID})`,
    '',
    '## Follow-Up Prompt',
    message.trim(),
  ]

  if (previousStatus !== undefined) {
    lines.push('', `## Prior Run Status`, `- Previous status: \`${previousStatus}\``)
  }

  if (isFreshSynthesisLead) {
    lines.push(
      '',
      '## Original Run Context',
      run.prompt.trim(),
      '',
      'You were activated as root coordinator `a0` on a prior run to handle this follow-up conversation using the accumulated swarm record.',
    )
  }

  if (previousWinnerSummary !== undefined && previousWinnerSummary !== null) {
    const trimmedSummary = previousWinnerSummary.trim()
    if (trimmedSummary.length > 0) {
      lines.push('', '## Previous Winning Proposal Summary', trimmedSummary)
    }
  }

  if (isFreshSynthesisLead || findings.length > 0 || deadEnds.length > 0) {
    appendRecentBoardHighlights(lines, findings, deadEnds)
    const compactionHint = formatFindingsCompactionHint(evaluateFindingsCompactionNeed(findings))
    if (compactionHint !== null) {
      lines.push('', compactionHint)
    }
  }

  lines.push(
    '',
    '## How to Handle This Follow-Up',
    '1. **Direct questions, explanations, status checks, or summaries (e.g., `"why fail?"`, `"summarize X"`):** Post a clear, direct response to `"scoped"` (`#root`, or `#global` if no scoped channel exists) via `post_message` **AND** submit your complete verified answer via `propose_solution({ summary, artifacts? })` so the user immediately sees the response in `[1] Channel` and lands straight in `[5] Result`. Answer the follow-up directly without re-solving unrelated parts of the original prompt.',
    '2. **Direct revisions or focused fixes:** If the accumulated `#findings`, prior solution, and workspace context are sufficient to answer or revise directly, verify your changes against real files, diffs, tests, or builds, then submit via `propose_solution({ summary, artifacts? })` to auto-promote and open `[5] Result`.',
    `3. **Deeper investigation, implementation, or discretionary adversarial check:** If warranted, call \`spawn_children\` with **1 to ${String(effectiveMax)}** genuinely distinct, targeted specialist branches (optional \`kind: "explorer" | "falsifier" | "synthesizer"\` and \`max_turns\`; reserve \`falsifier\` strictly for complex fixes, subtle claims, or high-stakes deliverables—never spawn one for simple Q&A or quick follow-ups; remaining agent budget: ${String(remainingBudget)}), verify their deliverables, and call \`propose_solution\`.`,
    '4. Post any new verified breakthroughs to `#findings` and disproved paths to `#dead-ends` as usual.',
  )

  return lines.join('\n')
}

export function formatHumanMessageForLeadPrompt(params: {
  readonly message: string
  readonly activeChildren: readonly Pick<
    AgentRecord,
    'id' | 'status' | 'depth' | 'profileName' | 'hypothesis'
  >[]
  readonly wasInterrupted?: boolean
}): string {
  const trimmed = params.message.trim()
  if (params.activeChildren.length === 0 && params.wasInterrupted !== true) {
    return trimmed
  }

  const lines: string[] = ['## Human Message', trimmed]

  if (params.wasInterrupted === true) {
    lines.push(
      '',
      'Your previous turn was interrupted by the user so you can handle this redirect immediately.',
    )
  }

  if (params.activeChildren.length > 0) {
    lines.push(
      '',
      `## Currently Active Child Specialists (${String(params.activeChildren.length)})`,
    )
    for (const child of params.activeChildren) {
      lines.push(
        `- \`${child.id}\` (${child.status}, depth ${String(child.depth)}, profile: ${child.profileName}): ${child.hypothesis}`,
      )
    }
    lines.push(
      '',
      'Decide for each active child whether to keep it running, steer it via `post_message({ channel: "children", ... })`, retire it via `complete_branch`, or prune it via `prune_branch` if the goal has pivoted.',
    )
  }

  return lines.join('\n')
}

export function formatProposalSubmittedNotice(proposal: ProposalRecord): string {
  const preview = truncatePreview(proposal.summary.trim(), 400)
  const lines = [`Finalized solution proposal \`${proposal.id}\`.`]
  if (preview.length > 0) {
    lines.push('', preview)
  }
  if (proposal.artifacts.length > 0) {
    lines.push('', `Artifacts: ${proposal.artifacts.join(', ')}`)
  }
  return lines.join('\n')
}

export function buildSynthesizerPrompt(params: {
  readonly run: RunRecord
  readonly parent: AgentRecord
  readonly existingChildren: readonly AgentRecord[]
  readonly findings: readonly MessageRecord[]
  readonly deadEnds: readonly MessageRecord[]
  readonly targetCount?: number
}): string {
  const { run, parent, existingChildren, findings, deadEnds } = params
  const targetCount = Math.max(
    1,
    Math.min(run.branchFactor, params.targetCount ?? run.branchFactor),
  )
  const lines: string[] = [
    `Generate ${String(targetCount)} (between 1 and ${String(targetCount)}) genuinely distinct child exploration specs for agent \`${parent.id}\` (depth ${String(parent.depth)} -> ${String(parent.depth + 1)}).`,
    '',
    `Problem: ${run.prompt.trim()}`,
    `Parent Hypothesis: ${parent.hypothesis}`,
    `Parent Angle: ${parent.angle}`,
  ]

  if (existingChildren.length > 0) {
    lines.push('', 'Existing children (must NOT overlap with these):')
    for (const child of existingChildren) {
      lines.push(`- ${child.id}: ${child.hypothesis} | ${child.angle}`)
    }
  }

  appendSelectedFindingsSection(lines, findings, {
    fallbackLimit: 6,
    checkpointHeading: () => 'Current #findings checkpoint:',
    deltaHeading: 'New #findings since checkpoint:',
    recentHeading: 'Current #findings:',
  })

  if (deadEnds.length > 0) {
    lines.push('', 'Known #dead-ends (must NOT repeat unless reopen_if now holds):')
    for (const msg of deadEnds.slice(-6)) {
      lines.push(formatDeadEndAntiPheromoneRule(msg))
    }
  }

  lines.push(
    '',
    `Respond with ONLY a JSON array of 1 to ${String(targetCount)} objects: [{"hypothesis": "...", "angle": "..."}].`,
    'Every child must have a distinct hypothesis and a distinct angle (low token overlap with siblings, parent, and existing children).',
  )

  return lines.join('\n')
}

/**
 * Attempts to parse a synthesizer response into `SpawnChildSpec[]`.
 */
export function parseSynthesizerChildren(rawText: string): readonly SpawnChildSpec[] | null {
  const trimmed = rawText.trim()
  if (trimmed.length === 0) {
    return null
  }

  const candidates: string[] = [trimmed]
  const fencedMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (fencedMatch?.[1]) {
    candidates.unshift(fencedMatch[1].trim())
  }
  const arrayStart = trimmed.indexOf('[')
  const arrayEnd = trimmed.lastIndexOf(']')
  if (arrayStart !== -1 && arrayEnd > arrayStart) {
    candidates.push(trimmed.slice(arrayStart, arrayEnd + 1))
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      const list: unknown[] | null = Array.isArray(parsed)
        ? parsed
        : isRecord(parsed) && Array.isArray(parsed['children'])
          ? parsed['children']
          : null

      if (list === null || list.length === 0) {
        continue
      }

      const specs: SpawnChildSpec[] = []
      let valid = true
      for (const item of list) {
        if (!isRecord(item)) {
          valid = false
          break
        }
        const hypothesis = typeof item['hypothesis'] === 'string' ? item['hypothesis'].trim() : ''
        const angle = typeof item['angle'] === 'string' ? item['angle'].trim() : ''
        const profile =
          typeof item['profile'] === 'string' && item['profile'].trim().length > 0
            ? item['profile'].trim()
            : undefined
        if (hypothesis.length === 0 || angle.length === 0) {
          valid = false
          break
        }
        specs.push({
          hypothesis,
          angle,
          ...(profile !== undefined ? { profile } : {}),
        })
      }

      if (valid && specs.length > 0) {
        return specs
      }
    } catch {
      // Try next candidate substring
    }
  }

  return null
}

const FALLBACK_DOMAINS = [
  'mercury',
  'basalt',
  'quartz',
  'cobalt',
  'amber',
  'obsidian',
  'titanium',
  'granite',
  'zircon',
  'nickel',
  'copper',
  'silver',
] as const

const ENGINEERING_FALLBACK_METHODS = [
  'differential telemetry tracing',
  'algebraic invariant rewriting',
  'contrarian interface decomposition',
  'adversarial fuzz verification',
  'cache-coherent layout redesign',
  'deterministic replay bisection',
  'symbolic constraint elimination',
  'incremental shadow validation',
  'lock-free pipeline staging',
  'zero-copy serialization framing',
  'strict schema boundary hardening',
  'causal dependency inversion',
] as const

const RESEARCH_FALLBACK_METHODS = [
  'primary archival triangulation',
  'longitudinal cohort decomposition',
  'counterfactual scenario stress-testing',
  'incentive-compatibility auditing',
  'cross-market precedent benchmarking',
  'bayesian base-rate calibration',
  'stakeholder veto-point mapping',
  'supply-chain bottleneck tracing',
  'red-team hypothesis falsification',
  'regulatory regime sensitivity',
  'leading-indicator divergence tracking',
  'tail-risk payoff asymmetry',
] as const

/**
 * Produces deterministic `N` diverse children guaranteed to satisfy `validateSpawnDiversity`
 * even if a synthesizer turn fails or returns near-duplicate specs.
 */
export function buildFallbackDiverseChildren(params: {
  readonly run: Pick<RunRecord, 'branchFactor' | 'maxDepth' | 'maxAgents'> &
    Partial<Pick<RunRecord, 'prompt' | 'mode'>>
  readonly parent: Pick<AgentRecord, 'id' | 'depth' | 'hypothesis' | 'angle'>
  readonly activeAgentsInRun: number
  readonly existingChildren: readonly Pick<AgentRecord, 'id' | 'hypothesis' | 'angle'>[]
  readonly priorDeadEnds?: readonly PriorDeadEnd[]
  readonly targetCount?: number
  readonly attemptOffset?: number
}): readonly SpawnChildSpec[] {
  const { run, parent, activeAgentsInRun, existingChildren, priorDeadEnds } = params
  const remainingBudget = Math.max(0, run.maxAgents - activeAgentsInRun)
  const targetCount = Math.max(
    1,
    Math.min(
      run.branchFactor,
      params.targetCount ?? (remainingBudget > 0 ? remainingBudget : run.branchFactor),
    ),
  )
  const baseOffset = (params.attemptOffset ?? 0) + existingChildren.length
  const domain =
    run.prompt !== undefined
      ? detectRootHypothesisDomain(
          run.prompt,
          run.mode !== undefined ? { mode: run.mode } : undefined,
        )
      : run.mode === 'non-repo'
        ? 'research'
        : 'engineering'
  const subproblemTemplates =
    domain === 'research'
      ? RESEARCH_SUBPROBLEM_LENS_TEMPLATES
      : ENGINEERING_SUBPROBLEM_LENS_TEMPLATES
  const fallbackMethods =
    domain === 'research' ? RESEARCH_FALLBACK_METHODS : ENGINEERING_FALLBACK_METHODS

  for (let pass = 0; pass < 6; pass += 1) {
    const specs: SpawnChildSpec[] = []
    for (let i = 0; i < targetCount; i += 1) {
      const idx = baseOffset + pass * targetCount + i
      const template = subproblemTemplates[idx % subproblemTemplates.length]
      const domainTag = FALLBACK_DOMAINS[idx % FALLBACK_DOMAINS.length] ?? `track${String(idx)}`
      const methodTag =
        fallbackMethods[(idx * 5 + pass) % fallbackMethods.length] ?? `method${String(idx)}`

      const hypothesis =
        pass === 0 && template !== undefined
          ? `${template.hypothesis} [${domainTag} branch ${String(idx + 1)}]`
          : `Investigate ${domainTag} sub-hypothesis ${String(idx + 1)} under depth ${String(parent.depth + 1)}`
      const angle =
        pass === 0 && template !== undefined
          ? `${template.angle} via ${methodTag}`
          : `Execute ${methodTag} perspective ${String(idx + 1)}`

      specs.push({ hypothesis, angle })
    }

    const validation = validateSpawnDiversity({
      run,
      parent,
      activeAgentsInRun,
      existingChildren,
      ...(priorDeadEnds !== undefined ? { priorDeadEnds } : {}),
      children: specs,
    })
    if (validation.ok) {
      return specs
    }
  }

  // Final guaranteed-unique fallback with distinct disjoint vocabularies per slot
  return Array.from({ length: targetCount }, (_, i) => {
    const seq = baseOffset + i + 1
    const domainTag = FALLBACK_DOMAINS[(seq * 3) % FALLBACK_DOMAINS.length] ?? `d${String(seq)}`
    const methodTag = fallbackMethods[(seq * 7) % fallbackMethods.length] ?? `m${String(seq)}`
    return {
      hypothesis: `Hypothesis ${domainTag} track${String(seq)} depth${String(parent.depth + 1)}`,
      angle: `Strategy ${methodTag} lens${String(seq)}`,
    }
  })
}
