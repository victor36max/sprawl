# Sprawl

Sprawl is a multi-agent problem-solving environment where a lead agent decomposes hard, open-ended problems across diverse coding-agent harnesses working in isolated workspaces.

## Language

### Actors, Roles & Structure

**Run**:
A single problem-solving session for a user prompt, persisted with its **Agent Tree**, **Chat**, **Channels**, **Branches**, and **Deliverables**.
_Avoid_: Job, task, execution

**Lead**:
The mandatory root **Agent** (`a0`) that frames the problem, spawns and coordinates child **Agents**, judges and verifies their work, and talks directly with the user.
_Avoid_: Orchestrator, coordinator, root agent, supervisor, mayor

**Agent**:
An autonomous AI actor executing inside a **Run**, driven by a configured **Profile** from the **Pool**.
_Avoid_: Worker, node, teammate, subagent, specialist

**Branch**:
An **Agent**'s isolated line of exploration, including its hypothesis, angle, workspace, and any descendant **Agents** beneath it.
_Avoid_: Track, thread, lane

**Cohort**:
A group of sibling **Agents** spawned together by the same parent **Agent** to explore distinct hypotheses in parallel.
_Avoid_: Wave, batch, group

**Depth**:
How many parent-child levels a **Branch** sits below the **Lead** (the **Lead** is depth 0; its direct children are depth 1).
_Avoid_: Tier, level, layer

**Active**:
The number of **Agents** currently executing concurrently against the **Run**'s concurrency limit (`--max-concurrent`).
_Avoid_: Slots, workers busy, load

**Live Agents**:
The non-terminal **Agents** (`queued`, `running`, `sleeping`) currently counted against `--max-agents`; completed, pruned, failed, or cancelled **Branches** immediately free their slots while keeping their history intact.
_Avoid_: Total spawned cap, lifetime nodes

**Explorer**:
The default child **Agent** role that investigates a hypothesis or implements a candidate approach and may spawn deeper sub-**Branches**.
_Avoid_: Worker, subagent, specialist

**Falsifier**:
An on-demand adversarial child **Agent** role dispatched by the **Lead** to stress-test a candidate claim or change with concrete counterevidence or reproduction tests, without spawning further sub-**Branches**.
_Avoid_: Critic, reviewer, red-teamer

**Synthesizer**:
An on-demand child **Agent** role dispatched to combine **Findings** or changes across multiple sibling **Branches** into one coherent output.
_Avoid_: Merger, aggregator

**Diversity Contract**:
The rule requiring sibling **Agents** in a **Cohort** to pursue genuinely distinct hypotheses and angles rather than duplicating each other or repeating prior **Dead Ends**.
_Avoid_: Dedup rule, uniqueness check

### Harnesses & Workspaces

**Harness**:
An external coding-agent CLI tool that Sprawl launches and drives (for example `pi`, `agy`, `claude`, `codex`, or `opencode`).
_Avoid_: Driver, adapter, backend, engine (in user-facing surfaces)

**Profile**:
A named configuration pairing a **Harness** with optional model, thinking or effort level, and arguments.
_Avoid_: Preset, variant, config entry

**Pool**:
The active set of **Profiles** available to a **Run** for rotating diverse **Agents** across **Cohorts**.
_Avoid_: Roster, fleet, cluster

**Worktree**:
A workspace isolation mode where each **Branch** gets its own detached Git working tree branched from the repository's base commit.
_Avoid_: Clone, checkout

**Sandbox**:
A workspace isolation mode for non-Git directories where each **Branch** gets its own isolated directory copy alongside a shared run folder.
_Avoid_: Temp dir, container

**Shared**:
A workspace mode where all **Agents** in a **Run** operate directly on the same working directory.
_Avoid_: In-place, direct, non-isolated

### Communication & Observability

**Chat**:
The continuous conversation thread between the user and the **Lead**, containing user messages, **Lead** **Replies**, inline swarm milestones, and **Deliverable** cards.
_Avoid_: Main channel, root log, console

**Channel**:
An agent-to-agent message feed scoped to a **Cohort** or shared across the **Run** (**Findings**, **Dead Ends**, or global broadcasts).
_Avoid_: Board, room, bus

**Finding**:
A verified discovery, measurement, or completed **Branch** summary shared across the **Run** so other **Agents** and the **Lead** can build on it.
_Avoid_: Note, record, broadcast

**Dead End**:
A refuted hypothesis or pruned **Branch** recorded with its root cause, evidence, and reopening condition so later **Agents** do not repeat wasted work.
_Avoid_: Conflict, failure log, anti-pheromone

**Stream**:
A single **Agent**'s live execution trace—its reasoning text and tool calls—viewed on demand rather than mixed into **Chat**.
_Avoid_: Raw log, stdout, transcript

**Branch Fold**:
A compact outcome summary automatically generated when a child **Branch** completes, preserving its key results and workspace changes without carrying its raw conversation noise upward.
_Avoid_: Rollup, summary card

### Intervention, Outcomes & Interface

**Steer**:
Guidance sent by the user to redirect a busy **Agent** without cancelling its current turn.
_Avoid_: Nudge, inject, prompt

**Interrupt**:
A user action that halts the **Lead**'s in-flight turn immediately so the user can redirect it, while leaving active child **Agents** running for the **Lead** to keep or prune.
_Avoid_: Abort, kill, cancel

**Stop All**:
A user action that halts the **Lead** and every active child **Agent** immediately while keeping the **Run** and **Chat** open for a fresh direction.
_Avoid_: Hard reset, nuke, terminate run

**Follow-up**:
A subsequent user message sent in **Chat** after a **Deliverable** to refine, question, or pivot within the same **Run**.
_Avoid_: New run, continuation, reply

**Stall**:
An alert triggered when an **Agent** stops making progress or goes silent beyond its expected budget.
_Avoid_: Filter · Stall, hang, watchdog trip

**Reply**:
A conversational message from the **Lead** in **Chat**—such as an answer, status update, or clarifying question—that does not promote files or publish a milestone.
_Avoid_: Proposal, result, summary

**Deliverable**:
A verified milestone produced by the **Lead** containing a final answer, promoted workspace changes or artifacts, and a **Report**, surfaced inline in **Chat** and in the **Result** view.
_Avoid_: Proposal, winner, submission

**Report**:
The persisted Markdown summary (`SPRAWL_REPORT.md`) written for a **Run**'s **Deliverable**, capturing the answer, **Findings**, **Dead Ends**, and **Agent Tree**.
_Avoid_: Log dump, export sheet

**Launcher**:
The start screen opened by `sprawl` for entering a prompt, configuring a **Run**, or opening recent **Runs**.
_Avoid_: Exposure Record Launcher, home screen, splash

**Agent Tree**:
The hierarchical left-hand view displaying the **Lead** and all spawned **Branches**, their roles, status, and elapsed time.
_Avoid_: Lineage, Load Hatch, graph

**Status**:
The current execution state of an **Agent** (`queued`, `running`, `sleeping`, `done`, `pruned`, `failed`).
_Avoid_: Glyphs, load hatch, exposure state
