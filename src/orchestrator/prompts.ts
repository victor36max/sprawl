import { isRecord } from '@/adapters/driver'
import type { HarnessProfile } from '@/config/schema'
import { validateSpawnDiversity } from '@/mcp/diversity'
import type { SpawnChildSpec } from '@/mcp/types'
import {
  isLeadCoordinatorAgent,
  LEAD_COORDINATOR_AGENT_ID,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type ChannelRecord,
  type MessageRecord,
  type ProposalRecord,
  type RunRecord,
} from '@/store/types'
import type { RootHypothesisSpec, StallReason } from '@/orchestrator/types'
import { truncateText, type CriticEvaluationResult } from '@/verify/types'

interface DiverseLensTemplate {
  readonly hypothesis: string
  readonly angle: string
}

export type RootHypothesisDomain = 'engineering' | 'research'

export interface RootCohortContext {
  readonly mode?: RunRecord['mode']
  readonly verifyCmd?: string | null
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

const ENGINEERING_ROOT_LENS_TEMPLATES: readonly DiverseLensTemplate[] = [
  {
    hypothesis: 'Direct root-cause diagnosis and targeted minimal implementation',
    angle: 'First-principles debugging and surgical minimal diff',
  },
  {
    hypothesis: 'Structural redesign using cleaner abstractions and invariants',
    angle: 'Architectural refactoring for correctness and maintainability',
  },
  {
    hypothesis: 'Algorithmic efficiency and data-flow bottleneck elimination',
    angle: 'Profiling-driven performance and complexity optimization',
  },
  {
    hypothesis: 'Edge-case hardening and adversarial verification first',
    angle: 'Failure-mode analysis, boundary conditions, and invariant testing',
  },
  {
    hypothesis: 'Alternative decomposition decoupling state and side effects',
    angle: 'Functional isolation and deterministic state-machine modeling',
  },
  {
    hypothesis: 'Incremental prototyping with fast empirical validation loops',
    angle: 'Experimental benchmark-first exploration and rapid falsification',
  },
]

const RESEARCH_ROOT_LENS_TEMPLATES: readonly DiverseLensTemplate[] = [
  {
    hypothesis: 'Primary-source empirical evidence and quantitative baseline synthesis',
    angle: 'Data-first verification grounded in verifiable measurements and primary records',
  },
  {
    hypothesis: 'Structural systems dynamics, incentives, and feedback-loop modeling',
    angle: 'Second-order causal mechanisms, constraints, and equilibrium shifts',
  },
  {
    hypothesis: 'Contrarian adversarial stress-test, blind spots, and tail-risk scenarios',
    angle: 'Pre-mortem falsification, steel-manned counter-theses, and downside hazards',
  },
  {
    hypothesis: 'Cross-domain historical analogies and comparative pattern transfer',
    angle: 'Precedent benchmarking across adjacent markets, eras, and institutions',
  },
  {
    hypothesis: 'Stakeholder game theory, governance, and execution feasibility audit',
    angle: 'Decision-maker constraints, adoption friction, and operational sequencing',
  },
  {
    hypothesis: 'Scenario-tree forecasting with leading indicators and falsifiable milestones',
    angle: 'Probabilistic branching, trigger thresholds, and decision-relevant signposts',
  },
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
 * Classifies whether a run's depth-0 root hypotheses should use software-engineering
 * lenses or domain-neutral research/analysis lenses based on verifier presence,
 * workspace mode, and prompt signals.
 */
export function detectRootHypothesisDomain(
  prompt: string,
  context?: RootCohortContext,
): RootHypothesisDomain {
  if (
    context?.verifyCmd !== undefined &&
    context.verifyCmd !== null &&
    context.verifyCmd.trim().length > 0
  ) {
    return 'engineering'
  }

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

function shortPromptSummary(prompt: string, maxChars = 120): string {
  const collapsed = prompt.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) {
    return collapsed
  }
  return `${collapsed.slice(0, maxChars - 3)}...`
}

/**
 * Generates `branchFactor` distinct initial root hypotheses/angles distributed across the harness pool,
 * tailored to the detected problem domain (software engineering vs open-ended research/analysis).
 */
export function buildRootCohortSpecs(
  prompt: string,
  branchFactor: number,
  pool: readonly HarnessProfile[],
  customSpecs?: readonly RootHypothesisSpec[],
  context?: RootCohortContext,
): readonly RootHypothesisSpec[] {
  if (customSpecs !== undefined && customSpecs.length > 0) {
    return customSpecs
  }

  const domain = detectRootHypothesisDomain(prompt, context)
  const templates =
    domain === 'engineering' ? ENGINEERING_ROOT_LENS_TEMPLATES : RESEARCH_ROOT_LENS_TEMPLATES

  const specs: RootHypothesisSpec[] = []
  for (let i = 0; i < branchFactor; i += 1) {
    const template = templates[i % templates.length]
    const profile = pool.length > 0 ? pool[i % pool.length] : undefined
    const cycleSuffix = i >= templates.length ? ` (variant ${String(i + 1)})` : ''
    const hypothesis = template
      ? `${template.hypothesis}${cycleSuffix}`
      : `Independent exploration track ${String(i + 1)} for ${shortPromptSummary(prompt, 60)}`
    const angle = template
      ? `${template.angle}${cycleSuffix}`
      : `Distinct methodology track ${String(i + 1)}`

    specs.push({
      hypothesis,
      angle,
      ...(profile !== undefined ? { profile: profile.name } : {}),
    })
  }
  return specs
}

export { isLeadCoordinatorAgent, LEAD_COORDINATOR_AGENT_ID }
export const LEAD_COORDINATOR_HYPOTHESIS =
  'Frame the problem space and fan out bespoke specialist hypotheses'
export const LEAD_COORDINATOR_ANGLE =
  'Root framing coordinator: inspect workspace, post framing to #root, and spawn tailored tracks'

export function isOpenEndedLeadFramingActive(
  run: Pick<RunRecord, 'id' | 'verifyCmd' | 'config'>,
  leadAgent: Pick<AgentRecord, 'id' | 'runId' | 'parentId' | 'depth' | 'role' | 'status'> | null,
  configLeadFraming?: boolean,
): boolean {
  if (run.verifyCmd !== null) {
    return false
  }
  if (run.config['leadFraming'] === false) {
    return false
  }
  if (configLeadFraming === false && run.config['leadFraming'] !== true) {
    return false
  }
  return (
    leadAgent !== null &&
    leadAgent.runId === run.id &&
    isLeadCoordinatorAgent(leadAgent) &&
    !TERMINAL_AGENT_STATUSES.has(leadAgent.status)
  )
}

function isChildUnderLeadCoordinator(
  run: Pick<RunRecord, 'config'>,
  agent: Pick<AgentRecord, 'id' | 'parentId' | 'depth'>,
  parent: Pick<AgentRecord, 'id' | 'parentId' | 'depth'> | null,
): boolean {
  if (isLeadCoordinatorAgent(agent) || agent.depth <= 0) {
    return false
  }
  if (run.config['leadFraming'] === false) {
    return false
  }
  return run.config['leadFraming'] === true || (parent !== null && isLeadCoordinatorAgent(parent))
}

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

  const verifyGuidance =
    run.verifyCmd !== null
      ? run.verifyMode === 'numeric'
        ? `An objective numeric verifier (\`${run.verifyCmd}\`, direction: \`${run.verifyDirection ?? 'max'}\`${run.targetScore !== null ? `, target score: ${String(run.targetScore)}` : ''}) evaluates every \`propose_solution\`. Aim to beat the current best score.`
        : `An objective pass/fail verifier (\`${run.verifyCmd}\`) evaluates every \`propose_solution\`. Passing (exit code 0) solves the run immediately.`
      : `Open-ended mode: every \`propose_solution\` is audited by an independent Adversarial Critic before advancing to human review. Back up claims with concrete evidence, tests, or artifacts.`

  if (isLeadCoordinatorAgent(agent)) {
    const openEndedSynthesisLines =
      run.verifyCmd === null
        ? [
            '- **Final Synthesis Ownership:** You own final synthesis and calling `propose_solution` for the complete run answer. Specialist children deliver their verified findings to `#findings` for you to integrate rather than ending the run on a narrow sub-slice.',
            '- **Synthesis Readiness:** Only submit your final synthesized `propose_solution` once all active child tracks have reported their findings or settled (`completed` / `failed` / `pruned`), or explicitly note any still-running child tracks and why their pending work is not required.',
            '- **Clean Track Retirement:** Once a child specialist track has delivered its verified findings and you no longer need it active, call `complete_branch({ child_agent_id, summary? })` to cleanly mark it `completed` and free its concurrency slot while keeping its findings and workspace intact (reserve `prune_branch` for dead-ends or failing branches).',
          ]
        : []
    return [
      `You are root framing coordinator \`${agent.id}\` (profile: \`${agent.profileName}\`, depth 0/${String(run.maxDepth)}) inside a recursive **sprawl** swarm (run \`${run.id}\`).`,
      '',
      '## Role: Frame & Fan-Out Root Coordinator',
      `- **Phase 1 (Quick Frame & Fan-Out):** Quickly inspect the problem statement and workspace, post a concise shared problem framing to \`"scoped"\` (\`#root\`), and call \`spawn_children\` with **1 to ${String(run.branchFactor)}** genuinely distinct, problem-tailored hypotheses and angles (\`a1..aK\` at depth 1).`,
      '- **Dynamic Fan-Out:** You choose how many children genuinely fit the problem decomposition (`1` up to `min(maxBranch, remainingBudget)`). Never invent filler branches.',
      '- **Do Not Solve Solo:** Do not spend multiple turns trying to solve a hard problem alone—fan out specialist workers quickly unless the problem is genuinely trivial and immediately solvable via `propose_solution`.',
      '- **Phase 2 (Sleep & Coordinate):** Calling `spawn_children` yields to `sleeping` once your turn completes while your workers collaborate peer-to-peer on `#root`, `#findings`, and `#dead-ends`. You wake automatically on `#findings`, child questions/stalls, or child deliverables to steer (`post_message` to `"children"`/`"scoped"`), prune dead-end root branches (`prune_branch`), or synthesize the strongest combined proposal (`propose_solution`).',
      ...openEndedSynthesisLines,
      '',
      '## Environment & Isolation',
      modeGuidance,
      verifyGuidance,
      '',
      '## Coordination Tools (MCP & `sprawl-ctl` CLI fallback)',
      '- `post_message({ channel, body })` — Post your framing to `"scoped"` (`#root`), steer children via `"children"` (also `#root`), share verified breakthroughs on `"findings"`, or record disproved approaches on `"dead-ends"`.',
      '- `read_messages({ channel?, unread_only?, limit? })` — Pull unread peer/child messages across subscribed channels.',
      `- \`spawn_children({ children })\` — Spawn between 1 and ${String(run.branchFactor)} bespoke child tracks with genuinely distinct \`hypothesis\` and \`angle\` fields (remaining depth budget: ${String(remainingDepth)}).`,
      '- `prune_branch({ child_agent_id, reason })` — Prune any failing or redundant root branch and log why to `#dead-ends`.',
      '- `complete_branch({ child_agent_id, summary? })` — Cleanly mark a finished child track `completed` (distinct from dead-end `prune_branch`), freeing its slot while preserving its findings and workspace for synthesis.',
      '- `propose_solution({ summary, artifacts? })` — Submit a synthesized or trivial verified solution.',
    ].join('\n')
  }

  const underLeadCoordinator = isChildUnderLeadCoordinator(run, agent, parent)
  const parentSection =
    parent !== null
      ? parent.id === LEAD_COORDINATOR_AGENT_ID
        ? `You were spawned by root framing coordinator \`${parent.id}\` (depth 0) onto \`#root\`. Collaborate peer-to-peer with your siblings on \`"scoped"\` (\`#root\`), deliver your verified specialist findings to \`#findings\` (which notifies \`${parent.id}\`), and log disproved approaches on \`#dead-ends\`.`
        : underLeadCoordinator
          ? `You were spawned by parent agent \`${parent.id}\` (depth ${String(parent.depth)}) under root lead coordinator \`${LEAD_COORDINATOR_AGENT_ID}\` to investigate a specialized sub-angle. Deliver verified findings to \`#findings\` so \`${LEAD_COORDINATOR_AGENT_ID}\` can synthesize the complete answer.`
          : `You were spawned by parent agent \`${parent.id}\` (depth ${String(parent.depth)}) to investigate a specialized sub-angle.`
      : `You are a root cohort worker (depth 0).`

  const proposeSolutionLine =
    underLeadCoordinator && run.verifyCmd === null
      ? `- \`propose_solution({ summary, artifacts? })\` — **Reserved for root lead \`${LEAD_COORDINATOR_AGENT_ID}\`'s final synthesis.** Deliver your specialist results to \`"findings"\` (\`#findings\`) and notify \`${LEAD_COORDINATOR_AGENT_ID}\` instead of ending the run on a narrow sub-slice. If you call \`propose_solution\` while \`${LEAD_COORDINATOR_AGENT_ID}\` is active, it is routed to \`#findings\` as a branch deliverable to wake \`${LEAD_COORDINATOR_AGENT_ID}\` rather than opening a run-ending Human Gate.`
      : '- `propose_solution({ summary, artifacts? })` — Submit a verified or evidence-backed solution from your workspace.'

  const completeBranchLine =
    underLeadCoordinator && run.verifyCmd === null
      ? `- \`complete_branch({ child_agent_id?, summary? })\` — Once you have posted your verified specialist findings to \`#findings\` and finished your assigned track, call \`complete_branch({ summary })\` (omitting \`child_agent_id\`) to cleanly mark your track \`completed\` and free your concurrency slot while preserving your findings and workspace for \`${LEAD_COORDINATOR_AGENT_ID}\` synthesis. You may also pass \`child_agent_id\` to mark a finished descendant track complete.`
      : agent.depth >= 1
        ? '- `complete_branch({ child_agent_id?, summary? })` — Cleanly mark your own finished sub-track (omitting `child_agent_id`) or a finished descendant track `completed`, freeing concurrency slots while keeping findings and workspaces intact.'
        : '- `complete_branch({ child_agent_id, summary? })` — As a parent coordinator, cleanly mark a finished descendant track `completed` (distinct from dead-end `prune_branch`) while keeping its findings and workspace intact.'

  const closingDirective =
    underLeadCoordinator && run.verifyCmd === null
      ? `Stay concrete: use \`"scoped"\` (\`#root\` / \`#cohort-*\`) for quick sibling/parent coordination, questions, and division of work; deliver your verified specialist findings and evidence to \`#findings\` so \`${LEAD_COORDINATOR_AGENT_ID}\` can synthesize the final \`propose_solution\`; call \`complete_branch({ summary })\` once your track is done so it cleanly retires instead of idling; log disproved approaches to \`#dead-ends\`; and never fabricate verification results.`
      : 'Stay concrete: use `"scoped"` (`#root` / `#cohort-*`) for quick sibling/parent coordination, questions, and division of work; reserve `#findings` for verified breakthroughs and `#dead-ends` for disproved approaches; and never fabricate verification results.'

  return [
    `You are agent \`${agent.id}\` (profile: \`${agent.profileName}\`, depth ${String(agent.depth)}/${String(run.maxDepth)}) inside a recursive **sprawl** swarm (run \`${run.id}\`).`,
    '',
    '## Assignment',
    `- **Hypothesis:** ${agent.hypothesis}`,
    `- **Angle:** ${agent.angle}`,
    `- **Lineage:** ${parentSection}`,
    '',
    '## Environment & Isolation',
    modeGuidance,
    verifyGuidance,
    '',
    '## Coordination Tools (MCP & `sprawl-ctl` CLI fallback)',
    'Use your sprawl MCP tools (or equivalent `sprawl-ctl` commands in shell) to coordinate:',
    '- `post_message({ channel, body })` — Choose the channel that matches the message role:',
    '  - `"scoped"` (`#root` / `#cohort-*`): Quick sibling/parent coordination, questions, status check-ins, and division of work within your cohort.',
    '  - `"children"`: Direct guidance or steering from a parent coordinator to its spawned child cohort.',
    '  - `"findings"` (`#findings`): Reserve for verified breakthroughs, concrete measurements, and reusable partial results that benefit the entire swarm.',
    '  - `"dead-ends"` (`#dead-ends`): Reserve for disproved approaches, refuted hypotheses, and failure diagnostics so other branches do not repeat wasted work.',
    '- `read_messages({ channel?, unread_only?, limit? })` — Pull unread peer messages across subscribed channels.',
    `- \`spawn_children({ children })\` — If stuck or a problem splits cleanly, spawn between 1 and ${String(run.branchFactor)} children (up to remaining agent budget) with genuinely distinct \`hypothesis\` and \`angle\` fields (remaining depth budget: ${String(remainingDepth)}). Choose only as many branches as genuinely fit the decomposition. Spawning transitions you to sleeping coordinator mode until children report back.`,
    '- `prune_branch({ child_agent_id, reason })` — As a parent coordinator, prune dead-end child subtrees and log why to `#dead-ends`.',
    completeBranchLine,
    proposeSolutionLine,
    '',
    closingDirective,
  ].join('\n')
}

function appendRecentBoardHighlights(
  lines: string[],
  findings: readonly MessageRecord[],
  deadEnds: readonly MessageRecord[],
): void {
  if (findings.length > 0) {
    lines.push('', '## Recent `#findings`')
    for (const msg of findings.slice(-8)) {
      lines.push(`- [${msg.senderLabel}] ${msg.body.trim()}`)
    }
  }

  if (deadEnds.length > 0) {
    lines.push('', '## Known `#dead-ends` (Avoid Repeating)')
    for (const msg of deadEnds.slice(-8)) {
      lines.push(`- [${msg.senderLabel}] ${msg.body.trim()}`)
    }
  }
}

export function buildWorkerInitialPrompt(params: {
  readonly run: RunRecord
  readonly agent: AgentRecord
  readonly parent: AgentRecord | null
  readonly findings: readonly MessageRecord[]
  readonly deadEnds: readonly MessageRecord[]
  readonly resumed: boolean
}): string {
  const { run, agent, parent, findings, deadEnds, resumed } = params

  if (isLeadCoordinatorAgent(agent)) {
    const leadLines: string[] = [
      resumed
        ? `# Resumed Root Coordinator (Run ${run.id} · Agent ${agent.id})`
        : `# Frame & Fan-Out (Run ${run.id} · Agent ${agent.id})`,
      '',
      run.prompt.trim(),
    ]

    appendRecentBoardHighlights(leadLines, findings, deadEnds)

    leadLines.push(
      '',
      resumed
        ? 'This run was resumed. Check unread messages and child status; steer, prune failing branches, spawn children if none exist yet, or synthesize into `propose_solution`.'
        : [
            '## Your Immediate Objective (Bounded Framing Turn)',
            '1. Quickly inspect the problem and workspace context.',
            '2. Post a concise shared problem framing (key constraints, unknowns, and decomposition plan) to `"scoped"` (`#root`).',
            `3. Call \`spawn_children\` with **1 to ${String(run.branchFactor)}** genuinely distinct, domain-tailored hypotheses and angles (\`a1..aK\` will inherit \`#root\` and collaborate peer-to-peer).`,
            '',
            'Do not spend multiple turns solving solo unless the problem is genuinely trivial and can be resolved immediately via `propose_solution`. If you exceed the framing turn budget without spawning or proposing, the watchdog will auto-expand fallback branches.',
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

  if (parent !== null) {
    lines.push(
      `- **Parent Branch:** \`${parent.id}\` — ${parent.hypothesis} (${parent.angle})`,
      run.workspaceMode === 'shared'
        ? '- You share the same working directory as your parent and sibling agents; coordinate edits over your scoped channel and write investigation artifacts/notes into `$SPRAWL_AGENT_SHARED_DIR`.'
        : '- Your workspace starts from a snapshot of your parent branch.',
    )
  }

  appendRecentBoardHighlights(lines, findings, deadEnds)

  const underLeadCoordinator = isChildUnderLeadCoordinator(run, agent, parent)
  lines.push(
    '',
    resumed
      ? underLeadCoordinator && run.verifyCmd === null
        ? `This run was resumed after an interruption. Inspect your current workspace state, check unread messages, and deliver verified specialist findings to \`#findings\` so root lead \`${LEAD_COORDINATOR_AGENT_ID}\` can synthesize the final answer.`
        : 'This run was resumed after an interruption. Inspect your current workspace state, check unread messages, and continue making progress toward a solution.'
      : underLeadCoordinator && run.verifyCmd === null
        ? `Begin investigating your assigned specialist track. Use \`"scoped"\` (\`#root\` / \`#cohort-*\`) for quick sibling/parent coordination, deliver your verified findings and evidence to \`#findings\` (which notifies \`${LEAD_COORDINATOR_AGENT_ID}\`), call \`complete_branch({ summary })\` once your track is finished so your slot is freed cleanly while preserving your findings and workspace, log disproved paths to \`#dead-ends\`, and spawn children only if your slice splits cleanly. Root lead \`${LEAD_COORDINATOR_AGENT_ID}\` owns final synthesis and calling \`propose_solution\`.`
        : 'Begin investigating your assigned hypothesis and angle. Use `"scoped"` (`#root` / `#cohort-*`) for quick sibling/parent coordination, questions, and division of work; reserve `#findings` for verified breakthroughs and `#dead-ends` for disproved approaches; spawn diverse children if blocked; or call `propose_solution` when ready.',
  )

  return lines.join('\n')
}

export function formatUnreadMessagesDigest(params: {
  readonly agent: AgentRecord
  readonly messages: readonly MessageRecord[]
  readonly channelsById: ReadonlyMap<string, ChannelRecord>
  readonly directPrompts?: readonly string[]
}): string {
  const { agent, messages, channelsById, directPrompts = [] } = params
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

  sections.push(
    '',
    'Review these updates and take your next action (iterate, steer/prune children, share `#findings`/`#dead-ends`, `spawn_children`, or `propose_solution`).',
  )

  return sections.join('\n')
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

export function formatChildDeliverableForLeadPrompt(params: {
  readonly child: AgentRecord
  readonly proposalId: string
  readonly summary: string
  readonly artifacts?: readonly string[]
  readonly trackStatuses: readonly ChildTrackStatusSummary[]
  readonly activeUnreportedIds: readonly string[]
}): string {
  const { child, proposalId, summary, artifacts = [], trackStatuses, activeUnreportedIds } = params
  const lines: string[] = [
    `Specialist child branch \`${child.id}\` (depth ${String(child.depth)}) submitted a branch deliverable (\`${proposalId}\`), which was routed to \`#findings\` for your synthesis instead of opening a premature Human Gate.`,
    `- **Hypothesis:** ${child.hypothesis}`,
    `- **Angle:** ${child.angle}`,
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
    lines.push(
      '',
      'All child tracks have reported or settled. Synthesize the combined verified findings into the complete run answer and call `propose_solution` (or steer/expand if critical gaps remain).',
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
  }

  lines.push(
    '',
    '## How to Handle This Follow-Up',
    '1. **Direct questions, explanations, status checks, or summaries (e.g., `"why fail?"`, `"summarize X"`):** Post a clear, direct response to `"scoped"` (`#root`, or `#global` if no scoped channel exists) via `post_message` **AND** submit your complete answer via `propose_solution({ summary, artifacts? })` so the user immediately sees the response in `[1] Channel` as well as in the Result view / Human Gate. Answer the follow-up directly without re-solving unrelated parts of the original prompt.',
    '2. **Direct revisions or focused fixes:** If the accumulated `#findings`, prior solution, and workspace context are sufficient to answer or revise directly, formulate your updated response/changes and submit it via `propose_solution({ summary, artifacts? })`.',
    `3. **Deeper investigation or parallel exploration:** If warranted, call \`spawn_children\` with **1 to ${String(effectiveMax)}** genuinely distinct, targeted specialist branches (remaining agent budget: ${String(remainingBudget)}), then synthesize their results and call \`propose_solution\`.`,
    '4. Post any new verified breakthroughs to `#findings` and disproved paths to `#dead-ends` as usual.',
  )

  return lines.join('\n')
}

export function formatProposalSubmittedNotice(proposal: ProposalRecord): string {
  const preview = truncateText(proposal.summary.trim(), 400)
  const lines = [`Submitted proposal \`${proposal.id}\` for Adversarial Critic review.`]
  if (preview.length > 0) {
    lines.push('', preview)
  }
  if (proposal.artifacts.length > 0) {
    lines.push('', `Artifacts: ${proposal.artifacts.join(', ')}`)
  }
  return lines.join('\n')
}

export function formatCriticRejectedNotice(
  proposal: ProposalRecord,
  result: CriticEvaluationResult,
): string {
  const criticLabel = `${result.selectedProfile.name}/${result.selectedProfile.harness}`
  const parsed = result.parsedVerdict
  const critiqueText = truncateText(
    (parsed?.critique ?? result.feedback ?? 'Revisions requested.').trim(),
    360,
  )
  const lines = [
    `Adversarial Critic (\`${criticLabel}\`) requested revisions on \`${proposal.id}\` (sent back to \`${proposal.agentId}\`):`,
    '',
    critiqueText,
  ]
  const issues = parsed?.issues ?? []
  if (issues.length > 0) {
    lines.push('', 'Key issues:')
    for (const issue of issues.slice(0, 3)) {
      lines.push(`- ${truncateText(issue.trim(), 200)}`)
    }
    if (issues.length > 3) {
      lines.push(`- (+${String(issues.length - 3)} more sent to \`${proposal.agentId}\`)`)
    }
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

  if (findings.length > 0) {
    lines.push('', 'Current #findings:')
    for (const msg of findings.slice(-6)) {
      lines.push(`- [${msg.senderLabel}] ${msg.body.trim()}`)
    }
  }

  if (deadEnds.length > 0) {
    lines.push('', 'Known #dead-ends:')
    for (const msg of deadEnds.slice(-6)) {
      lines.push(`- [${msg.senderLabel}] ${msg.body.trim()}`)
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
    Partial<Pick<RunRecord, 'prompt' | 'mode' | 'verifyCmd'>>
  readonly parent: Pick<AgentRecord, 'id' | 'depth' | 'hypothesis' | 'angle'>
  readonly totalAgentsInRun: number
  readonly existingChildren: readonly Pick<AgentRecord, 'id' | 'hypothesis' | 'angle'>[]
  readonly targetCount?: number
  readonly attemptOffset?: number
}): readonly SpawnChildSpec[] {
  const { run, parent, totalAgentsInRun, existingChildren } = params
  const remainingBudget = Math.max(0, run.maxAgents - totalAgentsInRun)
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
      ? detectRootHypothesisDomain(run.prompt, {
          ...(run.mode !== undefined ? { mode: run.mode } : {}),
          ...(run.verifyCmd !== undefined ? { verifyCmd: run.verifyCmd } : {}),
        })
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
      totalAgentsInRun,
      existingChildren,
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
