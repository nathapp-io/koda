import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { bookkeeping } from '../action-context/audit-coverage';
import { currentContext, runWithActionContext, type ActionApproval, type ActionContext } from '../action-context/action-context';
import { findCatalogEntry, type ApprovalMode } from '../permissions/catalog';
import { ApprovalRequestEvents } from './approval-request-events';
import { ApprovalCommandRegistry } from './approval-command.registry';
import type { ApprovalCommand } from './approval-command.registry';
import { approvalInputHash, freezeApprovalInput } from './approval-input';
import { canonicalJson } from './canonical-json';
import { ApprovalPolicyResolver, type ApprovalSubject, type ResolvedApproval } from './approval-policy.resolver';
import {
  APPROVAL_REQUEST_REPOSITORY,
  DEFAULT_APPROVAL_TIMEOUT_SEC,
  type ApprovalRequestRecord,
} from './domain/approval.domain';
import { UnregisteredApprovalCommandError } from './domain/approval.errors';
import { APPROVAL_MODE_RANK } from './domain/approval-mode';
import type { PendingApprovalMatch, PrismaApprovalRequestRepository } from './prisma-approval-request.repository';

export type GateOutcome<TResult> =
  | { status: 'executed'; result: TResult; approval: ActionApproval }
  | { status: 'pending'; request: ApprovalRequestRecord };

/** No policy names a setting, so the request carries these (the catalog has no per-key defaults). */
const NO_POLICY_ON_TIMEOUT: ApprovalRequestRecord['onTimeout'] = 'reject';

/**
 * The gate's request seam: the duplicate lookup, the insert of one pending request, the opening-time
 * ticket capture of an edit, and the cancellation of a duplicate that no longer satisfies the call
 * (whole-branch fix B1).
 */
type RequestStore = Pick<
  PrismaApprovalRequestRepository,
  'create' | 'findPendingDuplicate' | 'transition' | 'captureTicketBefore'
>;

/**
 * The input a request stores and hashes for `command`, before it is frozen (US-001 of `gate-secret`).
 *
 * A command with no `redeem`, or a redeem command with no `redact`, stores its parsed input whole. A
 * declared `redact` answers the stored form — the input minus its secrets — and a `redact` that
 * answers nothing is a broken redaction: it throws rather than letting the secret through, so neither
 * the row nor the hash ever carries it. The gate and `ApprovalExecutionService.redeem` both use this,
 * so the hash a redemption compares against is the hash the gate wrote.
 */
export function redeemStored(command: Pick<ApprovalCommand, 'key' | 'redeem'>, parsed: unknown): unknown {
  const redact = command.redeem?.redact;
  if (redact === undefined) return parsed;

  const stored = redact(parsed);
  if (stored === null || stored === undefined) {
    throw new Error(`approval redeem redact returned no input: ${command.key}`);
  }

  return stored;
}

/**
 * US-004: whether the request redeems.
 *
 * A command that redeems always does — its stored input holds no secret, so it cannot run on
 * approval. A command that redeems only when its redaction removed something does so exactly when
 * the stored form differs from the caller's input: the body without a secret keeps the ordinary
 * flow, and the body with one waits for the requester to redeem it.
 */
function requestRedeems(
  command: Pick<ApprovalCommand, 'redeem'>,
  redacted: unknown,
  parsed: unknown,
): boolean {
  if (command.redeem === undefined) return false;
  if (command.redeem.onlyWhenRedacted !== true) return true;
  return canonicalJson(redacted) !== canonicalJson(parsed);
}

@Injectable()
export class ApprovalGate {
  constructor(
    private readonly registry: ApprovalCommandRegistry,
    @Inject(ApprovalPolicyResolver) private readonly resolver: Pick<ApprovalPolicyResolver, 'resolve'>,
    @Inject(APPROVAL_REQUEST_REPOSITORY) private readonly requests: RequestStore,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly events: ApprovalRequestEvents,
  ) {}

  async gate<TResult>(
    key: string,
    input: unknown,
    opts: {
      projectId: string | null;
      variant?: string;
      alsoKeys?: readonly string[];
      minMode?: ApprovalMode;
      /**
       * Whether a policy that asks opens an approval request even when the caller is a human.
       * Defaults to false: a human acting directly satisfies any mode (P3 design §4, decision 8).
       * A route that asks for the opposite sets it: the write it guards is one a policy may want a
       * second pair of eyes for, so the asking policy — not the caller's own humanity — decides.
       */
      askEvenForHumans?: boolean;
    },
    now?: Date,
  ): Promise<GateOutcome<TResult>> {
    const command = this.registry.get(key, opts.variant);
    if (command === undefined) throw new UnregisteredApprovalCommandError(key);

    const context = currentContext();
    if (context === undefined) throw new Error('approval gate needs an action context');

    const { actor } = context;
    let subject: ApprovalSubject;
    // The actor the request row attributes the ask to: the subject's principal for USER/AGENT, and
    // the system component for the assistant (which acts on behalf of a principal).
    let requestActorType: ApprovalRequestRecord['actor']['type'];
    if (actor.type === 'USER' || actor.type === 'AGENT') {
      subject = { type: actor.type, id: actor.id };
      requestActorType = actor.type;
    } else if (actor.type === 'SYSTEM' && actor.id === 'assistant' && context.onBehalfOf !== undefined) {
      subject = { type: 'ASSISTANT', id: 'assistant' };
      requestActorType = 'SYSTEM';
    } else {
      throw new Error(`approval gate cannot gate actor ${actor.type}/${actor.id}`);
    }

    const parsed = command.parse(input);
    if (parsed === undefined || parsed === null) throw new Error(`approval command parse returned no input: ${key}`);
    if (findCatalogEntry(key)?.scope === 'project' && opts.projectId === null) {
      throw new Error(`approval gate needs a project for key ${key}`);
    }

    const keys = opts.alsoKeys !== undefined && opts.alsoKeys.length > 0 ? [key, ...opts.alsoKeys] : [key];
    const resolutions = await Promise.all(keys.map((resolutionKey) =>
      this.resolver.resolve({ key: resolutionKey, projectId: opts.projectId, subject }),
    ));
    // Reduce strictly on rank so ties retain the primary (first) resolution and all policy flags
    // come from the same winning resolution as its mode.
    let resolved = resolutions.reduce((winner, candidate) =>
      APPROVAL_MODE_RANK[candidate.mode] > APPROVAL_MODE_RANK[winner.mode] ? candidate : winner,
    );
    if (
      opts.minMode !== undefined &&
      resolved.source !== 'not-approvable' &&
      APPROVAL_MODE_RANK[opts.minMode] > APPROVAL_MODE_RANK[resolved.mode]
    ) {
      resolved = { mode: opts.minMode, floor: resolved.floor, policy: null, source: 'default' };
    }
    let approval: ActionApproval;
    if (resolved.mode === 'none') {
      approval = { requiredMode: 'none', satisfiedBy: 'none' };
    } else if (subject.type === 'USER' && opts.askEvenForHumans !== true) {
      // Direct humans satisfy every mode, regardless of request-decision policy flags.
      approval = { requiredMode: resolved.mode, satisfiedBy: 'human', approverType: 'USER', approverId: actor.id };
    } else {
      const request = await this.openRequest(
        { command, key, projectId: opts.projectId, variant: opts.variant, parsed, resolved, context, actorType: requestActorType },
        now ?? new Date(),
      );
      return { status: 'pending', request };
    }

    const result = await runWithActionContext({ ...context, approval }, () => command.execute(parsed));
    // The registry erases result types; the caller chooses TResult for its registered command.
    return { status: 'executed', result: result as TResult, approval };
  }

  /**
   * Step 7 of the gate: the request a non-human call waits on. A still-pending request for the same
   * actor, on-behalf-of principal, key, variant, project and frozen input is that request — an agent
   * that retries gets the one it already opened instead of flooding the inbox. Two identical calls
   * racing each other can still open two (check-then-insert, no unique index); each is then decided
   * on its own.
   *
   * Whole-branch fix B1: that identity is not enough — the duplicate must also be as strict as this
   * call's resolution. A duplicate that is weaker (a lower `requiredMode`, or a policy where this call
   * resolved without one) is superseded and replaced, so a contextual minimum can never be answered
   * with an ask opened before it applied.
   */
  private async openRequest(
    opened: {
      /** The command the request runs; its `redeem` decides what is stored and the record's flag. */
      command: ApprovalCommand;
      key: string;
      projectId: string | null;
      /** The command's variant (US-001): absent for the key's primary command. */
      variant: string | undefined;
      parsed: unknown;
      resolved: ResolvedApproval;
      context: ActionContext;
      actorType: ApprovalRequestRecord['actor']['type'];
    },
    now: Date,
  ): Promise<ApprovalRequestRecord> {
    const { command, key, projectId, variant, resolved, context, actorType } = opened;
    // Freeze once: the snapshot the row stores is exactly the value the hash describes. A redeem
    // command stores and hashes its redacted input, so neither the row nor the hash carries a secret.
    const redacted = redeemStored(command, opened.parsed);
    const input = freezeApprovalInput(redacted);
    const inputHash = approvalInputHash(input);
    const duplicate: PendingApprovalMatch = {
      actorType,
      actorId: context.actor.id,
      onBehalfOfType: context.onBehalfOf?.type ?? null,
      onBehalfOfId: context.onBehalfOf?.id ?? null,
      permissionKey: key,
      projectId,
      inputHash,
      // The pair, not the key: a variant of the same key with the same input is a different ask.
      variant: variant ?? null,
    };

    const pending = await this.requests.findPendingDuplicate(duplicate, now);
    // A duplicate is only this ask while it is at least as strict as what this call resolved to. The
    // contextual minimum (`minMode`) can raise a call above what an earlier identical call needed —
    // a self-mode ask opened for someone else's fix, then the caller's own fix — and reusing that
    // weaker pending request would hand back a mode this call must not accept.
    const weakening = pending !== null && !satisfiesResolution(pending, resolved) ? pending : null;
    if (pending !== null && weakening === null) return pending;

    // The ApprovalRequest row is itself the record of the ask, so opening it is bookkeeping: no
    // audit entry, and the write does not count against the entry point's audit coverage.
    return bookkeeping('approval.request-open', () => this.txManager.run(async () => {
      // The weaker duplicate is superseded in the transaction that opens its replacement, so the
      // inbox shows one live ask and the stale one can no longer be decided into an execution.
      if (weakening !== null) {
        const cancelled = await this.requests.transition(weakening.id, 'pending', { status: 'cancelled', settledAt: now });
        if (cancelled !== null) await this.events.record(cancelled);
      }
      const created = await this.requests.create(
        newRequest({
          key, projectId, variant, resolved, context, actorType, input, inputHash,
          redeem: requestRedeems(command, redacted, opened.parsed),
        }, now),
      );
      // SPEC approval-previews US-001: the opening values of the fields this edit submits, in the same
      // transaction, so a capture that fails aborts the ask rather than leaving a request whose comparison
      // has no originals. The repository decides what is capturable: anything it cannot read as an edit
      // (a create, a closure, a redeem, a contradictory wrapper, an unresolvable ticket) opens as before.
      await this.requests.captureTicketBefore(created);
      await this.events.record(created);
      return created;
    }));
  }
}

/**
 * Whether a still-pending request from an earlier identical call represents this one.
 *
 * Two things must hold. The request must be at least as strict as the resolution this call reached:
 * a weaker `requiredMode` is exactly the bypass a contextual minimum exists to stop. And a resolution
 * raised by `minMode` carries no policy on purpose — its no-policy defaults (`onTimeout: 'reject'`)
 * must not be replaced by a duplicate's policy, which could release it on timeout.
 */
function satisfiesResolution(pending: ApprovalRequestRecord, resolved: ResolvedApproval): boolean {
  if (APPROVAL_MODE_RANK[pending.requiredMode] < APPROVAL_MODE_RANK[resolved.mode]) return false;
  return resolved.policy !== null || pending.policyId === null;
}

/**
 * The row an open writes. The policy's settings are copied, not referenced: a later policy edit
 * leaves this request's mode, timeout and flags as they were when the caller was asked. `input` is
 * the frozen snapshot its `inputHash` was computed from.
 */
function newRequest(
  opened: {
    key: string;
    projectId: string | null;
    variant: string | undefined;
    resolved: ResolvedApproval;
    context: ActionContext;
    actorType: ApprovalRequestRecord['actor']['type'];
    input: unknown;
    inputHash: string;
    /** Whether the request redeems: the command's mode, narrowed by what its redaction removed. */
    redeem: boolean;
  },
  now: Date,
): ApprovalRequestRecord {
  const { key, projectId, variant, resolved, context, actorType, input, inputHash, redeem } = opened;
  const { policy } = resolved;
  const timeoutSec = policy?.timeoutSec ?? DEFAULT_APPROVAL_TIMEOUT_SEC;

  return {
    id: randomUUID(),
    permissionKey: key,
    // Absent, never `undefined`: the record doubles as the null-variant check its readers rely on.
    ...(variant === undefined ? {} : { variant }),
    // Absent unless the request redeems: the record doubles as the false check its readers rely on.
    ...(redeem ? { redeem: true as const } : {}),
    projectId,
    actor: { type: actorType, id: context.actor.id },
    onBehalfOf: context.onBehalfOf ?? null,
    origin: context.origin,
    correlationId: context.correlationId,
    input,
    inputHash,
    requiredMode: resolved.mode,
    policyId: policy?.id ?? null,
    onTimeout: policy?.onTimeout ?? NO_POLICY_ON_TIMEOUT,
    approverMustHoldAction: policy?.approverMustHoldAction ?? true,
    requireDistinctApprover: policy?.requireDistinctApprover ?? false,
    status: 'pending',
    satisfiedBy: null,
    approverType: null,
    approverId: null,
    expiresAt: new Date(now.getTime() + timeoutSec * 1000),
    decidedAt: null,
    settledAt: null,
    result: null,
    createdAt: now,
  };
}
