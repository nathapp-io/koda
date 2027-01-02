/**
 * Permissions P1a: the code-backed permission catalog (design
 * `docs/superpowers/specs/2026-10-18-permission-approval-redesign-design.md` §1, Appendix A).
 *
 * Every route, tool and system writer declares a key from this catalog; roles are bundles of these
 * keys and nothing else. The keys and their `catalog_scope` column come from
 * `docs/superpowers/specs/2026-10-18-permission-action-inventory.tsv` (212 keys), plus the keys the
 * design adds (`NEW_KEY_SCOPES`). `INVENTORY_SCOPE_ROWS` is that TSV data in file order, and
 * `catalog.spec.ts` re-reads the TSV to prove the two cannot drift.
 *
 * The derivation below is executable on purpose: `access`, `scope`, `ownable` and `risk` are computed
 * from the documented rules rather than hand-assigned per key, so a rule that changes in the design
 * changes the whole catalog (and the spec that re-derives it from the TSV).
 */

export type ApprovalMode = 'none' | 'self' | 'agent' | 'human';
export type KeyScope = 'global' | 'project' | 'any';
export type PermissionAccess = 'role' | 'implicit' | 'public' | 'runner' | 'system';
export type PermissionRisk = 'low' | 'medium' | 'high' | 'critical';
export type PermissionPrincipal = 'user' | 'agent';

/** The raw `catalog_scope` vocabulary of the action inventory. */
export type InventoryScope = 'global' | 'project' | 'runner' | 'system' | 'public' | 'implicit' | 'own';

export interface PermissionCatalogEntry {
  /** `resource.verb[.qualifier]`. */
  key: string;
  scope: KeyScope;
  access: PermissionAccess;
  risk: PermissionRisk;
  principals: readonly PermissionPrincipal[];
  ownable: boolean;
  /**
   * Floor: the lowest mode any policy may set. Default: the mode for an `AGENT` subject when no
   * policy matches.
   */
  approval: { approvable: boolean; floor: ApprovalMode; default: ApprovalMode };
}

/** Keys that need no authentication at all. */
export const PUBLIC_KEYS: ReadonlySet<string> = new Set([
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
  // US-002 (operator-heartbeats-reminders): the anonymous ping a script sends when it finishes. The
  // request authenticates itself with the heartbeat token in its header.
  'heartbeat.ping.ingest',
  // US-005 (auto-review-trigger): the GitHub review webhook intake. GitHub cannot authenticate, and
  // the delivery authenticates itself with the App's webhook secret.
  'fleet.webhook.ingest',
]);

/**
 * Keys whose surface arrives in a later phase: approvals and their policies (P3), the audit log (P2),
 * and deciding an assistant action as an approval type (P3). No route, tool or system writer declares
 * them yet; the catalog contract test refuses an undeclared key unless it is listed here, and refuses a
 * listed key once a surface declares it, so the list shrinks as P2 and P3 land.
 *
 * `member.remove` joined the list in Permissions P1 US-003: the two member routes that declared it (the
 * members PATCH and DELETE) are gone, and removing a principal from a project is now deleting its
 * bindings, which `role.binding.manage` gates. The key stays in the catalog and the seeded project
 * roles still hold it; it waits for P3 policy to decide whether it gates binding removal.
 */
export const PENDING_SURFACE_KEYS: ReadonlySet<string> = new Set([
  'member.remove',
  'fleet.job.shell.escalate',
  'fleet.budget.override',
  // missions: raised by the system for the creator, so no route or tool declares it, as `fleet.budget.override`.
  'fleet.mission.start',
  // missions-limits US-002: asking for a change to the limits of a mission. The system raises the request and a
  // person decides it, so no route declares the key.
  'fleet.mission.extend',
  // mock-workspace-threads declared `mock.workspace.read`, `comment` and `manage` on the workspace mock routes and
  // `mock.workspace.create` on the mock tools of a workspace thread, so they left this list.
  // mock-approval-manage declared `mock.approve` on the approval routes, so it left this list.
  // mock-approval-manage declared `mock.manage` on the manage routes, so it left this list.
  // mock-comments declared `mock.comment` on the comment routes, so it left this list.
  // thread-spec-panel-flow US-008 declared `fleet.flow.start` on the `koda_start_flow` write tool, so it
  // left this list.
  // thread-mcp US-007 declared `project.mcp.connect` on the OAuth Connect route, so it left this list.
  // thread-images US-004 declared the two image upload routes, so `thread.image.upload` and
  // `thread.workspace.image.upload` left this list.
  // C10 US-004 declared the two GLOBAL credential update and delete routes, so
  // `fleet.credential.update` and `fleet.credential.delete` left this list; US-005's project routes
  // declare `project.credential.*` from the start, so no credential key waits for a surface.
]);

/** Keys every authenticated principal holds on its own data; they cannot be removed by role edits. */
export const IMPLICIT_KEYS: ReadonlySet<string> = new Set([
  'auth.me.read',
  'auth.me.update',
  // account-2fa US-002: a user's own second factor. `read` is the account page's status, `manage` the
  // password-confirmed setup and (later) enable, regenerate and disable.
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
  // operator-telegram US-003: a user's own Telegram chat. `read` is the settings page, `update` starts a
  // connection (one fresh code) and ends it.
  'notification.telegram.read',
  'notification.telegram.update',
  'reminder.read',
  'reminder.manage',
  'agent.self.read',
  'assistant.action.read',
  'mcp.access',
]);

/**
 * Keys a role may grant as `X.own` (the action is allowed only on rows the caller created) instead
 * of the any-row key, which is implied by holding `X`. Keys that create a row are not ownable: there
 * is no owner to compare yet.
 */
export const OWNABLE_KEYS: ReadonlySet<string> = new Set([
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
  // Permissions P1d US-001: a developer edits and deletes only the schedules it created; a project
  // admin holds the any-row keys through `*`.
  'fleet.schedule.update',
  'fleet.schedule.delete',
  // mock-approval-manage: a creator may approve and manage its own mocks.
  'mock.approve',
  'mock.manage',
]);

/** Keys the design adds on top of the TSV, with the scope it gives them. */
const NEW_KEY_SCOPES: Readonly<Record<string, KeyScope>> = {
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
  // attention-resolved-failures US-005: the dismiss write on a failed job's attention.
  'fleet.job.dismiss': 'project',
  'fleet.job.shell.escalate': 'project',
  'fleet.budget.override': 'any',
  // FIX on an unprotected default branch: its own key so grants and approval policies for the other
  // repo toggles never reach it.
  'fleet.repo.fix.unprotected': 'global',
  // missions merge US-002: the repo's mission-merge switch. Its own key — critical, so an agent's
  // request always waits for a person — because it lets koda merge into the default branch.
  'fleet.repo.mission.merge': 'global',
  // operator-ci-rerun US-002: the repo's automatic CI rerun switch. Its own key — critical, so an
  // agent's request always waits for a person — because it lets koda rerun CI on its own.
  'fleet.repo.ci.rerun': 'global',
  // operator-release-watch US-003: the repo's release-watch switch and how many days it waits. Its
  // own key; the `fleet.repo.` prefix makes it high risk, so an agent's request waits for an approval
  // by default.
  'fleet.repo.release.watch': 'global',
  // operator-release-watch US-004: managing the environments of the release watch, for global admins
  // only. The inventory predates them, so all four are declared here with their scope.
  'fleet.environment.read': 'global',
  'fleet.environment.create': 'global',
  'fleet.environment.update': 'global',
  'fleet.environment.delete': 'global',
  // #370: the per-repo rule override. Its own key, so a grant for the other repo toggles never
  // reaches the rules a repo's jobs run with.
  'fleet.repo.rules.configure': 'global',
  'runner.image.read': 'any',
  // mock-publish: the runner fetches the approved version of a mock of its job's thread.
  'runner.mock.read': 'any',
  'thread.mode.ask': 'project',
  'thread.mode.full': 'project',
  // thread-images US-003: the two image upload keys. The project one is granted to a project's
  // developer; the workspace one to a GLOBAL role, because a workspace thread's images belong to no
  // project. Both are `NON_APPROVABLE_KEYS`.
  'thread.image.upload': 'project',
  'thread.workspace.image.upload': 'global',
  // mocks-core: reading a thread's mocks and writing a new one or a new version.
  'mock.read': 'project',
  'mock.create': 'project',
  // mock-comments: commenting on a mock, replying and resolving.
  'mock.comment': 'project',
  // mock-approval-manage: approving a version of a mock.
  'mock.approve': 'project',
  // mock-approval-manage: renaming, archiving and deleting a mock.
  'mock.manage': 'project',
  // mock-workspace-threads: the mocks of a workspace thread, which belong to no project. There is no approval key.
  'mock.workspace.read': 'global',
  'mock.workspace.create': 'global',
  'mock.workspace.comment': 'global',
  'mock.workspace.manage': 'global',
  // C10 US-003: the GLOBAL provider key writes. Their surface arrives in two steps — the create route
  // ships now, the update and delete routes with US-004 — which is why the two later keys are also
  // listed in `PENDING_SURFACE_KEYS` until those routes declare them.
  'fleet.credential.create': 'global',
  'fleet.credential.update': 'global',
  'fleet.credential.delete': 'global',
  // C10 US-005: the project-scoped provider key management routes. Same actions, but on a project's
  // own PROJECT and REPO rows, so a project grant manages them without reaching a GLOBAL key.
  'project.credential.read': 'project',
  'project.credential.create': 'project',
  'project.credential.update': 'project',
  'project.credential.delete': 'project',
  // secret-store-core: the secret keys. The fleet ones reach GLOBAL secrets, the project ones a
  // project's own PROJECT and REPO secrets.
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
  // missions: the same split as flows; `steer` pauses, resumes and stops.
  'fleet.mission.read': 'project',
  'fleet.mission.create': 'project',
  'fleet.mission.start': 'project',
  'fleet.mission.extend': 'project',
  'fleet.mission.steer': 'project',
  'fleet.mission.answer': 'project',
  'fleet.thread.preapprove': 'project',
  'system.flow.respec': 'any',
  'system.flow.advance': 'any',
  'system.flow.ticket': 'any',
  'system.mission.advance': 'any',
  // thread-publish-pr US-005: the listener that dispatches a thread's first draft-PR review on the
  // publisher's behalf. Its own key, so a grant or policy for the repo-wide auto-review dispatch
  // (`system.pr-review.dispatch`) never reaches the thread path.
  'system.thread-pr-review.dispatch': 'any',
  // pr-commands-and-review-fixes US-004: the awaited acceptance seam of a PR comment command. Its own
  // key, beside the auto-review dispatch's, because a comment a person typed is not a poll of the repo;
  // the inventory predates the key, so it is declared here like the other `system.*` additions.
  'system.pr-command.dispatch': 'any',
  // thread-steer US-004: the listener that starts a thread's waiting turn. Its own key, so the writes it
  // owns (the messages it makes `pending`, the turn it dispatches) are recorded as the system component
  // that made them — never as the runner whose sync request emitted the check.
  'system.thread-waiting.start': 'any',
  // review-1119 US-002: the two nightly retention purges of this story. Their system actor ids
  // (`webhook-delivery`, `audit`) are derived from the key's second segment.
  'system.webhook-delivery.retention': 'any',
  'system.audit.retention': 'any',
  // review-1119 US-003: the nightly settled-request purge, whose actor id is `approval`.
  'system.approval.retention': 'any',
  // thread-images US-010: the nightly thread-image purge, whose actor id is `thread-image`.
  'system.thread-image.retention': 'any',
  // The reconciler and sweep that keep the CI copies of stored secrets up to date; actor id `secret`.
  'system.secret.ci-sync': 'any',
  // operator-findings US-003: the operator's run over the checks, every minute; actor id `operator`.
  'system.operator.check': 'any',
  // operator-actions US-005: the operator's own actions — the cancel of a silent job and the action row
  // it stores. Actor id `operator`, the same component as the checks' run.
  'system.operator.act': 'any',
  // operator-findings US-004: the operator's reads — the checks with their open findings, and the
  // findings themselves. Global like the fleet dashboard's read.
  'fleet.operator.read': 'global',
  // operator-findings US-005: switching one check on or off. Its own global key, a medium-risk write:
  // nobody is asked unless an approval policy says so, and the gate never asks a person about their
  // own write.
  'fleet.operator.check.update': 'global',
  // operator-actions US-011: switching one action on or off. Its own global key, a medium-risk write
  // like the check's, so a grant or policy for the checks never reaches the actions.
  'fleet.operator.action.update': 'global',
  // operator-findings US-008: nightly removal of closed findings, actor id `operator`.
  'system.operator.retention': 'any',
  // operator-ci-rerun US-004: the CI watch over the watched repositories, every `ciPollSec`; actor id `ci`.
  'system.ci.watch': 'any',
  // Release observations, as the system component `release`.
  'system.release.watch': 'any',
  // account-2fa US-007: the instance-wide security setting. `read` is the admin page's status,
  // `update` the gated write an approval policy may hold back.
  'instance.security.read': 'global',
  'instance.security.update': 'global',
  // US-005 (auto-review-trigger): the GitHub review webhook intake, beside `vcs.webhook.ingest`. The
  // declared scope is unused — a non-role key's scope derives to `any` — and the key is listed here
  // because the permission inventory predates the route.
  'fleet.webhook.ingest': 'any',
  // operator-telegram US-003: a user's own Telegram chat. Both are implicit, and the declared scope is
  // unused for any non-role key; they are listed here because the inventory predates the routes.
  'notification.telegram.read': 'any',
  'notification.telegram.update': 'any',
  'reminder.read': 'any',
  'reminder.manage': 'any',
  // operator-telegram US-004: the poller that takes a connect code sent to the bot. Its actor id is
  // `telegram`, the second segment of the key.
  'system.telegram.link': 'any',
  // operator-telegram US-007: the dispatcher of queued Telegram messages, actor id `telegram` as well.
  'system.telegram.dispatch': 'any',
  // operator-heartbeats-reminders US-002: the heartbeat ping intake, beside `ci.webhook.ingest`. Like
  // `fleet.webhook.ingest` the declared scope is unused — a non-role key derives to `any` — and the key
  // is listed here because the permission inventory predates the route.
  'heartbeat.ping.ingest': 'any',
  // operator-heartbeats-reminders US-003: managing the heartbeats, for global admins only. The
  // inventory predates them, so all five are declared here with their scope.
  'fleet.heartbeat.read': 'global',
  'fleet.heartbeat.create': 'global',
  'fleet.heartbeat.update': 'global',
  'fleet.heartbeat.token.rotate': 'global',
  'fleet.heartbeat.delete': 'global',
  // operator-heartbeats-reminders US-008: the reminder ticker that makes the due reminders due, and the
  // outbox subscriber that turns each into its owner's notification. Actor id `reminder` for both.
  'system.reminder.due': 'any',
  'system.reminder.notify': 'any',
};

const NEW_KEYS: readonly string[] = Object.keys(NEW_KEY_SCOPES);

/** The only key a non-user principal can never hold. */
export const OWNER_BINDING_KEY = 'role.binding.owner';

/** Write prefixes the design marks high risk beyond their verb (`vcs.connection.`, runners, ...). */
const HIGH_RISK_PREFIXES: readonly string[] = [
  'vcs.connection.',
  'vcs.webhook-secret.',
  'webhook.',
  'fleet.repo.',
  'fleet.runner.',
  'fleet.budget.',
  'fleet.enrollment.',
  'fleet.credential.',
  // C10 US-005: a project provider key is the same secret as a GLOBAL one, only narrower in reach.
  'project.credential.',
  'fleet.secret.',
  'project.secret.',
  'fleet.job.shell.',
  'thread.mode.',
];

/** Credential writes that can return a raw secret or credential. */
export const CREDENTIAL_KEYS: ReadonlySet<string> = new Set(['agent.create', 'agent.key.rotate', 'user.create']);

/**
 * `proposed_key` → `catalog_scope` from
 * `docs/superpowers/specs/2026-10-18-permission-action-inventory.tsv`, in file order, with the
 * duplicate rows of a key collapsed into one scope list. A cell holding several keys is split on `;`.
 */
const INVENTORY_SCOPE_ROWS: Readonly<Record<string, readonly InventoryScope[]>> = {
  'agent.create': ['global'],
  'agent.read': ['global', 'project'],
  'agent.self.read': ['own'],
  'agent.pickup': ['project'],
  'agent.update': ['global'],
  'agent.capabilities.update': ['global'],
  'agent.delete': ['global'],
  'agent.key.rotate': ['global'],
  'auth.register': ['public'],
  'auth.registration.read': ['public'],
  'session.login': ['public'],
  'session.refresh': ['public'],
  'session.password.reset.request': ['public'],
  'session.password.reset.confirm': ['public'],
  'auth.me.read': ['own'],
  'session.logout': ['own'],
  'session.password.change': ['own'],
  'ci.webhook.ingest': ['public'],
  'codeintel.index.write': ['project'],
  'codeintel.read': ['project'],
  'comment.create': ['project'],
  'comment.read': ['project'],
  'comment.update': ['global'],
  'comment.delete': ['global'],
  'context.read': ['project'],
  'context.query': ['project'],
  'fleet.activity.read': ['project'],
  'fleet.analytics.read': ['global', 'project'],
  'fleet.analytics.delete': ['global'],
  'runner.bundle.upload': ['runner'],
  'fleet.job.bundle.read': ['project'],
  'mcp.access': ['implicit'],
  'runner.tool.call': ['runner'],
  'fleet.budget.read': ['global', 'project'],
  'fleet.budget.create': ['global', 'project'],
  'fleet.budget.update': ['global', 'project'],
  'fleet.budget.delete': ['global', 'project'],
  'fleet.budget.resume': ['global', 'project'],
  'fleet.credential.read': ['global'],
  'fleet.dashboard.read': ['global', 'project'],
  'fleet.ingest.read': ['global'],
  'fleet.ingest.backfill': ['global'],
  'fleet.ingest.rerun': ['global'],
  'fleet.job.dispatch': ['project'],
  'fleet.job.rule': ['project'],
  'fleet.job.cancel': ['project'],
  'fleet.job.requeue': ['project'],
  'fleet.job.read': ['project'],
  'fleet.knowledge.read': ['project'],
  'fleet.knowledge.patterns.update': ['project'],
  'fleet.knowledge.repo.reindex': ['project'],
  'fleet.job.logs.read': ['project'],
  'runner.log.append': ['runner'],
  'testhook.nax-files.seed': ['global'],
  'fleet.job.config.read': ['project'],
  'fleet.repo.config.read': ['project'],
  'fleet.job.config.edit': ['project'],
  'fleet.repo.drift.check': ['project'],
  'runner.config.read': ['runner'],
  'fleet.repo.read': ['global', 'project'],
  'fleet.repo.create': ['global'],
  'fleet.repo.check': ['global'],
  'fleet.repo.review.configure': ['global'],
  'fleet.repo.delete': ['global'],
  // US-005 (GitLab parity F1): the rotation of a repo's stored GitLab tokens. Its own key, so a grant
  // for the other repo writes never reaches the secrets a repo's jobs authenticate with.
  'fleet.repo.credentials.update': ['global'],
  'fleet.enrollment.create': ['global'],
  'fleet.enrollment.read': ['global'],
  'fleet.runner.read': ['runner', 'project'],
  'runner.enroll': ['runner'],
  'runner.self.read': ['runner'],
  'fleet.runner.update': ['runner'],
  'fleet.runner.delete': ['runner'],
  'testhook.schedule.fire': ['global'],
  'fleet.schedule.read': ['project'],
  'fleet.schedule.create': ['project'],
  'fleet.schedule.update': ['project'],
  'fleet.schedule.delete': ['project'],
  'runner.sync': ['runner', 'project'],
  'thread.create': ['project'],
  'thread.read': ['project'],
  'thread.cap.update': ['project', 'own'],
  'thread.plan': ['project'],
  'thread.run': ['project'],
  'thread.stop': ['project', 'own'],
  'thread.end-session': ['project', 'own'],
  'thread.answer': ['project', 'own'],
  'thread.archive': ['project'],
  'thread.publish': ['project'],
  'thread.discard': ['project'],
  'thread.message.send': ['project'],
  'thread.workspace.create': ['own'],
  'thread.workspace.read': ['own'],
  'thread.workspace.message.send': ['own'],
  'thread.workspace.archive': ['own'],
  'fleet.ticket-job.read': ['project'],
  'fleet.ticket-job.unlink': ['project'],
  'health.read': ['public'],
  'home.read': ['own'],
  'label.create': ['project'],
  'label.read': ['project'],
  'label.update': ['project'],
  'label.delete': ['project'],
  'ticket.label.assign': ['project'],
  'ticket.label.remove': ['project'],
  'memory.read': ['project'],
  'memory.extract': ['own'],
  'memory.decision.record': ['project', 'own'],
  'memory.decision.retire': ['project'],
  'memory.create': ['project', 'own'],
  'timeline.read': ['project'],
  'admin.slo.read': ['global'],
  'notification.read': ['own'],
  'notification.mark-read': ['own'],
  'notification.preference.read': ['own'],
  'notification.preference.update': ['own'],
  'ticket.watch.read': ['project'],
  'ticket.watch.set': ['project'],
  'ticket.watch.unset': ['project'],
  'outbox.read': ['global'],
  'outbox.retry': ['global'],
  'project.assignee.read': ['project'],
  'invite.read': ['project'],
  'invite.create': ['project'],
  'invite.resend': ['project'],
  'invite.cancel': ['project'],
  'invite.preview': ['public'],
  'invite.accept': ['public'],
  'member.read': ['project'],
  'member.add': ['project'],
  // The members PATCH route folded `member.role.update` into `role.binding.manage` (US-001).
  'role.binding.manage': ['project'],
  'member.remove': ['project'],
  'project.create': ['global'],
  'project.read': ['global', 'project'],
  'project.ci-token.read': ['project'],
  'project.update': ['project'],
  'project.delete': ['project'],
  'codeintel.impact.read': ['project'],
  'project.agent.read': ['project'],
  'kb.document.add': ['project'],
  'kb.read': ['project'],
  'kb.document.delete': ['project'],
  'kb.search': ['project'],
  'kb.graphify.import': ['project'],
  'kb.optimize': ['project'],
  'retrieval.evaluate': ['project'],
  'skill.source.read': ['global'],
  'skill.source.create': ['global'],
  'skill.source.update': ['global'],
  'skill.source.delete': ['global'],
  'skill.project.read': ['project'],
  'skill.project.enable': ['project'],
  'skill.project.disable': ['project'],
  'ticket.link.add': ['project'],
  'ticket.link.read': ['project'],
  'ticket.link.remove': ['project'],
  'ticket.create': ['project'],
  'ticket.read': ['project'],
  'ticket.update': ['project'],
  'ticket.delete': ['project'],
  'ticket.assign': ['project'],
  'ticket.transition.verify': ['project'],
  'ticket.transition.start': ['project'],
  'ticket.transition.fix': ['project'],
  'ticket.transition.verify-fix.approve': ['project'],
  'ticket.transition.verify-fix.return': ['project'],
  'ticket.transition.close': ['project'],
  'ticket.transition.reject': ['project'],
  'ticket.transition.stop': ['project'],
  'user.read': ['global'],
  'user.create': ['global'],
  'user.update': ['global'],
  'vcs.webhook.ingest': ['public'],
  'vcs.connection.create': ['project'],
  'vcs.connection.read': ['project'],
  'vcs.connection.update': ['project'],
  'vcs.connection.delete': ['project'],
  'vcs.connection.test': ['project'],
  'vcs.webhook-secret.rotate': ['project'],
  'vcs.sync.issue': ['project'],
  'vcs.sync.all': ['project'],
  'vcs.sync.pr': ['project'],
  'webhook.create': ['project'],
  'webhook.read': ['project'],
  'webhook.update': ['project'],
  'webhook.delete': ['global', 'project'],
  'assistant.action.read': ['implicit'],
  'system.email.dispatch': ['system'],
  'system.approval.expire': ['system'],
  'system.budget.window-reset': ['system'],
  'system.ingest.drain': ['system'],
  'system.knowledge.poll': ['system'],
  'system.knowledge.index': ['system'],
  'system.log.retention': ['system'],
  'system.enrollment.retention': ['system'],
  'system.schedule.dispatch': ['system'],
  'system.pr-review.dispatch': ['system'],
  'system.pr-fix.follow-up': ['system'],
  'system.project.quiesce': ['system'],
  'system.review.decision': ['system'],
  'system.job.crash-silent-runner': ['system'],
  'system.ticket-link.pr-refresh': ['system'],
  'system.health.detect': ['system'],
  'system.memory.govern': ['system'],
  'system.notification.retention': ['system'],
  'system.outbox.retention': ['system'],
  'system.rag.optimize': ['system'],
  'system.vcs.poll-issues': ['system'],
  'system.vcs.pr-merge-transition': ['system'],
  'system.vcs.webhook-intake': ['system'],
  'system.ci.ticket-create': ['system'],
  'system.webhook.deliver': ['system'],
  'system.memory.extract-from-event': ['system'],
  'system.kb.ticket-index': ['system'],
  'system.entity-graph.write': ['system'],
  'system.codeintel.index-commit': ['system'],
  'system.notification.ticket': ['system'],
  'system.notification.fleet': ['system'],
  'system.thread.ingest': ['system'],
  'system.outbox.dispatch': ['system'],
};

/** Rules 1-4: what kind of principal a key belongs to. Everything else is a role key. */
function classifyAccess(key: string): PermissionAccess {
  if (key.startsWith('runner.')) return 'runner';
  if (key.startsWith('system.')) return 'system';
  if (PUBLIC_KEYS.has(key)) return 'public';
  if (IMPLICIT_KEYS.has(key)) return 'implicit';
  return 'role';
}

/**
 * Scope for a role key: ownable keys are scope-agnostic (`any`), and otherwise only the TSV's
 * `project` rows and its `global`/`runner` rows are read. `system`, `public` and `implicit` rows say
 * nothing about a role, and an `own` row means the key can be granted for the caller's own rows in
 * either role scope.
 */
function deriveScope(key: string, access: PermissionAccess, ownable: boolean): KeyScope {
  if (access !== 'role' || ownable) return 'any';

  const rows = INVENTORY_SCOPE_ROWS[key];
  if (rows === undefined) {
    const declared = NEW_KEY_SCOPES[key];
    if (declared === undefined) {
      throw new Error(`permission catalog: '${key}' has no inventory row and no declared scope`);
    }
    return declared;
  }

  const global = rows.includes('global') || rows.includes('runner');
  const project = rows.includes('project');
  if (rows.includes('own') || (global && project)) return 'any';
  if (project) return 'project';
  if (global) return 'global';
  return 'any';
}

/** Keys that grant project membership or invite roles; all require a human approval floor. */
export const ROLE_GRANT_KEYS: ReadonlySet<string> = new Set(['member.add', 'invite.create', 'invite.resend']);

/** Keys whose spend or account-write risk requires agent approval by default. */
export const SPEND_AND_ACCOUNT_WRITE_KEYS: ReadonlySet<string> = new Set([
  'fleet.job.dispatch',
  'fleet.job.config.edit',
  'fleet.schedule.create',
  'user.update',
]);

/** Risk, first match wins: role and policy keys, then reads, then deletes/removes and high-risk writes. */
function classifyRisk(key: string): PermissionRisk {
  if (key === 'fleet.thread.preapprove') return 'critical';
  if (key === 'fleet.flow.start') return 'critical';
  if (key === 'fleet.mission.start') return 'critical';
  // missions-limits US-002: raising a mission's budget or phases, or changing its models, is critical, so a person
  // always decides.
  if (key === 'fleet.mission.extend') return 'critical';
  // missions merge US-002: merging a mission's checkpoint into the default branch is critical, so an
  // agent's request is floored at a person and no policy can lower it.
  if (key === 'fleet.repo.mission.merge') return 'critical';
  // operator-ci-rerun US-002: letting koda rerun CI by itself is critical, so an agent's request is
  // floored at a person and no policy can lower it.
  if (key === 'fleet.repo.ci.rerun') return 'critical';
  if (ROLE_GRANT_KEYS.has(key) || key.startsWith('role.') || key.startsWith('approval.policy.')) return 'critical';
  if (SPEND_AND_ACCOUNT_WRITE_KEYS.has(key)) return 'high';
  if (isReadKey(key)) return 'low';
  if (CREDENTIAL_KEYS.has(key)) return 'high';
  const last = key.slice(key.lastIndexOf('.') + 1);
  if (last === 'delete' || last === 'remove') return 'high';
  if (HIGH_RISK_PREFIXES.some((prefix) => key.startsWith(prefix))) return 'high';
  return 'medium';
}

/** POST-shaped read actions whose names do not end in `.read`. */
export const READ_ACTION_KEYS: ReadonlySet<string> = new Set([
  'kb.search',
  'context.query',
  'retrieval.evaluate',
]);

/** Read keys are low risk and never approvable (design §4). */
export function isReadKey(key: string): boolean {
  return key.slice(key.lastIndexOf('.') + 1) === 'read' || READ_ACTION_KEYS.has(key);
}

/** Test-hook permissions cannot be approved because their routes are unreachable in production. */
export const TEST_HOOK_KEYS: ReadonlySet<string> = new Set([
  'testhook.schedule.fire',
  'testhook.nax-files.seed',
]);

/**
 * thread-images US-003: writes that are never approved, beside the test-hook keys. An image upload is
 * a `medium`-risk write by name, which the risk-derived formula alone would make approvable — but an
 * upload stores bytes and nothing else, and neither upload route is approval-gated (spec §"API: upload").
 */
export const NON_APPROVABLE_KEYS: ReadonlySet<string> = new Set([
  'project.mcp.connect',
  'thread.image.upload',
  'thread.workspace.image.upload',
  // mocks-core: a mock write stores a preview file and is not approval-gated.
  'mock.create',
  // mock-comments: a comment is discussion on a preview and is not approval-gated.
  'mock.comment',
  // mock-approval-manage: managing a mock is housekeeping on a preview and is not approval-gated.
  'mock.manage',
  // mock-workspace-threads: the same writes on a person's own workspace mocks.
  'mock.workspace.create',
  'mock.workspace.comment',
  'mock.workspace.manage',
  // secret-store-core: the secret routes need a fresh proof of identity from a person and are not
  // approval-gated.
  'fleet.secret.create',
  'fleet.secret.update',
  'fleet.secret.delete',
  'project.secret.create',
  'project.secret.update',
  'project.secret.delete',
]);

/** Keys whose decision needs the decider's input, so nobody-asked (`none`) cannot run them. */
const DECIDER_INPUT_KEYS: ReadonlySet<string> = new Set(['fleet.budget.override']);

function buildEntry(key: string): PermissionCatalogEntry {
  const access = classifyAccess(key);
  const ownable = access === 'role' && OWNABLE_KEYS.has(key);
  const risk = classifyRisk(key);
  const approvable = access === 'role' && risk !== 'low' && !isReadKey(key) && !TEST_HOOK_KEYS.has(key) && !NON_APPROVABLE_KEYS.has(key);

  return {
    key,
    scope: deriveScope(key, access, ownable),
    access,
    risk,
    principals: key === OWNER_BINDING_KEY ? ['user'] : ['user', 'agent'],
    ownable,
    approval: {
      approvable,
      floor: !approvable ? 'none' : risk === 'critical' ? 'human' : DECIDER_INPUT_KEYS.has(key) ? 'self' : 'none',
      default: !approvable ? 'none' : risk === 'critical' ? 'human' : risk === 'high' ? 'agent' : 'none',
    },
  };
}

const CATALOG_KEYS: readonly string[] = [...Object.keys(INVENTORY_SCOPE_ROWS), ...NEW_KEYS];

/** Every key, in inventory order followed by the keys the design adds. */
export const PERMISSION_CATALOG: readonly PermissionCatalogEntry[] = CATALOG_KEYS.map(buildEntry);

const CATALOG_BY_KEY: ReadonlyMap<string, PermissionCatalogEntry> = new Map(
  PERMISSION_CATALOG.map((entry) => [entry.key, entry]),
);

export function findCatalogEntry(key: string): PermissionCatalogEntry | undefined {
  return CATALOG_BY_KEY.get(key);
}
