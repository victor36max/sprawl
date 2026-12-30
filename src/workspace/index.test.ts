import { describe, expect, it } from 'vitest'
import * as workspace from '@/workspace/index'

describe('workspace public barrel', () => {
  it('exports detection, workspace manager, report renderer, and promotion APIs', () => {
    expect(typeof workspace.detectWorkspace).toBe('function')
    expect(typeof workspace.createWorkspaceManager).toBe('function')
    expect(typeof workspace.renderSprawlReport).toBe('function')
    expect(typeof workspace.writeSprawlReport).toBe('function')
    expect(typeof workspace.renderAgentTree).toBe('function')
    expect(typeof workspace.promoteRepoResult).toBe('function')
    expect(typeof workspace.promoteSharedResult).toBe('function')
    expect(typeof workspace.promoteNonRepoResult).toBe('function')
    expect(typeof workspace.promoteResult).toBe('function')
    expect(workspace.REQUESTED_WORKSPACE_MODES).toEqual(['auto', 'worktree', 'shared', 'sandbox'])
    expect(workspace.RESOLVED_WORKSPACE_MODES).toEqual(['worktree', 'shared', 'sandbox'])
    expect(typeof workspace.assertSafeIdentifier).toBe('function')
    expect(workspace.REPORT_FILENAME).toBe('SPRAWL_REPORT.md')
    expect(workspace.WINNER_PATCH_FILENAME).toBe('winner.patch')
  })
})
