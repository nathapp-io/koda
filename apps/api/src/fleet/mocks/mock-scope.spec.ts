import { auditProjectId, mockInScope, mockKey, projectMockScope, threadScopeOf, type MockScope } from './mock-scope';

const PROJECT: MockScope = { kind: 'project', projectId: 'project-1' };
const WORKSPACE: MockScope = { kind: 'workspace', userId: 'user-kl' };
const MOCK = { projectId: 'project-1', threadId: 'thread-1' };

describe('mockKey', () => {
  it.each(['read', 'create', 'comment', 'manage'] as const)('names the %s key of each door', (action) => {
    expect(mockKey(PROJECT, action)).toBe(`mock.${action}`);
    expect(mockKey(WORKSPACE, action)).toBe(`mock.workspace.${action}`);
  });
});

describe('auditProjectId', () => {
  it('is the project of the mock through the project door and nothing through the workspace one', () => {
    expect(auditProjectId(PROJECT, MOCK)).toBe('project-1');
    expect(auditProjectId(WORKSPACE, MOCK)).toBeNull();
  });
});

describe('threadScopeOf', () => {
  it('is the thread scope of the same door, without anything else the caller carried', () => {
    expect(threadScopeOf({ ...PROJECT, slug: 'web' } as MockScope)).toEqual({ kind: 'project', projectId: 'project-1' });
    expect(threadScopeOf(WORKSPACE)).toEqual({ kind: 'workspace', userId: 'user-kl' });
  });

  it('builds the project scope from a project id', () => {
    expect(projectMockScope('project-1')).toEqual(PROJECT);
  });
});

describe('mockInScope', () => {
  const rows = (door: { kind: string; createdById: string } | null) => ({ findThreadDoor: vi.fn(async () => door) });
  const projectThread = { kind: 'PROJECT', createdById: 'user-kl' };
  const repoThread = { kind: 'REPO', createdById: 'user-mei' };
  const workspaceThread = { kind: 'WORKSPACE', createdById: 'user-kl' };

  it.each([
    ['a project thread of the project', PROJECT, projectThread, true],
    ['a repo thread of the project', PROJECT, repoThread, true],
    ['a workspace thread, whoever made it', PROJECT, workspaceThread, false],
    ['the caller\'s own workspace thread', WORKSPACE, workspaceThread, true],
    ['another person\'s workspace thread', { kind: 'workspace', userId: 'user-mei' } as const, workspaceThread, false],
    ['a project thread the caller created', WORKSPACE, projectThread, false],
    ['a thread that is gone', PROJECT, null, false],
  ])('judges %s', async (_name, scope, door, expected) => {
    await expect(mockInScope(rows(door), scope, MOCK)).resolves.toBe(expected);
  });

  it('refuses a mock of another project through the project door', async () => {
    await expect(mockInScope(rows(projectThread), PROJECT, { ...MOCK, projectId: 'project-2' })).resolves.toBe(false);
  });
});
