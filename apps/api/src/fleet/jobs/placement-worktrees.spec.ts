import { threadCapabilityMisfit, placementThreadOf, THREAD_MISFIT_ORDER, type PlacementThread } from './placement-rules';
import type { RunnerCapabilities } from '../common/protocol';
import { parseCapabilitiesCore } from '../common/capabilities-core';
import { buildProjectThreadInstructions } from '../threads/thread-instructions';

const caps: RunnerCapabilities = {
  nax: { version: '1', protocols: ['native'] }, sandbox: { available: true, probedAt: '2026-01-01' },
  profiles: {}, credentials: [], tools: { git: true, gh: true, glab: false }, executors: ['host'],
  projectThreads: true, threadBackends: { native: ['m1'], acp: [] },
};
const thread: PlacementThread = { kind: 'PROJECT', action: 'SESSION', mode: 'read', enabled: true, backend: { kind: 'native', model: 'm1' } };

describe('PROJECT worktree capabilities', () => {
  it('AC-1: ask without worktrees still requires threadWorktrees', () => {
    expect(threadCapabilityMisfit({ ...thread, mode: 'ask', worktreeCount: 0 }, { ...caps, threadModes: true })).toBe('thread_worktrees');
  });
  it('AC-2: read with an open worktree requires threadWorktrees', () => {
    expect(threadCapabilityMisfit({ ...thread, worktreeCount: 1 }, caps)).toBe('thread_worktrees');
  });
  it.each(['PUBLISH', 'DISCARD'] as const)('AC-3: PROJECT %s requires threadWorktrees even with threadWrite', action => {
    expect(threadCapabilityMisfit({ ...thread, action }, { ...caps, threadWrite: true })).toBe('thread_worktrees');
  });
  it('AC-4: thread_modes wins before thread_worktrees at the same rank', () => {
    expect(threadCapabilityMisfit({ ...thread, mode: 'ask' }, caps)).toBe('thread_modes');
    expect(THREAD_MISFIT_ORDER['thread_worktrees']).toBe(THREAD_MISFIT_ORDER.thread_modes);
  });
  it('AC-5: a legacy read session preserves scope, backend, image and success results', () => {
    expect(threadCapabilityMisfit(thread, { ...caps, projectThreads: undefined })).toBe('project_threads');
    expect(threadCapabilityMisfit(thread, { ...caps, threadBackends: undefined })).toBe('thread_backend');
    expect(threadCapabilityMisfit({ ...thread, images: true }, caps)).toBe('thread_images');
    expect(threadCapabilityMisfit(thread, caps)).toBeNull();
    // Exercise the new count path while proving zero keeps legacy compatibility.
    expect(placementThreadOf({ threadId: 't', feature: 'f', action: 'SESSION', backend: thread.backend, instructions: '', skills: [], resume: false, initialMessage: null, kind: 'PROJECT', worktrees: [] }, true).worktreeCount).toBe(0);
  });
  it('AC-9: parses only the literal true and drops other threadWorktrees values', () => {
    expect(parseCapabilitiesCore({ ...caps, threadWorktrees: true })).toHaveProperty('threadWorktrees', true);
    for (const value of ['yes', false, 1, null]) expect(parseCapabilitiesCore({ ...caps, threadWorktrees: value })).not.toHaveProperty('threadWorktrees');
  });
  it('AC-14: PROJECT instructions list worktree paths and the open tool', () => {
    const text = buildProjectThreadInstructions({ project: 'p', skills: [], worktrees: [{ owner: 'acme', name: 'app', feature: 'f' }] });
    expect(text).toContain('acme/app on feat/f at worktrees/acme/app');
    expect(text).toContain('koda_open_worktree');
  });
});
