import type { ThreadScope } from '../threads/domain/chat-thread.domain';
import type { MockRecord, MockRepository } from './mock.repository';

/**
 * mock-workspace-threads: the door a mock is reached through. A workspace thread is stored under its creator's home
 * project, so a mock's `projectId` says nothing about who may see it: the kind and creator of its thread do.
 */
export type MockScope = { kind: 'project'; projectId: string } | { kind: 'workspace'; userId: string };

/** For what only a project has: approval, target repositories, the project list. */
export type ProjectMockScope = Extract<MockScope, { kind: 'project' }>;

export type MockAction = 'read' | 'create' | 'comment' | 'manage';
export type MockKey = `mock.${MockAction}` | `mock.workspace.${MockAction}`;

export const projectMockScope = (projectId: string): ProjectMockScope => ({ kind: 'project', projectId });

/** The permission key of an action through this door, which its audit entry is recorded under too. */
export function mockKey(scope: Pick<MockScope, 'kind'>, action: MockAction): MockKey {
  return scope.kind === 'project' ? `mock.${action}` : `mock.workspace.${action}`;
}

/** The project whose audit log shows a change. A workspace mock is in none: its change shows in no project's log. */
export function auditProjectId(scope: MockScope, mock: Pick<MockRecord, 'projectId'>): string | null {
  return scope.kind === 'project' ? mock.projectId : null;
}

/**
 * How an audit summary names a mock. The slug is made from the title, and a workspace mock's summary is read by whoever
 * reads the global log, so there it is the id.
 */
export function auditName(scope: MockScope, mock: Pick<MockRecord, 'id' | 'slug'>): string {
  return scope.kind === 'project' ? mock.slug : mock.id;
}

/** The thread read rule of this door. */
export function threadScopeOf(scope: MockScope): ThreadScope {
  return scope.kind === 'project'
    ? { kind: 'project', projectId: scope.projectId }
    : { kind: 'workspace', userId: scope.userId };
}

/**
 * Whether this door reaches the mock: the project door reaches the mocks of the project's threads that are not
 * workspace threads, and the workspace door those of the workspace threads its user created.
 */
export async function mockInScope(
  rows: Pick<MockRepository, 'findThreadDoor'>,
  scope: MockScope,
  mock: Pick<MockRecord, 'projectId' | 'threadId'>,
): Promise<boolean> {
  if (scope.kind === 'project' && mock.projectId !== scope.projectId) return false;
  const thread = await rows.findThreadDoor(mock.threadId);
  if (!thread) return false;
  return scope.kind === 'project'
    ? thread.kind !== 'WORKSPACE'
    : thread.kind === 'WORKSPACE' && thread.createdById === scope.userId;
}
