// Data only. Importing the catalog doesn't open SQLite, load the TUI or start playback.
import type { AutoDetectHarnessKind } from '@/config'
import type { AgentSpecialization, AgentStatus } from '@/store'

function spawn(
  at: number,
  id: string,
  harness: AutoDetectHarnessKind,
  hypothesis: string,
  specialization: AgentSpecialization | null = id === 'a0' ? null : 'explorer',
) {
  return { kind: 'spawn', at, id, harness, hypothesis, specialization } as const
}

// Cumulative token counts keep a later frame stable when adding intermediate activity.
function work(at: number, id: string, tokens: number, status: AgentStatus = 'running') {
  return { kind: 'work', at, id, tokens, status } as const
}

function finding(at: number, id: string, to: readonly string[], body: string) {
  return { kind: 'finding', at, id, to, body } as const
}

export type DemoEvent = ReturnType<typeof spawn | typeof work | typeof finding>

// Events and snapshots use seconds since the simulated Run began.
// durationMs is how long to hold the rendered screen during playback.
function frame(
  id: string,
  elapsedSeconds: number,
  durationMs: number,
  events: readonly DemoEvent[],
) {
  return { id, elapsedSeconds, durationMs, events } as const
}

export interface Scenario {
  readonly id: string
  readonly title: string
  readonly question: string
  readonly runId: string
  readonly frames: readonly ReturnType<typeof frame>[]
}

const checkout: Scenario = {
  id: 'checkout',
  title: 'Checkout investigation',
  question: 'Why did one checkout charge order 42 twice during regional failover?',
  runId: 'demo-order-42',
  frames: [
    frame('question', 206, 2000, [
      spawn(0, 'a0', 'agy', 'Lead'),
      spawn(12, 'a1', 'codex', 'Checkout'),
      spawn(13, 'a2', 'claude', 'Worker'),
      spawn(14, 'a3', 'grok', 'Failover'),
      spawn(68, 'a1.1', 'pi', 'Clicks'),
      spawn(69, 'a1.2', 'agy', 'API'),
      work(171, 'a1.1', 3992, 'completed'),
      work(185, 'a1.2', 5875, 'completed'),
      work(188, 'a3', 7840),
      work(192, 'a2', 9330),
      work(201, 'a0', 14820),
      work(203, 'a1', 11250),
      finding(
        204,
        'a1',
        ['a2', 'a3'],
        'One POST /checkout. One job. Why was order 42 charged twice?',
      ),
    ]),
    frame('challenge', 228, 1000, [
      work(210, 'a1', 11780, 'completed'),
      spawn(218, 'a4', 'pi', 'Race', 'falsifier'),
      work(223, 'a0', 16280),
      work(226, 'a2', 12012),
    ]),
    frame('retry', 250, 2000, [
      work(239, 'a4', 1840),
      work(243, 'a3', 11320),
      work(247, 'a2', 15540),
      finding(
        248,
        'a2',
        ['a4'],
        'I added a paid flag. Replaying job 7 now skips the second charge.',
      ),
    ]),
    frame('branch', 273, 1000, [
      spawn(258, 'a2.1', 'grok', 'Crash'),
      spawn(259, 'a2.2', 'codex', 'Queue'),
      work(260, 'a2', 17082, 'sleeping'),
      work(268, 'a0', 21100),
      work(271, 'a4', 5900),
    ]),
    frame('keys', 300, 2500, [
      spawn(275, 'a2.1.1', 'pi', 'ACK'),
      work(276, 'a2.1', 2963, 'sleeping'),
      work(296, 'a2.1.1', 2964, 'completed'),
      work(296, 'a2.2', 2012),
      work(296, 'a2.1', 4012),
      work(296, 'a3', 16460),
      finding(
        298,
        'a3',
        ['a4'],
        'US failed over to EU. Job 7 sent two keys to the bank, us-7 and eu-7.',
      ),
    ]),
    frame('replay', 305, 1500, [
      spawn(301, 'a3.1', 'pi', 'Keys'),
      spawn(302, 'a3.2', 'agy', 'Lag'),
      work(304, 'a3', 18350, 'sleeping'),
    ]),
    frame('crash', 356, 3500, [
      work(314, 'a3.2', 8051, 'completed'),
      work(316, 'a3.1', 3900),
      work(319, 'a4', 10120),
      work(329, 'a2.1', 6014),
      work(340, 'a2', 19740),
      work(341, 'a0', 27340),
      spawn(345, 'a5', 'opencode', 'ID', 'synthesizer'),
      work(353, 'a4', 14700),
      finding(
        354,
        'a4',
        ['a2', 'a5'],
        'I killed the US worker after the charge but before it saved your flag. EU replayed job 7, saw unpaid and charged again.',
      ),
    ]),
    frame('synthesize', 372, 1500, [
      work(361, 'a2.2', 5020),
      work(363, 'a3', 19300),
      work(367, 'a3.1', 10830),
      work(368, 'a5', 2990),
      work(370, 'a2', 23120),
    ]),
    frame('payment', 384, 2500, [
      work(376, 'a2.1', 9710),
      work(379, 'a5', 6980),
      finding(
        381,
        'a5',
        ['lead'],
        'Both regions now use payment ID pay_42 as the idempotency key.',
      ),
      work(383, 'a0', 32100),
    ]),
    frame('verify', 402, 3500, [
      work(386, 'a2', 25600, 'sleeping'),
      work(389, 'a3', 20809, 'sleeping'),
      work(394, 'a4', 16791),
      work(396, 'a2.1', 11498),
      work(397, 'a3.1', 14551),
      work(399, 'a2.2', 7034),
      finding(
        399,
        'a0',
        ['all'],
        'I reran the crash at failover. Both calls returned ch_18. One charge.',
      ),
      work(400, 'a5', 7981),
      work(401, 'a0', 36490),
    ]),
  ],
}

const latency: Scenario = {
  id: 'latency',
  title: 'Latency investigation',
  question: 'Why does the orders page take 920 ms at p99?',
  runId: 'demo-orders-p99',
  frames: [
    frame('trace', 35, 2500, [
      spawn(0, 'a0', 'codex', 'Lead'),
      spawn(4, 'a1', 'pi', 'Trace'),
      spawn(5, 'a2', 'claude', 'Cache'),
      work(30, 'a0', 2740),
      work(31, 'a2', 1810),
      work(32, 'a1', 2960),
      finding(
        33,
        'a1',
        ['a2'],
        'Orders p99 is 920 ms. One page of 100 orders makes 101 SQL queries.',
      ),
    ]),
    frame('cache', 61, 2000, [
      spawn(40, 'a3', 'grok', 'Cold', 'falsifier'),
      work(47, 'a1', 4300, 'completed'),
      work(55, 'a0', 5200),
      work(57, 'a2', 5100),
      finding(59, 'a2', ['a3'], 'I cached the customer lookups. Warm p99 fell to 48 ms.'),
    ]),
    frame('miss', 84, 2500, [
      work(76, 'a3', 2980),
      work(77, 'a2', 6460),
      finding(81, 'a3', ['lead'], 'With an empty cache we still hit 101 queries and 914 ms.'),
      work(82, 'a2', 6980, 'pruned'),
      spawn(83, 'a4', 'agy', 'Batch', 'synthesizer'),
    ]),
    frame('batch', 114, 2000, [
      work(97, 'a0', 8840),
      work(107, 'a3', 5980),
      work(109, 'a4', 4800),
      finding(
        111,
        'a4',
        ['lead'],
        'I batched the customer IDs. One query for orders, one for customers.',
      ),
    ]),
    frame('verify', 137, 3000, [
      work(129, 'a4', 6990, 'completed'),
      work(132, 'a3', 7990, 'completed'),
      finding(134, 'a0', ['all'], 'Cold replay passed. Same 100 orders, 2 queries, 52 ms p99.'),
      work(135, 'a0', 12400),
    ]),
  ],
}

export const scenarios: readonly Scenario[] = [checkout, latency]
