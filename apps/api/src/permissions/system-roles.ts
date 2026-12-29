import type { RoleSeed } from './permissions.types';

/**
 * Permissions P1a: the eleven roles every installation starts with (design §"Seeded system roles").
 *
 * Every role is a system role; `owner` is also locked, which makes the seeder restore its entries on
 * every bootstrap. An unlocked system role keeps whatever permissions an admin has edited into it.
 *
 * The seeded `agent` role deliberately leaves out the design's `mcp.access`: that key is implicit —
 * every authenticated principal holds it and no role can grant or remove it.
 *
 * The six non-admin project roles exclude `project.ci-token.read` and `invite.read` explicitly: both
 * are project secrets, so `*.read` must not reach them and only `project-admin` holds them (through
 * `*`). The seeder writes these entries when it creates a role; it never rewrites an unlocked role
 * that already exists, so an existing installation keeps its stored list until it is reset.
 */
export const SYSTEM_ROLES: readonly RoleSeed[] = [
  {
    key: 'owner',
    name: 'Owner',
    scope: 'GLOBAL',
    locked: true,
    permissions: ['*'],
  },
  {
    key: 'admin',
    name: 'Admin',
    scope: 'GLOBAL',
    permissions: ['*', '!role.binding.owner'],
  },
  {
    key: 'member',
    name: 'Member',
    scope: 'GLOBAL',
    permissions: [
      'agent.read',
      'thread.workspace.read.own',
      'thread.workspace.create',
      // thread-images US-003: a member's workspace thread sends through
      // `thread.workspace.message.send.own`, which expands only over ownable keys, so the upload key
      // has to be named — an upload row has no owner to compare.
      'thread.workspace.image.upload',
      'thread.workspace.message.send.own',
      'thread.workspace.archive.own',
      // mock-workspace-threads: global keys, necessary and never sufficient — each use also requires owning the thread.
      'mock.workspace.read',
      'mock.workspace.create',
      'mock.workspace.comment',
      'mock.workspace.manage',
    ],
  },
  {
    key: 'agent',
    name: 'Agent',
    scope: 'GLOBAL',
    permissions: ['agent.read'],
  },
  {
    key: 'project-admin',
    name: 'Project Admin',
    scope: 'PROJECT',
    permissions: ['*', 'approval.decide', 'approval.policy.manage'],
  },
  {
    key: 'developer',
    name: 'Developer',
    scope: 'PROJECT',
    permissions: [
      '*.read',
      'ticket.create',
      'ticket.update',
      'ticket.assign',
      'ticket.transition.*',
      'ticket.label.*',
      'ticket.link.add',
      'ticket.link.remove.own',
      'ticket.watch.*',
      'comment.create',
      'comment.update.own',
      'comment.delete.own',
      'label.create',
      'label.update',
      'agent.pickup',
      'fleet.job.*',
      'fleet.flow.create',
      'fleet.flow.stop',
      'fleet.flow.start',
      'fleet.thread.preapprove',
      'fleet.flow.answer',
      'fleet.mission.create',
      'fleet.mission.start',
      'fleet.mission.extend',
      'fleet.mission.steer',
      'fleet.mission.answer',
      // Schedule edits stay owner-or-admin (P1d ruling): a developer administers only its own
      // schedules; `project-admin` holds the any-row keys through `*`.
      'fleet.schedule.read',
      'fleet.schedule.create',
      'fleet.schedule.update.own',
      'fleet.schedule.delete.own',
      'fleet.repo.drift.check',
      'fleet.ticket-job.*',
      'approval.decide@fleet.job.shell.escalate',
      'fleet.knowledge.repo.reindex',
      'thread.create',
      'thread.mode.ask',
      'thread.*.own',
      // thread-images US-003: `thread.*.own` expands only over ownable keys, and an upload has no owner
      // row to compare, so the project upload key is named here (spec §"API: upload").
      'thread.image.upload',
      // mocks-core: a mock row has no owner to compare when it is created. `mock.read` comes with `*.read`.
      'mock.create',
      // mock-comments: comments are not ownable keys either, so `thread.*.own` cannot reach this one.
      'mock.comment',
      // mock-approval-manage: own mocks only. `thread.*.own` covers `thread.` keys, so these are named here.
      'mock.approve.own',
      'mock.manage.own',
      'kb.document.add',
      'kb.document.delete.own',
      'kb.search',
      'memory.create',
      'memory.extract',
      'memory.decision.record',
      'memory.decision.retire',
      'memory.update.own',
      'codeintel.*',
      'context.*',
      '!project.ci-token.read',
      '!invite.read',
    ],
  },
  {
    key: 'reviewer',
    name: 'Reviewer',
    scope: 'PROJECT',
    permissions: [
      '*.read',
      'comment.create',
      'comment.update.own',
      'comment.delete.own',
      'ticket.transition.verify-fix.*',
      'ticket.transition.close',
      'agent.pickup',
      'approval.decide',
      '!project.ci-token.read',
      '!invite.read',
    ],
  },
  {
    key: 'verifier',
    name: 'Verifier',
    scope: 'PROJECT',
    permissions: [
      '*.read',
      'comment.create',
      'comment.update.own',
      'comment.delete.own',
      'ticket.transition.verify',
      'ticket.transition.verify-fix.*',
      'agent.pickup',
      '!project.ci-token.read',
      '!invite.read',
    ],
  },
  {
    key: 'triager',
    name: 'Triager',
    scope: 'PROJECT',
    permissions: [
      '*.read',
      'comment.create',
      'comment.update.own',
      'comment.delete.own',
      'ticket.update',
      'ticket.assign',
      'ticket.transition.verify',
      'ticket.transition.reject',
      'ticket.label.*',
      'label.create',
      'agent.pickup',
      '!project.ci-token.read',
      '!invite.read',
    ],
  },
  {
    key: 'approver',
    name: 'Approver',
    scope: 'PROJECT',
    permissions: ['*.read', 'approval.decide', '!project.ci-token.read', '!invite.read'],
  },
  {
    key: 'viewer',
    name: 'Viewer',
    scope: 'PROJECT',
    permissions: [
      '*.read',
      'comment.create',
      'comment.update.own',
      'comment.delete.own',
      'ticket.watch.*',
      '!project.ci-token.read',
      '!invite.read',
    ],
  },
];
