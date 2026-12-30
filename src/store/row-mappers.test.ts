import { describe, expect, it } from 'vitest'
import {
  mapAgentRow,
  mapChannelRow,
  mapEventRow,
  mapMessageReadRow,
  mapMessageRow,
  mapProposalRow,
  mapRunRow,
} from '@/store/row-mappers'
import { StoreError } from '@/store/types'

describe('SQLite row mappers', () => {
  it('maps valid rows cleanly and rejects corrupt column types, enums, and JSON', () => {
    const ts = '2026-12-30T10:00:00.000Z'

    expect(
      mapRunRow({
        id: 'r1',
        prompt: 'optimize',
        mode: 'repo',
        root_path: '/repo',
        base_commit: 'abc123',
        status: 'running',
        branch_factor: 3,
        max_depth: 3,
        max_agents: 20,
        max_concurrent: 6,
        verify_cmd: 'npm test',
        verify_mode: 'pass-fail',
        verify_direction: null,
        target_score: null,
        winner_proposal_id: null,
        config_json: '{"pool":["agy"]}',
        created_at: ts,
        updated_at: ts,
      }).config,
    ).toEqual({ pool: ['agy'] })

    expect(() =>
      mapRunRow({
        id: 123,
        prompt: 'x',
        mode: 'repo',
        root_path: '/',
        base_commit: null,
        status: 'running',
        branch_factor: 3,
        max_depth: 3,
        max_agents: 20,
        max_concurrent: 6,
        verify_cmd: null,
        verify_mode: null,
        verify_direction: null,
        target_score: null,
        winner_proposal_id: null,
        config_json: '{}',
        created_at: ts,
        updated_at: ts,
      }),
    ).toThrow(StoreError)

    expect(() =>
      mapRunRow({
        id: 'r1',
        prompt: 'x',
        mode: 'invalid-mode',
        root_path: '/',
        base_commit: null,
        status: 'running',
        branch_factor: 3,
        max_depth: 3,
        max_agents: 20,
        max_concurrent: 6,
        verify_cmd: null,
        verify_mode: null,
        verify_direction: null,
        target_score: null,
        winner_proposal_id: null,
        config_json: '{}',
        created_at: ts,
        updated_at: ts,
      }),
    ).toThrow(StoreError)

    expect(() =>
      mapRunRow({
        id: 'r1',
        prompt: 'x',
        mode: 'repo',
        root_path: '/',
        base_commit: null,
        status: 'running',
        branch_factor: 3,
        max_depth: 3,
        max_agents: 20,
        max_concurrent: 6,
        verify_cmd: null,
        verify_mode: 'bogus',
        verify_direction: null,
        target_score: null,
        winner_proposal_id: null,
        config_json: '{}',
        created_at: ts,
        updated_at: ts,
      }),
    ).toThrow(StoreError)

    expect(() =>
      mapRunRow({
        id: 'r1',
        prompt: 'x',
        mode: 'repo',
        root_path: '/',
        base_commit: null,
        status: 'running',
        branch_factor: 3,
        max_depth: 3,
        max_agents: 20,
        max_concurrent: 6,
        verify_cmd: null,
        verify_mode: null,
        verify_direction: null,
        target_score: null,
        winner_proposal_id: null,
        config_json: '[1,2,3]',
        created_at: ts,
        updated_at: ts,
      }),
    ).toThrow(StoreError)

    expect(() =>
      mapRunRow({
        id: 'r1',
        prompt: 'x',
        mode: 'repo',
        root_path: '/',
        base_commit: null,
        status: 'running',
        branch_factor: 3,
        max_depth: 3,
        max_agents: 20,
        max_concurrent: 6,
        verify_cmd: null,
        verify_mode: null,
        verify_direction: null,
        target_score: null,
        winner_proposal_id: null,
        config_json: '{bad json',
        created_at: ts,
        updated_at: ts,
      }),
    ).toThrow(StoreError)

    expect(
      mapAgentRow({
        id: 'a1',
        run_id: 'r1',
        parent_id: null,
        depth: 0,
        role: 'worker',
        hypothesis: 'h',
        angle: 'a',
        profile_name: 'agy-high',
        harness: 'agy',
        model: 'gemini',
        status: 'queued',
        cli_session_id: null,
        workspace_path: '/w',
        scoped_channel_id: null,
        turn_count: 0,
        tokens_in: 0,
        tokens_out: 0,
        cost_usd: 0,
        last_activity_at: ts,
        created_at: ts,
        updated_at: ts,
      }).id,
    ).toBe('a1')

    expect(
      mapChannelRow({
        id: 'c1',
        run_id: 'r1',
        kind: 'findings',
        name: '#findings',
        owner_agent_id: null,
        created_at: ts,
      }).kind,
    ).toBe('findings')

    expect(
      mapMessageRow({
        id: 1,
        run_id: 'r1',
        channel_id: 'c1',
        sender_agent_id: null,
        sender_label: 'human',
        body: 'hello',
        metadata_json: null,
        created_at: ts,
      }).metadata,
    ).toBeNull()

    expect(
      mapMessageReadRow({
        agent_id: 'a1',
        channel_id: 'c1',
        last_read_message_id: 5,
      }).lastReadMessageId,
    ).toBe(5)

    expect(() =>
      mapProposalRow({
        id: 'p1',
        run_id: 'r1',
        agent_id: 'a1',
        summary: 'fix',
        artifacts_json: '[123]',
        verifier_exit_code: null,
        verifier_score: null,
        verifier_output: null,
        critic_agent_id: null,
        critic_verdict: null,
        critic_feedback: null,
        human_decision: null,
        created_at: ts,
        updated_at: ts,
      }),
    ).toThrow(StoreError)

    expect(() =>
      mapProposalRow({
        id: 'p1',
        run_id: 'r1',
        agent_id: 'a1',
        summary: 'fix',
        artifacts_json: '{bad',
        verifier_exit_code: null,
        verifier_score: null,
        verifier_output: null,
        critic_agent_id: null,
        critic_verdict: null,
        critic_feedback: null,
        human_decision: null,
        created_at: ts,
        updated_at: ts,
      }),
    ).toThrow(StoreError)

    expect(
      mapEventRow({
        id: 1,
        run_id: 'r1',
        agent_id: null,
        kind: 'run_started',
        payload_json: '{"ok":true}',
        created_at: ts,
      }).payload,
    ).toEqual({ ok: true })
  })
})
