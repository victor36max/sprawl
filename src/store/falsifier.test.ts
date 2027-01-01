import { describe, expect, it } from 'vitest'
import {
  buildStructuredFalsificationMetadata,
  extractFalsificationVerdict,
  formatFalsificationVerdictTag,
  mergeFalsificationMetadata,
  normalizeFalsifierFindingsMessage,
  parseStructuredFalsificationMetadata,
} from '@/store/falsifier'

describe('store/falsifier', () => {
  describe('extractFalsificationVerdict', () => {
    it('extracts explicit bracketed tags, labeled verdict lines, and leading verdicts', () => {
      expect(extractFalsificationVerdict('[Falsification Verdict: FALSIFIED] Repro failed')).toBe(
        'FALSIFIED',
      )
      expect(
        extractFalsificationVerdict('[falsification verdict: survived] All checks passed'),
      ).toBe('SURVIVED')
      expect(extractFalsificationVerdict('**Verdict:** FALSIFIED\nSee repro.test.ts:14')).toBe(
        'FALSIFIED',
      )
      expect(extractFalsificationVerdict('Happy path survived.\n**Verdict:** FALSIFIED')).toBe(
        'FALSIFIED',
      )
      expect(extractFalsificationVerdict('Happy path falsified.\n**Verdict:** SURVIVED')).toBe(
        'SURVIVED',
      )
      expect(extractFalsificationVerdict('### Verdict: FALSIFIED\nSee repro.test.ts:14')).toBe(
        'FALSIFIED',
      )
      expect(
        extractFalsificationVerdict(
          'Happy path survived.\n### **Falsification Verdict:** FALSIFIED',
        ),
      ).toBe('FALSIFIED')
      expect(extractFalsificationVerdict('## Falsification Verdict: **SURVIVED**')).toBe('SURVIVED')
      expect(extractFalsificationVerdict('- Falsification Verdict: SURVIVED')).toBe('SURVIVED')
      expect(extractFalsificationVerdict('FALSIFIED: null pointer at src/foo.ts:42')).toBe(
        'FALSIFIED',
      )
      expect(extractFalsificationVerdict('SURVIVED — 200 boundary probes passed.')).toBe('SURVIVED')
    })

    it('detects affirmative counterevidence, partial failures, and negated pass/SURVIVED as FALSIFIED', () => {
      expect(
        extractFalsificationVerdict('Found a counterexample via failing repro on empty payload.'),
      ).toBe('FALSIFIED')
      expect(extractFalsificationVerdict('repro.test.ts failed on candidate.ts:1.')).toBe(
        'FALSIFIED',
      )
      expect(
        extractFalsificationVerdict('The candidate patch did not survive boundary testing.'),
      ).toBe('FALSIFIED')
      expect(
        extractFalsificationVerdict('Claim was refuted by primary source docs/spec.md:88.'),
      ).toBe('FALSIFIED')
      expect(extractFalsificationVerdict('Ran 50 tests: 49 tests passed, 1 failed.')).toBe(
        'FALSIFIED',
      )
      expect(extractFalsificationVerdict('10 checks passed, 2 failures.')).toBe('FALSIFIED')
      expect(extractFalsificationVerdict('Not all tests passed.')).toBe('FALSIFIED')
      expect(
        extractFalsificationVerdict('Not all 12 checks passed — empty input threw TypeError.'),
      ).toBe('FALSIFIED')
      expect(extractFalsificationVerdict('Verification suite did not pass on empty payload.')).toBe(
        'FALSIFIED',
      )
      expect(extractFalsificationVerdict('Boundary checks failed to pass on NaN input.')).toBe(
        'FALSIFIED',
      )
      expect(extractFalsificationVerdict('Ran 50 tests: 49/50 tests passed.')).toBe('FALSIFIED')
      expect(extractFalsificationVerdict('Ran 10 checks; passed 8 of 10 checks.')).toBe('FALSIFIED')
    })

    it('never inverts negated pass reports into FALSIFIED', () => {
      expect(extractFalsificationVerdict('Could not be falsified; all 42 tests passed.')).toBe(
        'SURVIVED',
      )
      expect(
        extractFalsificationVerdict('Ran 50 checks; no counterexample / no failing test found.'),
      ).toBe('SURVIVED')
      expect(
        extractFalsificationVerdict(
          'No counterexample or failing repro found after running 50 boundary checks.',
        ),
      ).toBe('SURVIVED')
      expect(
        extractFalsificationVerdict('Executed 200 probes; no regressions or failures observed.'),
      ).toBe('SURVIVED')
      expect(
        extractFalsificationVerdict('Ran bun test and boundary script; all 12 edge cases passed.'),
      ).toBe('SURVIVED')
      expect(
        extractFalsificationVerdict('Executed 30 fuzz probes; claim was not refuted or disproved.'),
      ).toBe('SURVIVED')
      expect(
        extractFalsificationVerdict('Cannot reproduce the bug; 0 tests failed across 100 runs.'),
      ).toBe('SURVIVED')
      expect(extractFalsificationVerdict('Ran 50 tests: 50 passed, 0 failed.')).toBe('SURVIVED')
      expect(extractFalsificationVerdict('Ran 50 tests: 50/50 tests passed.')).toBe('SURVIVED')
    })

    it('returns undefined for inconclusive or ungrounded summaries instead of fabricating SURVIVED', () => {
      expect(extractFalsificationVerdict('Timed out before running checks.')).toBeUndefined()
      expect(
        extractFalsificationVerdict('Unable to reproduce; timed out before running tests.'),
      ).toBeUndefined()
      expect(
        extractFalsificationVerdict('Cannot reproduce failure; missing database fixture.'),
      ).toBeUndefined()
      expect(
        extractFalsificationVerdict('Looks good to me based on reading the diff.'),
      ).toBeUndefined()
      expect(
        extractFalsificationVerdict('Skipped suite due to missing fixture; no failures observed.'),
      ).toBeUndefined()
      expect(
        extractFalsificationVerdict('Timed out before writing repro; no failing tests found.'),
      ).toBeUndefined()
      expect(
        extractFalsificationVerdict(
          'Skipped suite due to missing fixture; no regressions observed.',
        ),
      ).toBeUndefined()
      expect(
        extractFalsificationVerdict('Skipped suite due to missing fixture; no tests failed.'),
      ).toBeUndefined()
      expect(
        extractFalsificationVerdict('Skipped suite due to missing fixture; 0 tests failed.'),
      ).toBeUndefined()
      expect(
        extractFalsificationVerdict('Skipped suite due to missing fixture; 0 tests passed.'),
      ).toBeUndefined()
      expect(
        extractFalsificationVerdict('Skipped suite due to missing fixture; no tests passed.'),
      ).toBeUndefined()
      expect(
        extractFalsificationVerdict('No counterexample / no failing test found.'),
      ).toBeUndefined()
      expect(extractFalsificationVerdict('Not falsified.')).toBeUndefined()
      expect(extractFalsificationVerdict('Still investigating auth token expiry.')).toBeUndefined()
    })

    it('fails safe to FALSIFIED when both standalone words or counterevidence appear affirmatively', () => {
      expect(
        extractFalsificationVerdict('First attempt SURVIVED, second fuzz run FALSIFIED.'),
      ).toBe('FALSIFIED')
      expect(
        extractFalsificationVerdict('Survived initial check, then FALSIFIED on fuzzing.'),
      ).toBe('FALSIFIED')
      expect(
        extractFalsificationVerdict(
          'Candidate FALSIFIED on empty input though happy-path SURVIVED.',
        ),
      ).toBe('FALSIFIED')
      expect(
        extractFalsificationVerdict(
          'Happy path survived, but repro.test.ts failed on empty input.',
        ),
      ).toBe('FALSIFIED')
    })
  })

  describe('normalizeFalsifierFindingsMessage', () => {
    it('prepends [Falsification Verdict: ...] and attaches metadata when absent', () => {
      const normalized = normalizeFalsifierFindingsMessage({
        body: 'Verdict: FALSIFIED — repro.test.ts failed on src/auth.ts:88.',
        metadata: { wakeTargets: ['a0'] },
      })

      expect(normalized.verdict).toBe('FALSIFIED')
      expect(normalized.body).toBe(
        '[Falsification Verdict: FALSIFIED] Verdict: FALSIFIED — repro.test.ts failed on src/auth.ts:88.',
      )
      expect(normalized.metadata).toEqual({
        wakeTargets: ['a0'],
        specialization: 'falsifier',
        falsificationVerdict: 'FALSIFIED',
      })
    })

    it('uses a newline separator for multi-line bodies without an explicit tag', () => {
      const normalized = normalizeFalsifierFindingsMessage({
        body: 'Ran 42 adversarial tests; all 42 tests passed.\nSee logs/check.txt.',
        metadata: null,
      })

      expect(normalized.verdict).toBe('SURVIVED')
      expect(normalized.body).toBe(
        `${formatFalsificationVerdictTag('SURVIVED')}\nRan 42 adversarial tests; all 42 tests passed.\nSee logs/check.txt.`,
      )
      expect(normalized.metadata).toEqual({
        specialization: 'falsifier',
        falsificationVerdict: 'SURVIVED',
      })
    })

    it('preserves and canonicalizes an existing explicit tag without duplicating it', () => {
      const normalized = normalizeFalsifierFindingsMessage({
        body: '[falsification verdict: survived] Executed 200 probes; 0 failures.',
        metadata: null,
      })

      expect(normalized.verdict).toBe('SURVIVED')
      expect(normalized.body).toBe(
        '[Falsification Verdict: SURVIVED] Executed 200 probes; 0 failures.',
      )
      expect(normalized.metadata).toEqual({
        specialization: 'falsifier',
        falsificationVerdict: 'SURVIVED',
      })
    })

    it('attaches specialization without fabricating SURVIVED on inconclusive reports', () => {
      const normalized = normalizeFalsifierFindingsMessage({
        body: 'Timed out before running checks.',
        metadata: { source: 'mcp' },
      })

      expect(normalized.verdict).toBeUndefined()
      expect(normalized.body).toBe('Timed out before running checks.')
      expect(normalized.metadata).toEqual({
        source: 'mcp',
        specialization: 'falsifier',
      })
      expect('falsificationVerdict' in normalized.metadata).toBe(false)
    })

    it('prefers structured metadata.falsification verdict over regex heuristics including INCONCLUSIVE', () => {
      // Structured FALSIFIED overrides free-text that looks like SURVIVED
      expect(
        extractFalsificationVerdict('All 50 tests passed on mock fixture.', {
          falsification: {
            verdict: 'FALSIFIED',
            repro_command: 'bun test src/auth.repro.test.ts',
            evidence: 'AssertionError on expired JWT refresh',
          },
        }),
      ).toBe('FALSIFIED')

      // Structured INCONCLUSIVE prevents regex from misclassifying as SURVIVED or FALSIFIED
      expect(
        extractFalsificationVerdict('All 10 local tests passed, staging DB unreachable.', {
          falsification: {
            verdict: 'INCONCLUSIVE',
            evidence: 'Staging credential unavailable in sandbox',
          },
        }),
      ).toBe('INCONCLUSIVE')

      // Structured SURVIVED overrides ambiguous prose
      expect(
        extractFalsificationVerdict('Looks fine after checking logs.', {
          falsification: {
            verdict: 'SURVIVED',
            repro_command: 'bun test --repeat=50',
            evidence: '50/50 runs green',
          },
        }),
      ).toBe('SURVIVED')

      const built = buildStructuredFalsificationMetadata({
        verdict: 'FALSIFIED',
        reproCommand: 'bun test repro.test.ts',
        evidence: 'Crash at parser.ts:91',
      })
      expect(built).toEqual({
        verdict: 'FALSIFIED',
        repro_command: 'bun test repro.test.ts',
        evidence: 'Crash at parser.ts:91',
      })
      const merged = mergeFalsificationMetadata({ wakeTargets: ['a0'] }, built)
      expect(parseStructuredFalsificationMetadata(merged)).toEqual(built)

      const normalized = normalizeFalsifierFindingsMessage({
        body: 'All local tests passed, but staging check failed to connect.',
        metadata: merged,
      })
      expect(normalized.verdict).toBe('FALSIFIED')
      expect(normalized.body).toMatch(/^\[Falsification Verdict: FALSIFIED\] /)
      expect(normalized.metadata).toMatchObject({
        specialization: 'falsifier',
        falsificationVerdict: 'FALSIFIED',
        falsification: built,
      })
    })
  })
})
