import { readFileSync } from 'fs';
import { join } from 'path';
import {
  CREDENTIAL_KEYS,
  findCatalogEntry,
  IMPLICIT_KEYS,
  NON_APPROVABLE_KEYS,
  OWNABLE_KEYS,
  PERMISSION_CATALOG,
  PENDING_SURFACE_KEYS,
  PUBLIC_KEYS,
  READ_ACTION_KEYS,
  ROLE_GRANT_KEYS,
  SPEND_AND_ACCOUNT_WRITE_KEYS,
  TEST_HOOK_KEYS,
  type PermissionCatalogEntry,
} from './catalog';
import { SYSTEM_ROLES } from './system-roles';
import { expandEntries } from './entry-matcher';
import { approvableKeys } from '../approvals/approvable-keys';

/**
 * The catalog is derived from `docs/superpowers/specs/2026-10-18-permission-action-inventory.tsv`.
 * This spec re-reads that file and re-derives every entry from the rules in the design
 * (`docs/superpowers/specs/2026-10-18-permission-approval-redesign-design.md` §1, Appendix A), so a
 * rule that only lives in prose — or a hand-copied key/scope that drifts from the TSV — fails here.
 */
type RawScope = 'global' | 'project' | 'runner' | 'system' | 'public' | 'implicit' | 'own';
type CatalogScope = 'global' | 'project' | 'any';
type CatalogAccess = 'role' | 'implicit' | 'public' | 'runner' | 'system';
type CatalogRisk = 'low' | 'medium' | 'high' | 'critical';

const INVENTORY_PATH = join(
  __dirname,
  '../../../../docs/superpowers/specs/2026-10-18-permission-action-inventory.tsv',
);
const OWN_ROW = 'own (see design §1)';

it('AC-14: password change is implicit', () => {
  expect(findCatalogEntry('session.password.change')?.access).toBe('implicit');
});

it('AC-15 (account-2fa US-002): both account 2FA keys are implicit, any-scope permissions', () => {
  for (const key of ['auth.twoFactor.read', 'auth.twoFactor.manage']) {
    expect(IMPLICIT_KEYS.has(key)).toBe(true);
    expect(findCatalogEntry(key)).toMatchObject({
      key,
      access: 'implicit',
      scope: 'any',
      approval: { approvable: false, floor: 'none', default: 'none' },
    });
  }
});

it('US-003 AC-13/14: session.read is an implicit any-scope permission', () => {
  expect(IMPLICIT_KEYS.has('session.read')).toBe(true);
  expect(findCatalogEntry('session.read')).toMatchObject({ key: 'session.read', access: 'implicit', scope: 'any' });
});

it('US-004 AC-13/14: session.revoke is an implicit any-scope permission', () => {
  expect(IMPLICIT_KEYS.has('session.revoke')).toBe(true);
  expect(findCatalogEntry('session.revoke')).toMatchObject({
    key: 'session.revoke',
    access: 'implicit',
    scope: 'any',
    approval: { approvable: false, floor: 'none', default: 'none' },
  });
  // The audit entry the revoke records names the same key, so it must resolve in the catalog.
  expect(findCatalogEntry('session.revoke')?.principals).toEqual(['user', 'agent']);
});

const PUBLIC_KEY_LIST = [
  'session.login',
  'session.refresh',
  'session.password.reset.request',
  'session.password.reset.confirm',
  'auth.register',
  'auth.registration.read',
  'health.read',
  'invite.preview',
  'invite.accept',
  'ci.webhook.ingest',
  'vcs.webhook.ingest',
  // US-005 (auto-review-trigger): the GitHub review webhook intake route.
  'fleet.webhook.ingest',
  // operator-heartbeats-reminders US-002: the anonymous heartbeat ping route.
  'heartbeat.ping.ingest',
];

const IMPLICIT_KEY_LIST = [
  'auth.me.read',
  'auth.me.update',
  'auth.twoFactor.read',
  'auth.twoFactor.manage',
  'auth.passkey.read',
  'auth.passkey.manage',
  'session.read',
  'session.revoke',
  'session.logout',
  'session.password.change',
  'approval.request.cancel',
  'home.read',
  'notification.read',
  'notification.mark-read',
  'notification.preference.read',
  'notification.preference.update',
  'notification.telegram.read',
  'notification.telegram.update',
  'reminder.read',
  'reminder.manage',
  'agent.self.read',
  'assistant.action.read',
  'mcp.access',
];

const OWNABLE_KEY_LIST = [
  'comment.update',
  'comment.delete',
  'ticket.link.remove',
  'memory.update',
  'kb.document.delete',
  'thread.cap.update',
  'thread.plan',
  'thread.run',
  'thread.stop',
  'thread.end-session',
  'thread.answer',
  'thread.archive',
  'thread.publish',
  'thread.discard',
  'thread.message.send',
  'thread.workspace.read',
  'thread.workspace.message.send',
  'thread.workspace.archive',
  'fleet.schedule.update',
  'fleet.schedule.delete',
  // mock-approval-manage: the two mock keys a creator may hold for its own mocks.
  'mock.approve',
  'mock.manage',
];

/** Keys the design adds on top of the TSV (Appendix A), with the scope it gives them. */
const NEW_KEY_SCOPES: Readonly<Record<string, CatalogScope>> = {
  // ticket board: "stop work", the way back from IN_PROGRESS.
  'ticket.transition.stop': 'project',
  'role.read': 'global',
  'role.manage': 'global',
  'role.binding.global': 'global',
  'role.binding.owner': 'global',
  'approval.decide': 'any',
  'approval.request.cancel': 'any',
  'auth.me.update': 'any',
  'auth.twoFactor.read': 'any',
  'auth.twoFactor.manage': 'any',
  'auth.passkey.read': 'any',
  'auth.passkey.manage': 'any',
  'session.read': 'any',
  'session.revoke': 'any',
  'approval.policy.read': 'project',
  'approval.policy.manage': 'any',
  'audit.read': 'global',
  'memory.update': 'any',
  'fleet.job.shell.escalate': 'project',
  'fleet.budget.override': 'any',
  'fleet.repo.fix.unprotected': 'global',
  // missions merge US-002: the repo's mission-merge switch.
  'fleet.repo.mission.merge': 'global',
  // operator-ci-rerun US-002: the repo's automatic CI rerun switch.
  'fleet.repo.ci.rerun': 'global',
  // operator-release-watch US-003: the repo's release-watch switch and the days it waits.
  'fleet.repo.release.watch': 'global',
  // operator-release-watch US-004: managing the environments of the release watch.
  'fleet.environment.read': 'global',
  'fleet.environment.create': 'global',
  'fleet.environment.update': 'global',
  'fleet.environment.delete': 'global',
  'fleet.repo.rules.configure': 'global',
  'runner.image.read': 'any',
  // mock-publish: the runner reads an approved mock.
  'runner.mock.read': 'any',
  'thread.mode.ask': 'project',
  'thread.mode.full': 'project',
  // thread-images US-003: the two image upload keys.
  'thread.image.upload': 'project',
  'thread.workspace.image.upload': 'global',
  // mocks-core: the mock read and write keys.
  'mock.read': 'project',
  'mock.create': 'project',
  // mock-comments: commenting on a mock.
  'mock.comment': 'project',
  // mock-approval-manage: approving a version, and renaming, archiving and deleting a mock.
  'mock.approve': 'project',
  'mock.manage': 'project',
  // mock-workspace-threads: the workspace mock keys.
  'mock.workspace.read': 'global',
  'mock.workspace.create': 'global',
  'mock.workspace.comment': 'global',
  'mock.workspace.manage': 'global',
  // C10 US-003: the GLOBAL provider key writes (the create route ships with US-003).
  'fleet.credential.create': 'global',
  'fleet.credential.update': 'global',
  'fleet.credential.delete': 'global',
  // C10 US-005: the project-scoped provider key management routes (PROJECT and REPO rows).
  'project.credential.read': 'project',
  'project.credential.create': 'project',
  'project.credential.update': 'project',
  'project.credential.delete': 'project',
  // secret-store-core: the secret keys, global and project-scoped.
  'fleet.secret.read': 'global',
  'fleet.secret.create': 'global',
  'fleet.secret.update': 'global',
  'fleet.secret.delete': 'global',
  'project.secret.read': 'project',
  'project.secret.create': 'project',
  'project.secret.update': 'project',
  'project.secret.delete': 'project',
  'project.mcp.connect': 'project',
  'fleet.flow.read': 'project',
  'fleet.flow.create': 'project',
  'fleet.flow.start': 'project',
  'fleet.flow.stop': 'project',
  'fleet.flow.answer': 'project',
  // missions: the keys of a mission, scoped as the flow keys are.
  'fleet.mission.read': 'project',
  'fleet.mission.create': 'project',
  'fleet.mission.start': 'project',
  // missions-limits US-002: changing the limits of a mission.
  'fleet.mission.extend': 'project',
  'fleet.mission.steer': 'project',
  'fleet.mission.answer': 'project',
  'fleet.thread.preapprove': 'project',
  'system.flow.respec': 'any',
  'system.flow.advance': 'any',
  'system.flow.ticket': 'any',
  'system.mission.advance': 'any',
  'system.thread-pr-review.dispatch': 'any',
  // pr-commands-and-review-fixes US-004: the comment-command acceptance seam's system key.
  'system.pr-command.dispatch': 'any',
  'system.thread-waiting.start': 'any',
  // review-1119 US-002: the nightly webhook-delivery and audit purges.
  'system.webhook-delivery.retention': 'any',
  'system.audit.retention': 'any',
  // review-1119 US-003: the nightly settled-approval-request purge.
  'system.approval.retention': 'any',
  // thread-images US-010: the nightly thread-image purge.
  'system.thread-image.retention': 'any',
  // The reconciler and sweep of CI copies of stored secrets.
  'system.secret.ci-sync': 'any',
  // operator-findings US-003: the operator's run over the checks.
  'system.operator.check': 'any',
  // operator-actions US-005: the operator's own actions — the stop of a silent job.
  'system.operator.act': 'any',
  // operator-findings US-004: the operator's reads.
  'fleet.operator.read': 'global',
  // operator-findings US-005: switching one check on or off.
  'fleet.operator.check.update': 'global',
  // operator-ci-rerun US-004: the CI watch over the watched repositories.
  'system.ci.watch': 'any',
  // Release watch bookkeeping is an any-scope system write, never a role grant.
  'system.release.watch': 'any',
  // operator-actions US-011: switching one action on or off.
  'fleet.operator.action.update': 'global',
  // operator-findings US-008: nightly removal of closed findings.
  'system.operator.retention': 'any',
  // account-2fa US-007: the instance-wide security setting's read and write.
  'instance.security.read': 'global',
  'instance.security.update': 'global',
  // US-005 (auto-review-trigger): the GitHub review webhook intake. The value is unused — a non-role
  // key's scope derives to `any` — and the key is listed here so it exists in the catalog beside
  // `vcs.webhook.ingest`, which the inventory carries.
  'fleet.webhook.ingest': 'any',
  // attention-resolved-failures US-005: the dismiss write on a failed job's attention.
  'fleet.job.dismiss': 'project',
  // operator-telegram US-003: a user's own Telegram chat, read and write. Both are implicit, so the
  // declared scope is unused, exactly as for `fleet.webhook.ingest`.
  'notification.telegram.read': 'any',
  'notification.telegram.update': 'any',
  'reminder.read': 'any',
  'reminder.manage': 'any',
  // operator-telegram US-004: the poller that takes a connect code sent to the bot.
  'system.telegram.link': 'any',
  // operator-telegram US-007: the dispatcher of queued Telegram messages.
  'system.telegram.dispatch': 'any',
  // operator-heartbeats-reminders US-002: the heartbeat ping intake, beside `fleet.webhook.ingest`.
  'heartbeat.ping.ingest': 'any',
  // operator-heartbeats-reminders US-003: managing the heartbeats, global for admins only.
  'fleet.heartbeat.read': 'global',
  'fleet.heartbeat.create': 'global',
  'fleet.heartbeat.update': 'global',
  'fleet.heartbeat.token.rotate': 'global',
  'fleet.heartbeat.delete': 'global',
  // operator-heartbeats-reminders US-008: the reminder ticker and the reminder-due subscriber.
  'system.reminder.due': 'any',
  'system.reminder.notify': 'any',
};
const NEW_KEY_LIST = Object.keys(NEW_KEY_SCOPES);

/** Prefixes the design marks as high-risk writes. */
const HIGH_RISK_PREFIXES = [
  'vcs.connection.',
  'vcs.webhook-secret.',
  'webhook.',
  'fleet.repo.',
  'fleet.runner.',
  'fleet.budget.',
  'fleet.enrollment.',
  'fleet.credential.',
  // C10 US-005: project credential writes are high risk for the same reason as the global ones.
  'project.credential.',
  'fleet.secret.',
  'project.secret.',
  'fleet.job.shell.',
  'thread.mode.',
];

/** `[key, catalog_scope]` in file order, with cells holding several keys split on `;`. */
function readInventory(): { keys: string[]; scope: RawScope }[] {
  const lines = readFileSync(INVENTORY_PATH, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '');
  const header = lines[0].split('\t');
  const keyIndex = header.indexOf('proposed_key');
  const scopeIndex = header.indexOf('catalog_scope');

  return lines.slice(1).map((line) => {
    const cells = line.split('\t');
    const raw = cells[scopeIndex];
    return {
      keys: cells[keyIndex]
        .split(';')
        .map((key) => key.trim())
        .filter(Boolean),
      scope: (raw === OWN_ROW ? 'own' : raw) as RawScope,
    };
  });
}

const INVENTORY = readInventory();
const INVENTORY_KEYS = [...new Set(INVENTORY.flatMap((row) => row.keys))];

const SCOPES_BY_KEY = new Map<string, Set<RawScope>>();
for (const row of INVENTORY) {
  for (const key of row.keys) {
    const scopes = SCOPES_BY_KEY.get(key) ?? new Set<RawScope>();
    scopes.add(row.scope);
    SCOPES_BY_KEY.set(key, scopes);
  }
}

function expectedAccess(key: string): CatalogAccess {
  if (key.startsWith('runner.')) return 'runner';
  if (key.startsWith('system.')) return 'system';
  if (PUBLIC_KEY_LIST.includes(key)) return 'public';
  if (IMPLICIT_KEY_LIST.includes(key)) return 'implicit';
  return 'role';
}

function expectedScope(key: string, access: CatalogAccess, ownable: boolean): CatalogScope {
  if (access !== 'role' || ownable) return 'any';
  if (NEW_KEY_SCOPES[key] !== undefined) return NEW_KEY_SCOPES[key];

  const scopes = SCOPES_BY_KEY.get(key) ?? new Set<RawScope>();
  const global = scopes.has('global') || scopes.has('runner');
  const project = scopes.has('project');
  if (scopes.has('own') || (global && project)) return 'any';
  if (project) return 'project';
  if (global) return 'global';
  return 'any';
}

function expectedRisk(key: string): CatalogRisk {
  if (key === 'fleet.thread.preapprove') return 'critical';
  if (
    ['fleet.job.dispatch', 'fleet.job.config.edit', 'fleet.schedule.create', 'user.update'].includes(key)
  ) return 'high';
  if (key === 'fleet.flow.start') return 'critical';
  if (key === 'fleet.mission.start') return 'critical';
  // missions-limits US-002: changing a mission's limits is critical.
  if (key === 'fleet.mission.extend') return 'critical';
  // missions merge US-002: merging into the default branch is critical.
  if (key === 'fleet.repo.mission.merge') return 'critical';
  // operator-ci-rerun US-002: letting koda rerun CI by itself is critical.
  if (key === 'fleet.repo.ci.rerun') return 'critical';
  if (ROLE_GRANT_KEYS.has(key) || key.startsWith('role.') || key.startsWith('approval.policy.')) return 'critical';
  const last = key.slice(key.lastIndexOf('.') + 1);
  if (last === 'read' || READ_ACTION_KEYS.has(key)) return 'low';
  if (CREDENTIAL_KEYS.has(key)) return 'high';
  if (last === 'delete' || last === 'remove') return 'high';
  if (HIGH_RISK_PREFIXES.some((prefix) => key.startsWith(prefix))) return 'high';
  return 'medium';
}

describe('PERMISSION_CATALOG', () => {
  it('US-001: applies spend/account-write and thread-preapproval risk tiers', () => {
    expect([...SPEND_AND_ACCOUNT_WRITE_KEYS].sort()).toEqual([
      'fleet.job.config.edit',
      'fleet.job.dispatch',
      'fleet.schedule.create',
      'user.update',
    ]);

    for (const key of SPEND_AND_ACCOUNT_WRITE_KEYS) {
      expect(findCatalogEntry(key)).toMatchObject({
        risk: 'high',
        approval: { default: 'agent' },
      });
    }

    expect(findCatalogEntry('fleet.thread.preapprove')).toMatchObject({
      risk: 'critical',
      principals: ['user', 'agent'],
      approval: { floor: 'human' },
    });
    expect(findCatalogEntry('fleet.schedule.update')?.risk).toBe('medium');
    expect(findCatalogEntry('fleet.job.requeue')?.risk).toBe('medium');
    expect(findCatalogEntry('fleet.job.not-a-permission')).toBeUndefined();
  });

  it('US-002 AC-1/2/3: role-grant keys are critical and require human approval', () => {
    expect(ROLE_GRANT_KEYS).toEqual(new Set(['member.add', 'invite.create', 'invite.resend']));
    for (const key of ROLE_GRANT_KEYS) {
      expect(findCatalogEntry(key)).toMatchObject({
        risk: 'critical',
        approval: { floor: 'human' },
      });
    }
  });

  it('US-001 AC-1/2: code-intel read and index keys are project role keys', () => {
    expect(findCatalogEntry('codeintel.read')).toMatchObject({ scope: 'project', access: 'role' });
    expect(findCatalogEntry('codeintel.index.write')).toMatchObject({ scope: 'project', access: 'role' });
  });

  it('US-001 AC-3/4: intake keys are public', () => {
    for (const key of ['ci.webhook.ingest', 'vcs.webhook.ingest']) {
      expect(findCatalogEntry(key)?.access).toBe('public');
      expect(PUBLIC_KEYS.has(key)).toBe(true);
    }
  });

  it('US-001 AC-5/6/7: seeded project role patterns expand to the intended code-intel and intake keys', async () => {
    const { SYSTEM_ROLES } = await import('./system-roles');
    const roleKeys = (name: string) => {
      const role = SYSTEM_ROLES.find((entry) => entry.key === name);
      if (!role) throw new Error(`Missing seeded role: ${name}`);
      return expandEntries(role.permissions, 'PROJECT');
    };
    const developer = roleKeys('developer');
    expect(developer.has('codeintel.read')).toBe(true);
    expect(developer.has('codeintel.index.write')).toBe(true);
    const viewer = roleKeys('viewer');
    expect(viewer.has('codeintel.read')).toBe(true);
    expect(viewer.has('codeintel.index.write')).toBe(false);
    const admin = roleKeys('project-admin');
    expect(admin.has('ci.webhook.ingest')).toBe(false);
    expect(admin.has('vcs.webhook.ingest')).toBe(false);
  });
  it('US-005 AC-13: project.credential.create is a high-risk project key', () => {
    expect(findCatalogEntry('project.credential.create')).toMatchObject({
      key: 'project.credential.create',
      access: 'role',
      scope: 'project',
      risk: 'high',
      approval: { approvable: true, default: 'agent' },
    });
  });

  it('US-003 AC-1/2: project.mcp.connect is project-scoped and not approvable', () => {
    expect(findCatalogEntry('project.mcp.connect')).toMatchObject({
      key: 'project.mcp.connect',
      access: 'role',
      scope: 'project',
      approval: { approvable: false, floor: 'none', default: 'none' },
    });
    expect(NON_APPROVABLE_KEYS.has('project.mcp.connect')).toBe(true);
  });

  it('US-007 AC-11: project.mcp.connect is no longer a pending surface key', () => {
    // The key waited for a surface only until US-007's Connect route declared it; `ProjectMcpOAuthController`
    // now carries `@Requires('project.mcp.connect')`, so the contract test would report a pending declaration.
    expect(PENDING_SURFACE_KEYS.has('project.mcp.connect')).toBe(false);
  });

  it('US-003 AC-3: project.update stays approvable', () => {
    expect(findCatalogEntry('project.update')?.approval.approvable).toBe(true);
  });

  it('US-005 AC-14: project.credential.read is a low-risk project key', () => {
    expect(findCatalogEntry('project.credential.read')).toMatchObject({
      key: 'project.credential.read',
      access: 'role',
      scope: 'project',
      risk: 'low',
      approval: { approvable: false, floor: 'none', default: 'none' },
    });
  });

  it('US-005 AC-13: the other two project credential writes are high-risk project keys', () => {
    for (const key of ['project.credential.update', 'project.credential.delete']) {
      expect(findCatalogEntry(key)).toMatchObject({ scope: 'project', risk: 'high', approval: { approvable: true } });
    }
  });

  it('AC-1: every proposed_key in the action inventory resolves to an entry with that key', () => {
    expect(INVENTORY_KEYS.length).toBeGreaterThan(200);

    const missing = INVENTORY_KEYS.filter((key) => findCatalogEntry(key)?.key !== key);

    expect(missing).toEqual([]);
  });

  it('AC-2: resolves every key the design adds on top of the inventory', () => {
    const missing = NEW_KEY_LIST.filter((key) => findCatalogEntry(key)?.key !== key);

    expect(missing).toEqual([]);
  });

  it('AC-3: returns undefined for a key that is in no catalog', () => {
    expect(findCatalogEntry('no.such.key')).toBeUndefined();
  });

  it('AC-4: runner.sync is runner access', () => {
    expect(findCatalogEntry('runner.sync')?.access).toBe('runner');
  });

  it('AC-5: system.schedule.dispatch is system access', () => {
    expect(findCatalogEntry('system.schedule.dispatch')?.access).toBe('system');
  });

  it('AC-6: notification.read is implicit access', () => {
    expect(findCatalogEntry('notification.read')?.access).toBe('implicit');
  });

  it('AC-7: mcp.access is implicit access', () => {
    expect(findCatalogEntry('mcp.access')?.access).toBe('implicit');
  });

  it('AC-8: session.login is public access', () => {
    expect(findCatalogEntry('session.login')?.access).toBe('public');
  });

  it('AC-13 (auth-passwords US-003): the password reset request key is public', () => {
    expect(findCatalogEntry('session.password.reset.request')).toMatchObject({
      key: 'session.password.reset.request',
      access: 'public',
      scope: 'any',
      risk: 'medium',
      approval: { approvable: false, floor: 'none', default: 'none' },
    });
    expect(PUBLIC_KEYS.has('session.password.reset.request')).toBe(true);
  });

  it('AC-13 (auth-passwords US-004): the password reset confirm key is public', () => {
    expect(findCatalogEntry('session.password.reset.confirm')).toMatchObject({
      key: 'session.password.reset.confirm',
      access: 'public',
      scope: 'any',
      risk: 'medium',
      approval: { approvable: false, floor: 'none', default: 'none' },
    });
    expect(PUBLIC_KEYS.has('session.password.reset.confirm')).toBe(true);
  });

  it('AC-9: ticket.delete is a role key scoped to a project', () => {
    expect(findCatalogEntry('ticket.delete')?.access).toBe('role');
    expect(findCatalogEntry('ticket.delete')?.scope).toBe('project');
  });

  it('AC-10: user.create is scoped globally', () => {
    expect(findCatalogEntry('user.create')?.scope).toBe('global');
  });

  it('AC-11: fleet.runner.update is scoped globally', () => {
    // Its inventory rows are the admin runner routes (`catalog_scope` runner counts as global).
    expect(findCatalogEntry('fleet.runner.update')?.scope).toBe('global');
  });

  it('AC-12: agent.read is scoped any', () => {
    expect(findCatalogEntry('agent.read')?.scope).toBe('any');
  });

  it('US-001 AC-10: flow start is no longer a pending surface key', () => {
    // The key waited for a surface until thread-spec-panel-flow US-008: the `koda_start_flow` write tool
    // declares `fleet.flow.start`, so the contract test would report a pending declaration.
    expect(PENDING_SURFACE_KEYS.has('fleet.flow.start')).toBe(false);
  });

  it('US-009 AC-1: flow answer is project-scoped and medium risk', () => {
    const entry = findCatalogEntry('fleet.flow.answer');
    expect(entry?.scope).toBe('project');
    expect(entry?.risk).toBe('medium');
  });

  it('US-001 AC-1/2: flow start is project-scoped, critical and human-approved', () => {
    expect(findCatalogEntry('fleet.flow.start')).toMatchObject({
      scope: 'project', risk: 'critical',
      approval: { approvable: true, floor: 'human', default: 'human' },
    });
  });

  it('US-001 AC-3/4: flow keys have the intended scopes and principal access', () => {
    for (const key of ['fleet.flow.read', 'fleet.flow.create', 'fleet.flow.stop', 'fleet.thread.preapprove']) {
      expect(findCatalogEntry(key)).toMatchObject({ scope: 'project', principals: ['user', 'agent'] });
    }
    expect(findCatalogEntry('system.flow.respec')).toMatchObject({ access: 'system' });
  });

  it('system.flow.advance is a live system key declared by the flow ticker', () => {
    expect(findCatalogEntry('system.flow.advance')).toMatchObject({ access: 'system', scope: 'any' });
    expect(PENDING_SURFACE_KEYS.has('system.flow.advance')).toBe(false);
  });

  /**
   * pr-commands-and-review-fixes US-004: the comment-command acceptance seam's key. Like the auto-review
   * dispatch's key it belongs to the system only — no role can hold it, so no project or global grant
   * reaches it — and the inventory predates the key, so it is declared in `NEW_KEY_SCOPES` beside the
   * other keys the design adds (a system key's derived scope is always `any`).
   */
  it('US-004 AC-10: system.pr-command.dispatch is a system-scoped key, shaped like system.pr-review.dispatch', () => {
    expect(NEW_KEY_SCOPES['system.pr-command.dispatch']).toBe('any');
    expect(findCatalogEntry('system.pr-command.dispatch')).toEqual({
      ...findCatalogEntry('system.pr-review.dispatch'),
      key: 'system.pr-command.dispatch',
    });
    expect(PENDING_SURFACE_KEYS.has('system.pr-command.dispatch')).toBe(false);
  });

  /**
   * thread-images US-010: the nightly image purge's key is a system key with exactly the shape of the
   * settled-approval purge's — `any` scope, medium risk, never approvable, and live (its processor
   * declares it), so no `PENDING_SURFACE_KEYS` entry.
   */
  it('US-010: system.thread-image.retention matches system.approval.retention', () => {
    expect(findCatalogEntry('system.thread-image.retention')).toEqual({
      ...findCatalogEntry('system.approval.retention'),
      key: 'system.thread-image.retention',
    });
    expect(PENDING_SURFACE_KEYS.has('system.thread-image.retention')).toBe(false);
  });

  it('US-001 AC-13: the four surviving agent-management keys are scoped globally', () => {
    // `agent.roles.update` is folded into `agent.update` (US-001 of the contract-tests feature).
    const agentManagementKeys = [
      'agent.update',
      'agent.delete',
      'agent.key.rotate',
      'agent.capabilities.update',
    ];

    for (const key of agentManagementKeys) {
      expect([key, findCatalogEntry(key)?.scope]).toEqual([key, 'global']);
    }
  });

  it('US-001 AC-14: agent.pickup stays scoped to a project', () => {
    expect(findCatalogEntry('agent.pickup')?.scope).toBe('project');
  });

  it('AC-13: comment.update is scoped any', () => {
    expect(findCatalogEntry('comment.update')?.scope).toBe('any');
  });

  it('AC-14: comment.update is ownable', () => {
    expect(findCatalogEntry('comment.update')?.ownable).toBe(true);
  });

  it('AC-15: thread.stop is ownable', () => {
    expect(findCatalogEntry('thread.stop')?.ownable).toBe(true);
  });

  it('AC-16: ticket.delete is not ownable', () => {
    expect(findCatalogEntry('ticket.delete')?.ownable).toBe(false);
  });

  it('AC-17: thread.create is not ownable', () => {
    expect(findCatalogEntry('thread.create')?.ownable).toBe(false);
  });

  it('US-001 AC-12: fleet.activity.read is scoped to a project', () => {
    // Re-scoped from global: every project role's `*.read` holds it, and a global admin still does
    // everywhere (it holds every project key in the global set).
    expect(findCatalogEntry('fleet.activity.read')?.scope).toBe('project');
  });

  it('US-001 AC-13: fleet.schedule.update is ownable', () => {
    expect(findCatalogEntry('fleet.schedule.update')?.ownable).toBe(true);
  });

  it('US-001 AC-14: fleet.schedule.delete is ownable', () => {
    expect(findCatalogEntry('fleet.schedule.delete')?.ownable).toBe(true);
  });

  it('AC-18: ticket.delete is high risk', () => {
    expect(findCatalogEntry('ticket.delete')?.risk).toBe('high');
  });

  it('AC-19: ticket.read is low risk', () => {
    expect(findCatalogEntry('ticket.read')?.risk).toBe('low');
  });

  it('AC-20: role.read is critical risk', () => {
    expect(findCatalogEntry('role.read')?.risk).toBe('critical');
  });

  it('AC-21: ticket.create is medium risk', () => {
    expect(findCatalogEntry('ticket.create')?.risk).toBe('medium');
  });

  it('AC-22: only a user can hold role.binding.owner', () => {
    expect(findCatalogEntry('role.binding.owner')?.principals).toEqual(['user']);
  });

  it('AC-23: ticket.create is open to users and agents', () => {
    expect(findCatalogEntry('ticket.create')?.principals).toEqual(['user', 'agent']);
  });

  it('holds exactly the inventory keys plus the keys the design adds, with no duplicates', () => {
    const keys = PERMISSION_CATALOG.map((entry) => entry.key);

    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort()).toEqual([...INVENTORY_KEYS, ...NEW_KEY_LIST].sort());
  });

  it('exports the public, implicit and ownable key sets the entry grammar depends on', () => {
    expect([...PUBLIC_KEYS].sort()).toEqual([...PUBLIC_KEY_LIST].sort());
    expect([...IMPLICIT_KEYS].sort()).toEqual([...IMPLICIT_KEY_LIST].sort());
    expect([...OWNABLE_KEYS].sort()).toEqual([...OWNABLE_KEY_LIST].sort());
    for (const key of OWNABLE_KEY_LIST) {
      expect(findCatalogEntry(key)?.ownable).toBe(true);
    }
  });

  it('derives access, scope, ownable, risk, principals and approval for every catalog key', () => {
    const isReadKey = (key: string) =>
      key.slice(key.lastIndexOf('.') + 1) === 'read' || READ_ACTION_KEYS.has(key);
    const derive = (key: string): Partial<PermissionCatalogEntry> => {
      const access = expectedAccess(key);
      const ownable = access === 'role' && OWNABLE_KEY_LIST.includes(key);
      const risk = expectedRisk(key);
      // Reads are never approvable (design §4); nothing unapprovable carries a floor or default.
      const approvable =
        access === 'role' &&
        risk !== 'low' &&
        !isReadKey(key) &&
        !TEST_HOOK_KEYS.has(key) &&
        !NON_APPROVABLE_KEYS.has(key);
      return {
        access,
        scope: expectedScope(key, access, ownable),
        ownable,
        risk,
        principals: key === 'role.binding.owner' ? ['user'] : ['user', 'agent'],
        approval: {
          approvable,
          floor: !approvable ? 'none' : risk === 'critical' ? 'human' : key === 'fleet.budget.override' ? 'self' : 'none',
          default: !approvable ? 'none' : risk === 'critical' ? 'human' : risk === 'high' ? 'agent' : 'none',
        },
      };
    };

    const mismatches = [...INVENTORY_KEYS, ...NEW_KEY_LIST].flatMap((key) => {
      const actual = findCatalogEntry(key);
      const expected = derive(key);
      return (Object.keys(expected) as (keyof PermissionCatalogEntry)[]).flatMap((field) =>
        JSON.stringify(actual?.[field]) === JSON.stringify(expected[field])
          ? []
          : [
              `${key}.${field}: expected ${JSON.stringify(expected[field])}, got ${JSON.stringify(
                actual?.[field],
              )}`,
            ],
      );
    });

    expect(mismatches).toEqual([]);
    expect(PERMISSION_CATALOG).toHaveLength(INVENTORY_KEYS.length + NEW_KEY_LIST.length);
  });
});

/**
 * Permissions P3 approval core (US-001): the risk-derived approval metadata every catalog entry
 * carries — whether the action can be approvable at all, the floor a policy may not go below, and
 * the mode an `AGENT` subject gets when no policy matches (design §4).
 */
describe('catalog approval metadata', () => {
  it('US-004 AC-1/2/3: credentials are high risk with agent defaults, while agent.update remains medium', () => {
    expect(CREDENTIAL_KEYS).toEqual(new Set(['agent.create', 'agent.key.rotate', 'user.create']));
    for (const key of CREDENTIAL_KEYS) {
      expect(findCatalogEntry(key)).toMatchObject({ risk: 'high', approval: { default: 'agent' } });
    }
    expect(findCatalogEntry('agent.update')).toMatchObject({ risk: 'medium' });
  });
  it.each(['testhook.schedule.fire', 'testhook.nax-files.seed'])(
    'US-001 AC-1: makes test-hook key %s non-approvable with no floor or default',
    (key) => {
      expect(findCatalogEntry(key)?.approval).toEqual({ approvable: false, floor: 'none', default: 'none' });
    },
  );

  it('US-001 AC-2: preserves medium risk for test-hook keys', () => {
    expect(findCatalogEntry('testhook.schedule.fire')?.risk).toBe('medium');
  });

  it('US-001 AC-3: excludes both test-hook keys from approvable keys', () => {
    const keys = approvableKeys().map(({ key }) => key);
    expect(keys).not.toContain('testhook.schedule.fire');
    expect(keys).not.toContain('testhook.nax-files.seed');
  });

  it('US-001 AC-4: keeps fleet ingest backfill approvable', () => {
    expect(findCatalogEntry('fleet.ingest.backfill')?.approval.approvable).toBe(true);
  });

  it.each(['kb.search', 'context.query', 'retrieval.evaluate'])(
    'US-001 AC-3: treats POST read key %s as non-approvable and low risk',
    (key) => {
      expect(findCatalogEntry(key)).toMatchObject({
        risk: 'low',
        approval: { approvable: false, floor: 'none', default: 'none' },
      });
    },
  );

  it('US-001 AC-4: keeps KB document addition approvable', () => {
    expect(findCatalogEntry('kb.document.add')?.approval.approvable).toBe(true);
  });

  it.each(['kb.search', 'context.query', 'retrieval.evaluate'])(
    'US-001 AC-5: excludes non-approvable key %s from the DTO list',
    (key) => {
      const entries = approvableKeys();
      expect(entries.map((entry) => entry.key)).not.toContain(key);
      expect(entries[0]).toMatchObject({
        key: expect.any(String),
        scope: expect.any(String),
        risk: expect.any(String),
        floor: expect.any(String),
        default: expect.any(String),
      });
    },
  );

  it('US-001 AC-1: shell escalation is a high-risk project ask', () => {
    expect(findCatalogEntry('fleet.job.shell.escalate')).toMatchObject({
      scope: 'project', access: 'role', risk: 'high',
      approval: { approvable: true, floor: 'none', default: 'agent' },
    });
  });

  it('US-001 AC-2: budget override requires a decider and is any-scoped', () => {
    expect(findCatalogEntry('fleet.budget.override')).toMatchObject({
      scope: 'any', access: 'role', risk: 'high',
      approval: { approvable: true, floor: 'self', default: 'agent' },
    });
  });

  it('US-001 AC-3/4: existing budget entries retain their approval metadata', () => {
    expect(findCatalogEntry('fleet.budget.read')?.approval.approvable).toBe(false);
    expect(findCatalogEntry('fleet.budget.update')?.approval.floor).toBe('none');
  });
  const approvalOf = (key: string) => {
    const entry = findCatalogEntry(key);
    if (entry === undefined) throw new Error(`missing catalog entry: ${key}`);
    return entry.approval;
  };

  it('AC-1: ticket.delete is approvable, unfloored and agent-approved by default (risk high)', () => {
    expect(approvalOf('ticket.delete')).toEqual({ approvable: true, floor: 'none', default: 'agent' });
  });

  it('AC-2: role.manage is approvable with a human floor and a human default (risk critical)', () => {
    expect(approvalOf('role.manage')).toEqual({ approvable: true, floor: 'human', default: 'human' });
  });

  it('AC-3: approval.policy.manage is approvable with a human floor and a human default (risk critical)', () => {
    expect(approvalOf('approval.policy.manage')).toEqual({
      approvable: true,
      floor: 'human',
      default: 'human',
    });
  });

  it('AC-4: role.read is critical but a read, so it is neither approvable nor floored', () => {
    expect(approvalOf('role.read')).toEqual({ approvable: false, floor: 'none', default: 'none' });
  });

  it('AC-5: ticket.create is approvable with no floor and no default (risk medium)', () => {
    expect(approvalOf('ticket.create')).toEqual({ approvable: true, floor: 'none', default: 'none' });
  });

  it('AC-6: ticket.read is not approvable (risk low)', () => {
    expect(approvalOf('ticket.read').approvable).toBe(false);
  });

  it('AC-7: session.login is not approvable (access public)', () => {
    expect(approvalOf('session.login').approvable).toBe(false);
  });

  it('AC-8: nothing unapprovable carries a floor or a default', () => {
    const unapprovable = PERMISSION_CATALOG.filter((entry) => !entry.approval.approvable);
    expect(unapprovable.map((entry) => entry.key)).toEqual(
      expect.arrayContaining([
        'role.read',
        'approval.policy.read',
        'ticket.read',
        'session.login',
        'runner.sync',
        'system.outbox.dispatch',
      ]),
    );

    const drift = unapprovable
      .filter((entry) => entry.approval.floor !== 'none' || entry.approval.default !== 'none')
      .map((entry) => `${entry.key}: floor=${entry.approval.floor} default=${entry.approval.default}`);

    expect(drift).toEqual([]);
  });

  it('AC-9: only designated critical keys are floored at human', () => {
    const floored = PERMISSION_CATALOG.filter((entry) => entry.approval.floor === 'human');
    expect(floored.map((entry) => entry.key)).toEqual(
      expect.arrayContaining(['role.manage', 'role.binding.global', 'approval.policy.manage']),
    );

    const elsewhere = floored
      .filter((entry) => !entry.key.startsWith('role.') && !entry.key.startsWith('approval.policy.'))
      .map((entry) => entry.key);

    expect(new Set(elsewhere)).toEqual(
      new Set([
        ...ROLE_GRANT_KEYS, 'fleet.flow.start', 'fleet.mission.start', 'fleet.mission.extend',
        'fleet.thread.preapprove', 'fleet.repo.mission.merge', 'fleet.repo.ci.rerun',
      ]),
    );
  });

  it('AC-10: approval.decide is scoped any, so a global role can hold it', () => {
    expect(findCatalogEntry('approval.decide')?.scope).toBe('any');
  });

  it('AC-11: the `*` entry of a GLOBAL role includes approval.decide', () => {
    expect(expandEntries(['*'], 'GLOBAL').has('approval.decide')).toBe(true);
  });

  it('AC-12: a PROJECT role can still name approval.decide', () => {
    expect(expandEntries(['approval.decide'], 'PROJECT').has('approval.decide')).toBe(true);
  });
});

it('cancel AC-1: cancellation is implicit, any-scope and not approvable', () => {
  expect(findCatalogEntry('approval.request.cancel')).toMatchObject({ access: 'implicit', scope: 'any', approval: { approvable: false } });
});

/**
 * Fleet auto-review K1 part B (US-003): enabling or disabling auto-review for a registered repo is a
 * global, approvable repo write — it changes what koda will push review jobs for, so an agent's write
 * has to be able to wait for a human.
 */
describe('fleet.repo.review.configure', () => {
  it('AC-11: is a global role key', () => {
    expect(findCatalogEntry('fleet.repo.review.configure')).toMatchObject({ scope: 'global', access: 'role' });
  });

  it('AC-12: is approvable', () => {
    expect(findCatalogEntry('fleet.repo.review.configure')?.approval.approvable).toBe(true);
  });
});

/**
 * missions merge US-002: the repo-level `missionMerge` switch is a global, critical repo write. It
 * lets koda merge into the default branch, so an agent's request is floored at a person and no
 * policy can lower that.
 */
describe('fleet.repo.mission.merge', () => {
  it('AC-12: is a global role key with critical risk', () => {
    expect(findCatalogEntry('fleet.repo.mission.merge')).toMatchObject({
      key: 'fleet.repo.mission.merge', access: 'role', scope: 'global', risk: 'critical',
    });
  });

  it('is approvable with a human floor and a human default, so an agent always waits for a person', () => {
    expect(findCatalogEntry('fleet.repo.mission.merge')?.approval).toEqual({
      approvable: true, floor: 'human', default: 'human',
    });
  });
});

/**
 * Operator CI rerun (US-002): the repo-level `ciRerun` switch is a global, critical repo write. It
 * lets koda rerun a timed-out CI run on its own, so an agent's request is floored at a person and
 * no policy can lower that.
 */
describe('fleet.repo.ci.rerun', () => {
  it('AC-13: is a global role key with critical risk', () => {
    expect(findCatalogEntry('fleet.repo.ci.rerun')).toMatchObject({
      key: 'fleet.repo.ci.rerun', access: 'role', scope: 'global', risk: 'critical',
    });
  });

  it('is approvable with a human floor and a human default, so an agent always waits for a person', () => {
    expect(findCatalogEntry('fleet.repo.ci.rerun')?.approval).toEqual({
      approvable: true, floor: 'human', default: 'human',
    });
  });
});

/**
 * Operator release watch (US-003): the repo-level `releaseWatch` switch is a global repo write. Its
 * risk is the one the `fleet.repo.` prefix gives it — high — so an agent's request waits for an
 * approval by default and no human floor applies.
 */
describe('fleet.repo.release.watch', () => {
  it('is a global role key at the risk its fleet.repo. prefix derives', () => {
    expect(findCatalogEntry('fleet.repo.release.watch')).toMatchObject({
      key: 'fleet.repo.release.watch', access: 'role', scope: 'global', risk: 'high',
    });
  });

  it('is approvable with an agent default, so an agent\'s request waits for an approval', () => {
    expect(findCatalogEntry('fleet.repo.release.watch')?.approval).toEqual({
      approvable: true, floor: 'none', default: 'agent',
    });
  });
});

/**
 * US-007 (#370): the per-repo rule override is a global, approvable repo write. It changes the
 * rules a repo's jobs run with, so an agent's write has to be able to wait for a human.
 */
describe('fleet.repo.rules.configure', () => {
  it('is a global role key', () => {
    expect(findCatalogEntry('fleet.repo.rules.configure')).toMatchObject({ scope: 'global', access: 'role' });
  });

  it('is a high-risk approvable key, so an agent caller waits', () => {
    expect(findCatalogEntry('fleet.repo.rules.configure')).toMatchObject({
      risk: 'high', approval: { approvable: true, default: 'agent' },
    });
  });
});

/**
 * US-005: the rotation of a repo's GitLab tokens is a global, high-risk repo write. It replaces a
 * secret a fleet job authenticates with, so an agent's write has to be able to wait for a human.
 */
describe('fleet.repo.credentials.update', () => {
  it('AC-11: is a global, high-risk role key', () => {
    expect(findCatalogEntry('fleet.repo.credentials.update')).toMatchObject({
      key: 'fleet.repo.credentials.update', access: 'role', scope: 'global', risk: 'high',
    });
  });

  it('AC-11: is approvable, so an agent caller waits for a human', () => {
    expect(findCatalogEntry('fleet.repo.credentials.update')?.approval).toMatchObject({
      approvable: true, default: 'agent',
    });
  });
});

/**
 * US-013: the three fleet approval adapter routes and the assistant fleet alias are gone, so their four
 * keys leave the catalog together with the one seed entry that named them. A stored role that still
 * names one is rewritten by the `20261111090000_retire_fleet_approval_keys` migration, because
 * `PermissionService` drops a role whose entry list no longer expands.
 */
describe('US-013 retired fleet approval keys', () => {
  it('AC-7: the catalog holds no key starting with fleet.approval.', () => {
    const retired = PERMISSION_CATALOG.map((entry) => entry.key).filter((key) =>
      key.startsWith('fleet.approval.'),
    );

    expect(retired).toEqual([]);
  });

  it('AC-8: the developer seed keeps the shell-escalation scope and names no fleet approval key', async () => {
    const { SYSTEM_ROLES } = await import('./system-roles');
    const developer = SYSTEM_ROLES.find((role) => role.key === 'developer');
    if (developer === undefined) throw new Error('Developer seed is missing');

    expect(developer.permissions).toContain('approval.decide@fleet.job.shell.escalate');
    expect(developer.permissions.filter((entry) => entry.startsWith('fleet.approval.'))).toEqual([]);
  });

  it('AC-9 setup: the retired read key resolves to no catalog entry at all', () => {
    expect(findCatalogEntry('fleet.approval.read')).toBeUndefined();
  });
});

/**
 * US-005 (auto-review-trigger): the GitHub review webhook route is a public intake route beside the
 * VCS and CI webhooks — GitHub cannot authenticate, and the delivery authenticates itself with the
 * App's webhook secret. A public key is not an assignable role permission, so it is never approvable.
 */
describe('fleet.webhook.ingest', () => {
  it('AC-14: the catalog lists it as public', () => {
    expect(findCatalogEntry('fleet.webhook.ingest')).toMatchObject({
      key: 'fleet.webhook.ingest',
      access: 'public',
      scope: 'any',
      risk: 'medium',
      principals: ['user', 'agent'],
      ownable: false,
      approval: { approvable: false, floor: 'none', default: 'none' },
    });
    expect(PUBLIC_KEYS.has('fleet.webhook.ingest')).toBe(true);
  });
});

/**
 * account-2fa US-007: the instance-wide security setting. `read` is the admin page's status, `update`
 * is the gated write an approval policy may hold back — so the write has to be approvable, and the
 * read must not be.
 */
describe('instance.security keys', () => {
  it('AC-11: both keys are global role keys, and only the update key is approvable', () => {
    expect(findCatalogEntry('instance.security.read')).toMatchObject({
      key: 'instance.security.read',
      access: 'role',
      scope: 'global',
      risk: 'low',
      approval: { approvable: false, floor: 'none', default: 'none' },
    });
    expect(findCatalogEntry('instance.security.update')).toMatchObject({
      key: 'instance.security.update',
      access: 'role',
      scope: 'global',
      risk: 'medium',
      approval: { approvable: true, floor: 'none', default: 'none' },
    });
  });
});
/**
 * thread-images US-003: the two image upload keys. Both are `upload` writes, so the name-derived risk
 * is `medium` and the approval formula alone would make them approvable — but an upload is not an
 * action a human waits on, and neither upload route is approval-gated. `NON_APPROVABLE_KEYS` is the
 * second exclusion beside the test-hook keys.
 */
describe('thread image upload keys', () => {
  it('AC-10: both upload keys are non-approvable and carry no floor or default', () => {
    for (const key of ['thread.image.upload', 'thread.workspace.image.upload']) {
      expect(findCatalogEntry(key)).toMatchObject({
        key,
        access: 'role',
        risk: 'medium',
        approval: { approvable: false, floor: 'none', default: 'none' },
      });
    }
    expect(NON_APPROVABLE_KEYS).toEqual(
      new Set(['project.mcp.connect', 'thread.image.upload', 'thread.workspace.image.upload', 'mock.create', 'mock.comment', 'mock.manage',
        'mock.workspace.create', 'mock.workspace.comment', 'mock.workspace.manage',
        'fleet.secret.create', 'fleet.secret.update', 'fleet.secret.delete',
        'project.secret.create', 'project.secret.update', 'project.secret.delete']),
    );
  });

  it('US-003 AC-2: project.mcp.connect is excluded from approval-policy choices', () => {
    expect(approvableKeys().map((entry) => entry.key)).not.toContain('project.mcp.connect');
  });

  it('AC-10: the project upload key is project-scoped and the workspace one global', () => {
    expect(findCatalogEntry('thread.image.upload')?.scope).toBe('project');
    expect(findCatalogEntry('thread.workspace.image.upload')?.scope).toBe('global');
  });

  it('AC-10: neither upload key reaches the list an approval policy may pick', () => {
    const keys = approvableKeys().map((entry) => entry.key);
    expect(keys).not.toContain('thread.image.upload');
    expect(keys).not.toContain('thread.workspace.image.upload');
  });
});

describe('mock keys', () => {
  it('declares mock.read as a project-scoped, non-approvable read', () => {
    expect(findCatalogEntry('mock.read')).toMatchObject({
      scope: 'project',
      access: 'role',
      risk: 'low',
      ownable: false,
      approval: { approvable: false, floor: 'none', default: 'none' },
    });
  });

  it('declares mock.create as a project-scoped write no approval policy may pick', () => {
    expect(findCatalogEntry('mock.create')).toMatchObject({
      scope: 'project',
      access: 'role',
      ownable: false,
      approval: { approvable: false, floor: 'none', default: 'none' },
    });
    expect(approvableKeys().map((entry) => entry.key)).not.toContain('mock.create');
  });

  it('declares mock.comment as a project-scoped write no approval policy may pick', () => {
    expect(findCatalogEntry('mock.comment')).toMatchObject({
      scope: 'project',
      access: 'role',
      ownable: false,
      approval: { approvable: false, floor: 'none', default: 'none' },
    });
    expect(approvableKeys().map((entry) => entry.key)).not.toContain('mock.comment');
  });

  // Both are ownable, so their derived scope is `any`, like every other ownable key.
  it('declares mock.approve as an ownable write an approval policy may pick', () => {
    expect(findCatalogEntry('mock.approve')).toMatchObject({
      scope: 'any',
      access: 'role',
      risk: 'medium',
      ownable: true,
      approval: { approvable: true, floor: 'none', default: 'none' },
    });
    expect(approvableKeys().map((entry) => entry.key)).toContain('mock.approve');
  });

  it('declares mock.manage as an ownable write no approval policy may pick', () => {
    expect(findCatalogEntry('mock.manage')).toMatchObject({
      scope: 'any',
      access: 'role',
      ownable: true,
      approval: { approvable: false, floor: 'none', default: 'none' },
    });
    expect(approvableKeys().map((entry) => entry.key)).not.toContain('mock.manage');
  });
});

describe('workspace mock keys', () => {
  const KEYS = ['mock.workspace.read', 'mock.workspace.create', 'mock.workspace.comment', 'mock.workspace.manage'];

  it('are global role keys that no creator grant or approval policy reaches', () => {
    for (const key of KEYS) {
      expect(findCatalogEntry(key)).toMatchObject({
        key,
        access: 'role',
        scope: 'global',
        ownable: false,
        approval: { approvable: false, floor: 'none', default: 'none' },
      });
    }
    expect(findCatalogEntry('mock.workspace.approve')).toBeUndefined();
  });

  it('are held by the seeded global member role', () => {
    const member = SYSTEM_ROLES.find((role) => role.key === 'member');

    expect(member?.scope).toBe('GLOBAL');
    expect(member?.permissions).toEqual(expect.arrayContaining(KEYS));
  });
});

describe('secret keys', () => {
  const writes = ['create', 'update', 'delete'].flatMap((verb) => [`fleet.secret.${verb}`, `project.secret.${verb}`]);

  it('makes every write high risk and never approvable', () => {
    for (const key of writes) {
      expect(findCatalogEntry(key)).toMatchObject({
        risk: 'high', approval: { approvable: false, floor: 'none', default: 'none' },
      });
    }
  });

  it('keeps the reads low risk, and none of the keys can return a value', () => {
    for (const key of ['fleet.secret.read', 'project.secret.read']) {
      expect(findCatalogEntry(key)?.risk).toBe('low');
    }
    expect([...CREDENTIAL_KEYS].filter((key) => key.includes('.secret.'))).toEqual([]);
  });

  it('waits for no surface: the secret routes declare the keys', () => {
    for (const key of [...writes, 'fleet.secret.read', 'project.secret.read']) {
      expect(PENDING_SURFACE_KEYS.has(key)).toBe(false);
    }
  });
});

/**
 * missions-limits US-002: asking to change the limits of a mission is a project, critical write. Its
 * request is raised by the system and decided by a person, so the key waits for a surface and no
 * policy can lower its floor.
 */
describe('fleet.mission.extend', () => {
  it('AC-13: is a project role key with critical risk and a human floor', () => {
    expect(findCatalogEntry('fleet.mission.extend')).toMatchObject({
      key: 'fleet.mission.extend', access: 'role', scope: 'project', risk: 'critical',
    });
    expect(findCatalogEntry('fleet.mission.extend')?.approval).toEqual({
      approvable: true, floor: 'human', default: 'human',
    });
  });

  it('waits for a surface, because the system raises the request and no route declares the key', () => {
    expect(PENDING_SURFACE_KEYS.has('fleet.mission.extend')).toBe(true);
  });
});

/**
 * operator-findings US-004/US-005: the operator's reads and the switch of one check. Both are global
 * role keys; only the switch is approvable, and as a medium-risk write it asks nobody unless a policy
 * says so (the gate never asks a person about their own write).
 */
describe('operator keys', () => {
  it('US-004/US-005: the read is low risk, the switch is a medium-risk approvable write', () => {
    expect(findCatalogEntry('fleet.operator.read')).toMatchObject({
      key: 'fleet.operator.read', access: 'role', scope: 'global', risk: 'low',
      approval: { approvable: false, floor: 'none', default: 'none' },
    });
    expect(findCatalogEntry('fleet.operator.check.update')).toMatchObject({
      key: 'fleet.operator.check.update', access: 'role', scope: 'global', risk: 'medium',
      approval: { approvable: true, floor: 'none', default: 'none' },
    });
  });

  it('US-011: the action switch is its own global, medium-risk approvable write', () => {
    expect(findCatalogEntry('fleet.operator.action.update')).toMatchObject({
      key: 'fleet.operator.action.update', access: 'role', scope: 'global', risk: 'medium',
      approval: { approvable: true, floor: 'none', default: 'none' },
    });
  });
});

/**
 * operator-heartbeats-reminders US-003: the five keys that manage the heartbeats. All are global role
 * keys; the read is not approvable, the three medium writes ask nobody unless a policy says so, and
 * the delete is a high-risk write an agent asks for by default.
 */
describe('heartbeat keys', () => {
  it('US-003: the five management keys are global role keys', () => {
    for (const key of [
      'fleet.heartbeat.read',
      'fleet.heartbeat.create',
      'fleet.heartbeat.update',
      'fleet.heartbeat.token.rotate',
      'fleet.heartbeat.delete',
    ]) {
      expect(findCatalogEntry(key), key).toMatchObject({ key, access: 'role', scope: 'global' });
    }
  });

  it('US-003: the read is low risk and the three medium writes are approvable', () => {
    expect(findCatalogEntry('fleet.heartbeat.read')).toMatchObject({
      risk: 'low', approval: { approvable: false, floor: 'none', default: 'none' },
    });
    for (const key of ['fleet.heartbeat.create', 'fleet.heartbeat.update', 'fleet.heartbeat.token.rotate']) {
      expect(findCatalogEntry(key), key).toMatchObject({
        risk: 'medium', approval: { approvable: true, floor: 'none', default: 'none' },
      });
    }
  });

  it('US-003: the delete is a high-risk write an agent asks for by default', () => {
    expect(findCatalogEntry('fleet.heartbeat.delete')).toMatchObject({
      risk: 'high', approval: { approvable: true, floor: 'none', default: 'agent' },
    });
  });
});

/**
 * operator-release-watch US-004: the four keys that manage the environments of the release watch.
 * All are global role keys, like the heartbeat keys; the read is not approvable, the create and the
 * update ask nobody unless a policy says so, and the delete is a high-risk write an agent asks for
 * by default.
 */
describe('environment keys', () => {
  it('US-004: the four management keys are global role keys', () => {
    for (const key of [
      'fleet.environment.read',
      'fleet.environment.create',
      'fleet.environment.update',
      'fleet.environment.delete',
    ]) {
      expect(findCatalogEntry(key), key).toMatchObject({ key, access: 'role', scope: 'global' });
    }
  });

  it('US-004: the read is low risk and the create and the update are medium approvable writes', () => {
    expect(findCatalogEntry('fleet.environment.read')).toMatchObject({
      risk: 'low', approval: { approvable: false, floor: 'none', default: 'none' },
    });
    for (const key of ['fleet.environment.create', 'fleet.environment.update']) {
      expect(findCatalogEntry(key), key).toMatchObject({
        risk: 'medium', approval: { approvable: true, floor: 'none', default: 'none' },
      });
    }
  });

  it('US-004: the delete is a high-risk write an agent asks for by default', () => {
    expect(findCatalogEntry('fleet.environment.delete')).toMatchObject({
      risk: 'high', approval: { approvable: true, floor: 'none', default: 'agent' },
    });
  });
});
