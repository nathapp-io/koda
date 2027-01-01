import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import type { AgentPrincipal, UserPrincipal } from '../../auth/principal/koda-principal.types';
import { PROFILE_NAME_RE } from '../common/capabilities';
import { RESERVED_PROFILE_PREFIX } from '../jobs/dispatch-input';
import { AutoReviewException } from './auto-review.exception';
import { CiRerunChangedException, CiRerunException } from './ci-rerun.exception';
import { ReleaseWatchException } from './release-watch.exception';
import { FixChecksException } from './fix-checks.exception';
import { FixUnprotectedException } from './fix-unprotected.exception';
import { MissionMergeException } from './mission-merge.exception';
import type { AutoReviewPatch, CommentCommandPatch } from './domain/fleet-repo.domain';
import { PermissionService } from '../../permissions/permission.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import type { IPageOption } from '@nathapp/nestjs-common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import type { IPageResult } from '@nathapp/nestjs-data';
import { remapPage } from '../../common/dto/koda-page.query';
import { committedEffect, withCommittedEffects } from '../../common/committed-effects';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { GITLAB_DEVELOPER_ACCESS, GitLabAccessChecker } from '../git-broker/gitlab-access-checker';
import { GitLabRepoCredentials, type GitLabCredentialInput, type GitLabCredentialTokenInput } from '../git-broker/gitlab-repo-credentials';
import { GitTokenBroker } from '../git-broker/git-token.broker';
import { assertGitLabHostAllowed, gitlabApiBase, isClassifiableGitLabHost, parseGitLabHost } from '../git-broker/gitlab-host';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import type { RepoCheckReason } from '../git-broker/repo-check.exception';
import type { GitLabTokenKind } from '../git-broker/prisma-gitlab-credential.repository';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import { EMAIL_CFG, type IEmailConfig } from '../../config/email.config';
import { FLEET_REPO_REPOSITORY, IFleetRepoRepository } from './domain/fleet-repo.domain';
import type { FleetReviewSettingValue } from '../reviews/review-timing';
import { gitLabRemoteIdentities } from './gitlab-remote-identity';
import type { FleetRepoRecord } from './domain/fleet-repo.domain';
import { CreateFleetRepoDto } from './dto/create-fleet-repo.dto';
import { FleetRepoDto, RuleOverrideDto } from './dto/fleet-repo.dto';
import { ruleOverrideSha256, validateRuleOverride } from './rule-override';
import { UpdateAutoReviewDto } from './dto/update-auto-review.dto';
import { UpdateFixChecksDto } from './dto/update-fix-checks.dto';
import type { UpdateFixUnprotectedDto } from './dto/update-fix-unprotected.dto';
import type { UpdateMissionMergeDto } from './dto/update-mission-merge.dto';
import type { UpdateCiRerunDto } from './dto/update-ci-rerun.dto';
import { UpdateReleaseWatchDto } from './dto/update-release-watch.dto';
import { RELEASE_WATCH_DAYS_DEFAULT } from './domain/release-watch';
import { UpdateCommentCommandsDto } from './dto/update-comment-commands.dto';
import { assertRotationGiven, type UpdateGitlabCredentialsDto } from './dto/update-gitlab-credentials.dto';
import { RepoCheckResultDto } from './dto/repo-check-result.dto';
import { GitlabWebhookSecretDto } from './dto/gitlab-webhook-secret.dto';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { AfterCommitService } from '../../permissions/after-commit.service';
import { SecretValueCleaner } from '../secrets/secret-value-cleaner';
import { CiSyncTokenRefReader } from '../ci-sync/ci-sync-token-ref.reader';
import { fleetWebhookBaseUrl } from '../reviews/review-webhook-url';

/** US-006: the delivery route of one repo's GitLab review webhook, under the public base URL. */
const GITLAB_WEBHOOK_PATH = '/fleet/webhooks/gitlab';

/**
 * What the registration check answered: the canonical identity of the repo, the host it lives on,
 * the credential to store with it and the audit summary of the write.
 */
interface VerifiedRepo {
  provider: 'github' | 'gitlab';
  owner: string;
  name: string;
  defaultBranch: string;
  installationId: bigint | null;
  /** The host a GitLab repo lives on; absent for a GitHub repo, whose column default names it. */
  host?: string;
  /** The credential to store in the create's own transaction; absent for a GitHub repo. */
  credential?: GitLabCredentialInput;
  /** The audit summary of the registration. */
  summary: string;
}

/** The repository facts the check before a flow start reads (`findFlowRepo`). */
export type FlowRepo = Pick<FleetRepoRecord,
  'id' | 'projectId' | 'owner' | 'name' | 'githubInstallationId' | 'defaultBranch' | 'provider' | 'host' | 'fixAllowUnprotected'>
  /** The repo rows of a soft-deleted project stay: a caller that writes to the forge checks this. */
  & { projectDeleted: boolean };

/**
 * The repository facts a mission reads (`findMissionRepo`): the review projection plus the
 * `missionMerge` switch and the owning project's soft delete. `missionMerge` is always a boolean —
 * an absent column reads as off — so the mission's `mergeAllowed` copies a value and never undefined.
 */
export type MissionRepo = Pick<FleetRepoRecord,
  'id' | 'projectId' | 'owner' | 'name' | 'githubInstallationId' | 'defaultBranch' | 'provider' | 'host'>
  & {
    missionMerge: boolean;
    /** The repo rows of a soft-deleted project stay: the mission engine checks this before it writes. */
    projectDeleted: boolean;
  };

/**
 * What the permission probe of the CI rerun switch proved: that the App may rerun runs of this one
 * repository and installation. The callback the preparation returns compares it with the locked row,
 * so an enable is written only for the repository the probe actually ran against.
 */
interface CiRerunProbe {
  installationId: bigint;
  repoName: string;
}

@Injectable()
export class FleetReposService {
  constructor(
    @Inject(FLEET_REPO_REPOSITORY) private readonly repo: IFleetRepoRepository,
    private readonly github: GitHubAppClient,
    private readonly gitlab: GitLabAccessChecker,
    /** US-004: the per-repo GitLab credential store (the only reader and writer of the tokens). */
    private readonly credentials: GitLabRepoCredentials,
    /** US-005 evicts a repo's cached tokens after a rotation; US-004 only registers a repo. */
    private readonly broker: GitTokenBroker,
    /** The GitLab bot account name: a write token of that account is a bot token. */
    @Inject(FLEET_CFG) private readonly fleetConfig: Pick<IFleetConfig, 'gitlabBotName' | 'webhookPublicUrl'>,
    private readonly activity: FleetActivityService,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly audit: AuditRecorder,
    private readonly permissions: PermissionService,
    /** US-006: the public base URL a repo's GitLab webhook URL hangs off, when fleet's own is unset. */
    @Inject(EMAIL_CFG) private readonly emailConfig: Pick<IEmailConfig, 'webPublicUrl'>,
    /** secret-store-core: a deleted repo's secret rows cascade away, so their values are removed here. */
    private readonly secretValues: SecretValueCleaner,
    private readonly afterCommit: AfterCommitService,
    /** The repo's GitLab sync token cascades away too; its value is removed with the secrets'. */
    private readonly syncTokens: CiSyncTokenRefReader,
  ) {}

  async create(actorId: string, dto: CreateFleetRepoDto): Promise<FleetRepoDto> {
    return (await this.prepareCreate(actorId, dto))();
  }

  async prepareCreate(actorId: string, dto: CreateFleetRepoDto): Promise<() => Promise<FleetRepoDto>> {
    const project = await this.repo.findProject(dto.projectSlug);
    if (!project) throw new NotFoundAppException({}, 'projects');

    // Forge checks run before the transaction: no DB transaction is held across HTTP.
    const verified = dto.provider === 'github'
      ? await this.verifyGitHub(dto)
      : await this.verifyGitLab(dto);

    return () => this.txManager.run(async () => {
      const current = await this.repo.findProject(dto.projectSlug);
      if (!current || current.id !== project.id) throw new NotFoundAppException({}, 'projects');
      const row = await this.repo.create({
        projectId: project.id,
        provider: dto.provider,
        owner: verified.owner,
        name: verified.name,
        defaultBranch: verified.defaultBranch,
        githubInstallationId: verified.installationId,
        ...(verified.host === undefined ? {} : { host: verified.host }),
        createdById: actorId,
      });
      // US-004: the credential row is written in the same transaction as the repo, right after it:
      // a repo without its credential is a repo whose jobs cannot read it.
      if (verified.credential !== undefined) {
        await this.credentials.save(row.id, verified.credential);
      }
      await this.activity.record({
        actorType: 'USER', actorId, action: 'repo.created', entityType: 'repo', entityId: row.id,
        payload: { projectId: project.id, provider: row.provider, owner: row.owner, name: row.name },
      });
      await this.audit.record({
        key: 'fleet.repo.create', resourceType: 'fleet-repo', resourceId: row.id, projectId: row.projectId,
        summary: verified.summary,
      });
      // The answer is the stored row, so it carries the credential summary (and its warnings).
      const stored = await this.repo.findById(row.id);
      return FleetRepoDto.from(stored ?? row);
    });
  }

  /** The GitHub registration check: the App proves it can reach the repo. */
  private async verifyGitHub(dto: CreateFleetRepoDto): Promise<VerifiedRepo> {
    const verified = await this.github.verifyRepo(dto.owner, dto.name);
    return {
      provider: 'github',
      owner: verified.owner,
      name: verified.name,
      defaultBranch: verified.defaultBranch,
      installationId: verified.installationId,
      summary: 'registered github',
    };
  }

  /**
   * US-004: the GitLab registration check of a per-repo connection. The two tokens are the body's
   * own, the host is the body's own, and the checks run in a fixed order, so the first refusal is
   * the same for every caller:
   *
   * 1. the encryption key (a deployment without one costs no request at all);
   * 2. the host (canonical, a GitLab instance, and an address outside the deployment);
   * 3. the scopes of both tokens (the write token writes, the read token only reads);
   * 4. the accounts behind both tokens;
   * 5. the project, with the write token (Developer access or above);
   * 6. the project again, with the read token (it must be able to read it).
   *
   * Nothing here writes: the credential row is stored in the create's own transaction.
   */
  private async verifyGitLab(dto: CreateFleetRepoDto): Promise<VerifiedRepo> {
    // The key first: without it no token can be stored, so the request costs nothing.
    this.credentials.assertKeyConfigured();

    const host = parseGitLabHost(dto.host ?? '');
    if (!isClassifiableGitLabHost(host)) throw new RepoCheckException('gitlab_host_unclassified');
    await assertGitLabHostAllowed(host);
    const apiBase = gitlabApiBase(host);

    const writeToken = dto.writeToken;
    const readToken = dto.readToken;
    // The body of a GitLab repo carries both tokens (the DTO refuses one that does not, with a 400
    // before any request). The guard is here so a caller that skipped the pipe cannot reach the
    // forge with half a connection.
    if (writeToken === undefined || readToken === undefined) {
      throw new RepoCheckException('gitlab_scope_missing');
    }

    const connection = await this.verifyGitLabConnection(
      apiBase, `${dto.owner}/${dto.name}`, writeToken, readToken, dto.confirmBotAccount === true,
    );
    return {
      provider: 'gitlab',
      owner: connection.project.owner,
      name: connection.project.name,
      defaultBranch: connection.project.defaultBranch,
      installationId: null,
      host,
      credential: connection.credential,
      summary: connection.writeTokenIsBot
        ? 'registered gitlab'
        : `registered gitlab; write token belongs to a person (${connection.writeUsername})`,
    };
  }

  /**
   * The token, account and project checks both a registration and an initial connection setup make,
   * in the order the refusals have to mean the same thing: the scopes of both tokens (the write token
   * writes, the read token only reads), the accounts behind them, the project (found by `projectRef`
   * with the write token, Developer access or above), and the same project again with the read token.
   */
  private async verifyGitLabConnection(
    apiBase: string,
    projectRef: string,
    writeToken: string,
    readToken: string,
    confirmBotAccount: boolean,
  ) {
    const writeSelf = await this.gitlab.getTokenSelf(apiBase, writeToken);
    if (!writeSelf.scopes.includes('api') || !writeSelf.scopes.includes('write_repository')) {
      throw new RepoCheckException('gitlab_scope_missing');
    }
    const readSelf = await this.gitlab.getTokenSelf(apiBase, readToken);
    if (!readSelf.scopes.includes('read_api') || !readSelf.scopes.includes('read_repository')) {
      throw new RepoCheckException('gitlab_scope_missing');
    }
    // A read token that may also write is refused: the read path would then be a write path.
    if (readSelf.scopes.includes('api') || readSelf.scopes.includes('write_repository')) {
      throw new RepoCheckException('gitlab_read_token_writable');
    }

    const writeUser = await this.gitlab.getCurrentUser(apiBase, writeToken);
    const readUser = await this.gitlab.getCurrentUser(apiBase, readToken);

    const project = await this.gitlab.findProject(apiBase, writeToken, projectRef);
    if (project.accessLevel < GITLAB_DEVELOPER_ACCESS) throw new RepoCheckException('gitlab_access_insufficient');

    // The read token must see the very project the write token named.
    try {
      await this.gitlab.findProject(apiBase, readToken, project.id);
    } catch (error) {
      if (error instanceof RepoCheckException && error.reason === 'repo_not_found') {
        throw new RepoCheckException('gitlab_read_token_no_access');
      }
      throw error;
    }

    const writeTokenIsBot = writeUser.bot === true
      || writeUser.username === this.fleetConfig.gitlabBotName
      || confirmBotAccount;
    const credential: GitLabCredentialInput = {
      gitlabProjectId: project.id,
      read: { token: readToken, userId: readUser.id, username: readUser.username, expiresAt: readSelf.expiresAt },
      write: {
        token: writeToken, userId: writeUser.id, username: writeUser.username,
        expiresAt: writeSelf.expiresAt, isBot: writeTokenIsBot,
      },
    };
    return { project, credential, writeTokenIsBot, writeUsername: writeUser.username };
  }

  async configureAutoReview(principal: UserPrincipal | AgentPrincipal, id: string, dto: UpdateAutoReviewDto): Promise<FleetRepoDto> {
    return this.txManager.run(async () => {
      // A locking read: the timing patch is derived from the stored trigger, so a concurrent write must not
      // land between the read and this write. Without the lock a minutes-only update could validate against
      // an interval row another request had already switched to `instant` (or cleared), leaving minutes
      // stored beside a non-interval trigger — which the invariant forbids.
      const row = await this.repo.lockById(id);
      if (!row) throw new NotFoundAppException({}, 'fleet.repos');
      const patch: AutoReviewPatch = dto.enabled
        ? { autoReview: true }
        : { autoReview: false, autoReviewEnabledById: null, autoReviewEnabledByType: null, autoReviewEnabledAt: null };
      Object.assign(patch, autoReviewTimingPatch(row, dto));

      if (dto.enabled) {
        if (row.provider === 'github' && row.githubInstallationId === null) throw new AutoReviewException('github app required');
        if (row.provider === 'gitlab' && row.gitlabCredential == null) throw new AutoReviewException('gitlab credentials required');
        const profiles = dto.profiles ?? [];
        if (profiles.some((profile) => !PROFILE_NAME_RE.test(profile) || profile.startsWith(RESERVED_PROFILE_PREFIX))) throw new AutoReviewException('profiles');
        if (new Set(profiles).size !== profiles.length) throw new AutoReviewException('duplicate profile');
        const caller = { type: principal.actorType === 'user' ? 'USER' as const : 'AGENT' as const, id: principal.id };
        if (!(await this.permissions.canHoldKey(caller, 'fleet.job.dispatch', { projectId: row.projectId }))) {
          throw new AutoReviewException('caller cannot dispatch in this project');
        }
        if (dto.profiles !== undefined) patch.autoReviewProfiles = [...dto.profiles];
        if (dto.maxCostUsd !== undefined) patch.autoReviewMaxCostUsd = String(dto.maxCostUsd);
        patch.autoReviewEnabledById = principal.id;
        patch.autoReviewEnabledByType = caller.type;
        patch.autoReviewEnabledAt = row.autoReview ? row.autoReviewEnabledAt : new Date();
      }

      const updated = await this.repo.updateAutoReview(id, patch);
      await this.audit.record({
        key: 'fleet.repo.review.configure', resourceType: 'fleet-repo', resourceId: id, projectId: row.projectId,
        summary: dto.enabled ? enabledAutoReviewSummary(patch) : 'disabled',
      });
      return FleetRepoDto.from(updated);
    });
  }

  /**
   * Fleet FIX US-001: the repo-level `fixTrustDetectedChecks` switch (default off). Enabling requires
   * the provider connection koda uses to read and push (a GitHub App installation or stored GitLab
   * credentials); disabling is always allowed. The write and its audit share one transaction.
   *
   * The principal is part of the signature because the approval engine re-enters this method as the
   * requesting actor; the setting records no attribution (unlike auto-review's enabler columns), so it
   * only ever reads the switch.
   */
  async configureFixChecks(principal: UserPrincipal | AgentPrincipal, id: string, dto: UpdateFixChecksDto): Promise<FleetRepoDto> {
    return this.txManager.run(async () => {
      const row = await this.repo.findById(id);
      if (!row) throw new NotFoundAppException({}, 'fleet.repos');
      if (dto.trustDetectedChecks) {
        if (row.provider === 'github' && row.githubInstallationId === null) {
          throw new FixChecksException('github app required');
        }
        if (row.provider === 'gitlab' && row.gitlabCredential == null) {
          throw new FixChecksException('gitlab credentials required');
        }
      }
      const updated = await this.repo.updateFixChecks(id, dto.trustDetectedChecks);
      await this.audit.record({
        key: 'fleet.repo.review.configure', resourceType: 'fleet-repo', resourceId: id, projectId: row.projectId,
        summary: dto.trustDetectedChecks ? 'fix detected checks enabled' : 'fix detected checks disabled',
      });
      return FleetRepoDto.from(updated);
    });
  }

  /**
   * The FIX unprotected-branch override (default off): when on, the git token broker mints FIX write
   * credentials without checking the default branch's protection. Enabling needs a GitHub App
   * installation or stored GitLab credentials; disabling is always allowed. The write and its
   * audit share one transaction, and the principal is in the signature for the approval engine.
   */
  async configureFixUnprotected(principal: UserPrincipal | AgentPrincipal, id: string, dto: UpdateFixUnprotectedDto): Promise<FleetRepoDto> {
    return this.txManager.run(async () => {
      const row = await this.repo.findById(id);
      if (!row) throw new NotFoundAppException({}, 'fleet.repos');
      if (dto.allowUnprotected) {
        if (row.provider === 'github' && row.githubInstallationId === null) {
          throw new FixUnprotectedException('github app required');
        }
        if (row.provider === 'gitlab' && row.gitlabCredential == null) {
          throw new FixUnprotectedException('gitlab credentials required');
        }
      }
      const updated = await this.repo.updateFixUnprotected(id, dto.allowUnprotected);
      await this.audit.record({
        key: 'fleet.repo.fix.unprotected', resourceType: 'fleet-repo', resourceId: id, projectId: row.projectId,
        summary: dto.allowUnprotected ? 'fix on unprotected default branch allowed' : 'fix on unprotected default branch disallowed',
      });
      return FleetRepoDto.from(updated);
    });
  }

  /**
   * Operator CI rerun (US-002): the repo-level `ciRerun` switch (default off) — whether koda may
   * rerun the failed jobs of this repository's timed-out pull-request CI runs.
   *
   * Enabling needs a GitHub repository with an App installation, else 422 `github app required`:
   * a GitLab group has its own rule against automatic retries. It also mints a rerun token before
   * anything is written, to find out whether the App may rerun at all: `app_permissions_insufficient`
   * answers 422 `the GitHub App needs the permission Actions: write`, and the minted token is
   * dropped (it is never stored, logged or returned). Any other failure of the mint is passed on.
   * Disabling is always allowed, and the CI runs the repo stores stay where they are.
   *
   * A switch that already has the value writes nothing and records nothing. Else the write and its
   * one audit entry share the transaction that locks the row with `lockById`, so the value written
   * is the one the row carries when the transaction starts. The mint runs before that transaction:
   * a row lock is never held across a forge request.
   */
  async configureCiRerun(principal: UserPrincipal | AgentPrincipal, id: string, dto: UpdateCiRerunDto): Promise<FleetRepoDto> {
    return (await this.prepareCiRerun(principal, id, dto))();
  }

  /**
   * The forge half of the switch: every read of the repository and the permission probe run here, outside
   * any transaction, and the returned closure is the write. An approval execution calls the closure inside
   * the transaction it owns, so the mint of the rerun token is never made while that transaction — and the
   * approval request's row lock — is open.
   *
   * The probe belongs to the repository row it was made for. A switch that already has the value is a
   * no-op and needs no probe, so the closure checks that every enable it writes is the one this request
   * probed: a disable that landed in between turns it into an enable nobody proved, and it answers 409
   * instead of writing, leaving the caller to ask again.
   */
  async prepareCiRerun(
    principal: UserPrincipal | AgentPrincipal, id: string, dto: UpdateCiRerunDto,
  ): Promise<() => Promise<FleetRepoDto>> {
    const current = await this.repo.findById(id);
    if (!current) throw new NotFoundAppException({}, 'fleet.repos');

    // The probe this request made, and the repository it proved. A switch that already has the value
    // writes nothing and needs no probe, so `probed` stays null for a no-op — and the callback below
    // refuses an enable that would then have no proof behind it.
    let probed: CiRerunProbe | null = null;
    if (dto.enabled && current.ciRerun !== true) {
      if (current.provider !== 'github' || current.githubInstallationId === null) {
        throw new CiRerunException('github app required');
      }
      await this.assertAppMayRerun(current.githubInstallationId, current.name);
      probed = { installationId: current.githubInstallationId, repoName: current.name };
    }

    return async () => this.txManager.run(async () => {
      const row = await this.repo.lockById(id);
      if (!row) throw new NotFoundAppException({}, 'fleet.repos');
      // The switch may have moved while the token was being minted: the locked row decides.
      if ((row.ciRerun === true) === dto.enabled) return FleetRepoDto.from(row);
      if (dto.enabled) {
        // The row may have been re-pointed at a repository the operator cannot rerun for in the meantime.
        if (row.provider !== 'github' || row.githubInstallationId === null) {
          throw new CiRerunException('github app required');
        }
        // Every actual enable is proven, for this repository and this installation. A switch that was
        // already on when this request read the row needed no probe, so a disable that landed in between
        // would otherwise turn this callback into an enable nobody probed. Abort instead: nothing is
        // written, and the caller asks again — the new request probes the locked row.
        if (probed === null || probed.installationId !== row.githubInstallationId || probed.repoName !== row.name) {
          throw new CiRerunChangedException();
        }
      }

      const updated = await this.repo.updateCiRerun(id, {
        ciRerun: dto.enabled,
        ciRerunEnabledAt: dto.enabled ? new Date() : null,
      });
      await this.audit.record({
        key: 'fleet.repo.ci.rerun', resourceType: 'fleet-repo', resourceId: id, projectId: row.projectId,
        summary: dto.enabled ? 'CI rerun allowed' : 'CI rerun disallowed',
      });
      return FleetRepoDto.from(updated);
    });
  }

  /**
   * Operator release watch (US-003): the repo-level `releaseWatch` switch (default off) and the
   * number of days its checks wait (`releaseWatchDays`, 7 at first, 1 to 90).
   *
   * Enabling needs a GitHub repository with an App installation, else 422 `github app required`:
   * koda reads the releases through the GitHub App, and a GitLab repository is out of scope.
   * Switching on stores the moment it was switched on and forgets everything an earlier watch saw —
   * the stored release of the repository and the version, read time and behind-since of its
   * environments — so nothing old is reported under the new switch. Switching off clears the moment
   * and keeps the rest, including the number of days a later switch-on waits with. A number of days
   * that arrives without a switch keeps the stored moment; a request that changes nothing writes
   * nothing and records nothing, so a repeated enable writes no second entry and bumps no time.
   *
   * The write and its one audit entry share the transaction that locks the row with `lockById`, so
   * the decision (changed or not, switch-on or not) is taken on the row the write lands on. There is
   * no forge call: unlike the CI rerun switch, nothing has to be proved before the row is written.
   *
   * The principal is part of the signature because the approval engine re-enters this method as the
   * requesting actor; the switch records no attribution of its own.
   */
  async configureReleaseWatch(principal: UserPrincipal | AgentPrincipal, id: string, dto: UpdateReleaseWatchDto): Promise<FleetRepoDto> {
    return this.txManager.run(async () => {
      const row = await this.repo.lockById(id);
      if (!row) throw new NotFoundAppException({}, 'fleet.repos');
      if (dto.enabled && (row.provider !== 'github' || row.githubInstallationId === null)) {
        throw new ReleaseWatchException('github app required');
      }

      const storedDays = row.releaseWatchDays ?? RELEASE_WATCH_DAYS_DEFAULT;
      // The number of days is checked on every request and stored only while the switch is on: a
      // repository that is switched off keeps the number a later switch-on will wait with.
      const days = dto.enabled ? dto.days ?? storedDays : storedDays;
      // A switch that is already on keeps the moment it was switched on; only a real switch-on takes now.
      const enabledAt = dto.enabled
        ? (row.releaseWatch === true ? row.releaseWatchEnabledAt ?? new Date() : new Date())
        : null;
      const forgetRelease = dto.enabled && row.releaseWatch !== true;
      const unchanged = (row.releaseWatch === true) === dto.enabled
        && days === storedDays
        && sameMoment(row.releaseWatchEnabledAt ?? null, enabledAt);
      if (unchanged) return FleetRepoDto.from(row);

      const updated = await this.repo.updateReleaseWatch(id, {
        releaseWatch: dto.enabled,
        releaseWatchDays: days,
        releaseWatchEnabledAt: enabledAt,
        forgetRelease,
      });
      await this.audit.record({
        key: 'fleet.repo.release.watch', resourceType: 'fleet-repo', resourceId: id, projectId: row.projectId,
        summary: dto.enabled ? `release watch on, ${days} days` : 'release watch off',
      });
      return FleetRepoDto.from(updated);
    });
  }

  /**
   * The App proves it may rerun a run of this repository: a rerun token is minted for the one repo
   * and dropped at once — nothing is written with it here. An App without Actions: write is the one
   * refusal the operator can act on, so it becomes the 422; anything else (an unreachable GitHub, a
   * missing installation) is the caller's to see as it was raised.
   */
  private async assertAppMayRerun(installationId: bigint, repoName: string): Promise<void> {
    try {
      await this.github.mintCiRerunToken(installationId, repoName);
    } catch (error) {
      if (error instanceof RepoCheckException && error.reason === 'app_permissions_insufficient') {
        throw new CiRerunException('the GitHub App needs the permission Actions: write');
      }
      throw error;
    }
  }

  /**
   * US-002 (missions merge): the repo-level `missionMerge` switch (default off). It follows
   * `configureFixUnprotected` — the write and its audit share one transaction — except that missions
   * are GitHub only: enabling needs a GitHub repo with an App installation, and every other repo
   * (a GitLab one included) is refused with the same `github app required` reason. Disabling is
   * always allowed.
   *
   * The principal is part of the signature because the approval engine re-enters this method as the
   * requesting actor; the switch records no attribution, so it only ever reads the value.
   */
  async configureMissionMerge(principal: UserPrincipal | AgentPrincipal, id: string, dto: UpdateMissionMergeDto): Promise<FleetRepoDto> {
    return this.txManager.run(async () => {
      const row = await this.repo.findById(id);
      if (!row) throw new NotFoundAppException({}, 'fleet.repos');
      if (dto.enabled && (row.provider !== 'github' || row.githubInstallationId === null)) {
        throw new MissionMergeException('github app required');
      }
      const updated = await this.repo.updateMissionMerge(id, dto.enabled);
      await this.audit.record({
        key: 'fleet.repo.mission.merge', resourceType: 'fleet-repo', resourceId: id, projectId: row.projectId,
        summary: dto.enabled ? 'mission merge allowed' : 'mission merge disallowed',
      });
      return FleetRepoDto.from(updated);
    });
  }

  /**
   * US-002 (PR comment commands): the repo's own comment-command switch — the opt-in that lets a PR
   * comment ask for a review or a fix. It is off by default and independent of `autoReview`, its
   * trigger, its profiles and its cost cap: turning one on never moves the other.
   *
   * Enabling stores the calling principal as the enabler, with its real type — a command runs on
   * behalf of that principal (identity option B, no forge-account linking), so the row has to say
   * who it was, and the approval engine re-enters this write as the requesting agent, which is then
   * the enabler. A re-enable of a row that is already on keeps the original moment: the timestamp
   * answers "when comment commands were switched on for this repo", not "when this call arrived".
   * Disabling clears the switch and all three attribution columns in one write, because a row with
   * the switch off but an enabler still on it would read as a switch that is on.
   *
   * The write and its audit share one transaction, under the key the other repo review settings ask
   * for; the locking read is what makes the timestamp rule above safe against a concurrent write.
   */
  async configureCommentCommands(principal: UserPrincipal | AgentPrincipal, id: string, dto: UpdateCommentCommandsDto): Promise<FleetRepoDto> {
    return this.txManager.run(async () => {
      const row = await this.repo.lockById(id);
      if (!row) throw new NotFoundAppException({}, 'fleet.repos');
      const patch: CommentCommandPatch = dto.enabled
        ? {
            commentCommands: true,
            commentCommandsEnabledById: principal.id,
            commentCommandsEnabledByType: principal.actorType === 'user' ? 'USER' : 'AGENT',
            commentCommandsEnabledAt: row.commentCommands === true ? (row.commentCommandsEnabledAt ?? new Date()) : new Date(),
          }
        : {
            commentCommands: false,
            commentCommandsEnabledById: null,
            commentCommandsEnabledByType: null,
            commentCommandsEnabledAt: null,
          };

      const updated = await this.repo.updateCommentCommands(id, patch);
      await this.audit.record({
        key: 'fleet.repo.review.configure', resourceType: 'fleet-repo', resourceId: id, projectId: row.projectId,
        summary: dto.enabled ? 'comment commands enabled' : 'comment commands disabled',
      });
      return FleetRepoDto.from(updated);
    });
  }

  /**
   * US-005 (GitLab parity F1): the rotation of a repo's stored GitLab tokens — the way an admin
   * replaces a token that expired, leaked or belongs to the wrong account, because gitlab.com Free
   * offers no per-job project tokens to mint.
   *
   * Either token may be supplied, and only the supplied ones are verified and replaced: the other
   * token keeps its value, its metadata and its invalid mark, and the store clears the invalid mark
   * of the one that changed. The verification order is the registration's, because the refusals have
   * to mean the same thing:
   *
   * 1. the stored connection (a repo without one has no project to verify a token against);
   * 2. the encryption key (a deployment without one costs no request at all);
   * 3. the *stored* host (canonical, a GitLab instance, an address outside the deployment);
   * 4. each supplied token: its scopes, the account behind it, and the stored project id it must
   *    still reach — the write token with Developer access or above, the read token at all.
   *
   * Nothing here holds a transaction across HTTP: the verification runs first, and the write, its
   * audit and the re-read share one transaction afterwards. The broker cache is dropped only after
   * that transaction commits — a rotation that rolled back must not evict the tokens the cache still
   * has to answer with. Concurrent rotations are last-save-wins (out of scope): each of them evicts.
   */
  async rotateGitlabCredentials(id: string, patch: UpdateGitlabCredentialsDto): Promise<FleetRepoDto> {
    return (await this.prepareRotateGitlabCredentials(id, patch))();
  }

  /**
   * The verification half of a rotation: every forge call runs here, outside any transaction, and the
   * returned closure is the write. An approval execution calls the closure inside the transaction it
   * owns, so the forge is never called while that transaction is open.
   *
   * A repo without a credential record (every repo migrated from the single VcsConnection) is set up
   * by the same call when it carries both tokens: the project is found from the stored repo identity
   * and both tokens are verified as at registration. A repo with a record stays pinned to its stored
   * project id. There is no fallback to a VcsConnection either way.
   */
  async prepareRotateGitlabCredentials(id: string, patch: UpdateGitlabCredentialsDto): Promise<() => Promise<FleetRepoDto>> {
    const row = await this.repo.findById(id);
    if (!row) throw new NotFoundAppException({}, 'fleet.repos');
    // A body that names no token has nothing to rotate: the same 400 the route answers before it
    // opens an approval request, so an approved request cannot be a no-op either.
    assertRotationGiven(patch);
    if (row.provider !== 'gitlab') throw new ValidationAppException({}, 'fleet.repoNotGitlab');

    const storedProjectId = row.gitlabCredential?.gitlabProjectId;
    // Without a record there is no project to verify a single token against: the initial setup needs both.
    if (storedProjectId === undefined && (patch.writeToken === undefined || patch.readToken === undefined)) {
      throw new RepoCheckException('gitlab_credentials_missing');
    }

    // The key first: without it no token can be stored, so the request costs nothing.
    this.credentials.assertKeyConfigured();
    const host = parseGitLabHost(row.host ?? '');
    if (!isClassifiableGitLabHost(host)) throw new RepoCheckException('gitlab_host_unclassified');
    await assertGitLabHostAllowed(host);
    const apiBase = gitlabApiBase(host);

    let input: GitLabCredentialInput;
    let summary: string;
    if (storedProjectId === undefined) {
      // Initial setup: the project is the one the stored repo identity names, found with the write token.
      const connection = await this.verifyGitLabConnection(
        apiBase, `${row.owner}/${row.name}`, patch.writeToken as string, patch.readToken as string,
        patch.confirmBotAccount === true,
      );
      input = connection.credential;
      summary = 'connection set up';
    } else {
      // Only the supplied kinds are part of the write: an absent token stays absent, so the store keeps
      // the token it has (and its metadata) untouched.
      input = { gitlabProjectId: storedProjectId };
      if (patch.writeToken !== undefined) {
        input.write = await this.verifyRotatedWriteToken(apiBase, patch.writeToken, storedProjectId, patch.confirmBotAccount === true);
      }
      if (patch.readToken !== undefined) {
        input.read = await this.verifyRotatedReadToken(apiBase, patch.readToken, storedProjectId);
      }
      summary = patch.readToken !== undefined && patch.writeToken !== undefined
        ? 'read and write tokens replaced'
        : patch.writeToken !== undefined ? 'write token replaced' : 'read token replaced';
    }

    return async () => {
      // The broker cache is dropped only once the transaction that owns this write has committed: an
      // eviction before the commit lets a concurrent mint read the old credential after the eviction and
      // cache it under the new generation. `evictRepo` also fences the mints in flight at that point.
      // A rotation that rolled back never evicts the tokens the cache still has to answer with.
      const updated = await withCommittedEffects(() => this.txManager.run(async () => {
        const current = await this.repo.findById(id);
        if (!current) throw new NotFoundAppException({}, 'fleet.repos');
        // The verification was made against this stored project (or its absence); a repo that was
        // re-pointed or connected in between is not the one the tokens were verified for.
        if (current.gitlabCredential?.gitlabProjectId !== storedProjectId) throw new ConflictAppException({}, 'fleet.repos');
        await this.credentials.save(id, input);
        await this.audit.record({
          key: 'fleet.repo.credentials.update', resourceType: 'fleet-repo', resourceId: id,
          projectId: row.projectId, summary,
        });
        committedEffect(() => this.broker.evictRepo(id));
        return this.repo.findById(id);
      }));
      return FleetRepoDto.from(updated ?? row);
    };
  }

  /**
   * US-005: the write half of a rotation. The token must be able to write (`api` + `write_repository`)
   * and must still reach the stored project with Developer access or above — a token for another
   * project is a mismatch, not a silent re-point of the repo.
   */
  private async verifyRotatedWriteToken(
    apiBase: string,
    token: string,
    projectId: number,
    confirmedBot: boolean,
  ): Promise<GitLabCredentialTokenInput & { isBot: boolean }> {
    const self = await this.gitlab.getTokenSelf(apiBase, token);
    if (!self.scopes.includes('api') || !self.scopes.includes('write_repository')) {
      throw new RepoCheckException('gitlab_scope_missing');
    }
    const user = await this.gitlab.getCurrentUser(apiBase, token);
    const project = await this.findRotatedProject(apiBase, token, projectId, 'gitlab_project_mismatch');
    if (project.accessLevel < GITLAB_DEVELOPER_ACCESS) throw new RepoCheckException('gitlab_access_insufficient');
    return {
      token, userId: user.id, username: user.username, expiresAt: self.expiresAt,
      isBot: user.bot === true || user.username === this.fleetConfig.gitlabBotName || confirmedBot,
    };
  }

  /**
   * US-005: the read half of a rotation. The token must read (`read_api` + `read_repository`) and must
   * not write, because the read path would then be a write path; it must also reach the stored project,
   * which is the access the read paths need.
   */
  private async verifyRotatedReadToken(
    apiBase: string,
    token: string,
    projectId: number,
  ): Promise<GitLabCredentialTokenInput> {
    const self = await this.gitlab.getTokenSelf(apiBase, token);
    if (!self.scopes.includes('read_api') || !self.scopes.includes('read_repository')) {
      throw new RepoCheckException('gitlab_scope_missing');
    }
    if (self.scopes.includes('api') || self.scopes.includes('write_repository')) {
      throw new RepoCheckException('gitlab_read_token_writable');
    }
    const user = await this.gitlab.getCurrentUser(apiBase, token);
    await this.findRotatedProject(apiBase, token, projectId, 'gitlab_read_token_no_access');
    return { token, userId: user.id, username: user.username, expiresAt: self.expiresAt };
  }

  /**
   * US-005: the stored project, seen by a token being rotated in. The caller owns the meaning of its
   * own 404 — a write token that cannot see the project is a mismatch, a read token that cannot see it
   * has no access — so only that refusal is translated.
   */
  private async findRotatedProject(
    apiBase: string,
    token: string,
    projectId: number,
    missing: Extract<RepoCheckReason, 'gitlab_project_mismatch' | 'gitlab_read_token_no_access'>,
  ): Promise<{ accessLevel: number }> {
    try {
      return await this.gitlab.findProject(apiBase, token, String(projectId));
    } catch (error) {
      if (error instanceof RepoCheckException && error.reason === 'repo_not_found') {
        throw new RepoCheckException(missing);
      }
      throw error;
    }
  }

  /**
   * US-005: the pre-gate check a rotation makes before it opens an approval request. A repo that does
   * not exist is a 404 and a repo that is not a GitLab repo is a 400 — not a request waiting for an
   * approval whose execution could only fail. The write re-checks both when it runs, so a repo
   * deleted or changed between this lookup and the execution is still refused there.
   */
  async assertRotatableGitlabRepo(id: string): Promise<void> {
    const row = await this.repo.findById(id);
    if (!row) throw new NotFoundAppException({}, 'fleet.repos');
    if (row.provider !== 'gitlab') throw new ValidationAppException({}, 'fleet.repoNotGitlab');
  }

  /**
   * US-006: the repo a GitLab webhook secret belongs to, and the delivery URL it authenticates.
   *
   * A repo that is not there is a 404; a GitHub row, a GitLab row without a stored credential and a
   * deployment without a public webhook base URL are the three 400s the route can answer, each with
   * its own message. Nothing here calls a forge: a webhook secret is a local credential.
   */
  private async gitlabWebhookTarget(id: string): Promise<{ url: string; projectId: string }> {
    const row = await this.repo.findById(id);
    if (!row) throw new NotFoundAppException({}, 'fleet.repos');
    if (row.provider !== 'gitlab') throw new ValidationAppException({}, 'fleet.repoNotGitlab');
    // The secret is stored on the credential row, which a repo migrated from the shared connection
    // does not have yet: there is nowhere to keep the secret until the tokens are stored.
    if (row.gitlabCredential === undefined || row.gitlabCredential === null) {
      throw new ValidationAppException({}, 'fleet.gitlabCredentialsRequired');
    }
    const base = fleetWebhookBaseUrl(this.fleetConfig, this.emailConfig);
    if (base === null) throw new ValidationAppException({}, 'fleet.webhookUrlUnset');
    return { url: `${base}${GITLAB_WEBHOOK_PATH}/${id}`, projectId: row.projectId };
  }

  /**
   * US-006: the check the secret route makes before it opens an approval request, so a request that
   * could only fail when it runs is never opened. A deployment without `VCS_ENCRYPTION_KEY` keeps
   * today's 422 from the credential store.
   */
  async assertGitlabWebhookSecretRoute(id: string): Promise<void> {
    await this.gitlabWebhookTarget(id);
    this.credentials.assertKeyConfigured();
  }

  /**
   * US-006: a new webhook secret for a GitLab repo, replacing any earlier one, and the URL GitLab
   * posts to.
   *
   * The plaintext leaves the server in this call's answer and nowhere else: the row keeps ciphertext,
   * the audit entry names the write without the secret, and a delivery signed with the previous secret
   * is refused from now on. The write and its audit share one transaction, so an entry never describes
   * a secret that rolled back. The tokens are untouched — the store writes that column alone.
   */
  async regenerateGitlabWebhookSecret(id: string): Promise<GitlabWebhookSecretDto> {
    const target = await this.gitlabWebhookTarget(id);
    this.credentials.assertKeyConfigured();
    return this.txManager.run(async () => {
      const current = await this.repo.findById(id);
      if (!current) throw new NotFoundAppException({}, 'fleet.repos');
      const secret = await this.credentials.regenerateWebhookSecret(id);
      await this.audit.record({
        key: 'fleet.repo.credentials.update', resourceType: 'fleet-repo', resourceId: id,
        projectId: target.projectId, summary: 'webhook secret regenerated',
      });
      return GitlabWebhookSecretDto.from(target.url, secret);
    });
  }

  /**
   * The repo lookup a gated rule-override write makes before it opens an approval request. A repo
   * that does not exist is a 404, not a request waiting for an approval whose execution could only
   * fail; so the gate is reached for a repo that is there.
   *
   * The write re-checks the repo inside its own transaction, so a repo deleted between this lookup
   * and the execution is still refused there.
   */
  async assertRepoExists(id: string): Promise<void> {
    if (!(await this.repo.findById(id))) throw new NotFoundAppException({}, 'fleet.repos');
  }

  /**
   * The repo's rule override (#370): the rule files and the optional project context its jobs run
   * with, in place of the ones in the repo's own checkout. The read answers the full override (the
   * rule bodies included) or null when the repo has none; an unknown repo is a 404.
   *
   * The read is not approval-gated: it hands out rule bodies, so it asks the same key the write
   * does, but a rule override is not a secret an approval has to release.
   */
  async getRuleOverride(id: string): Promise<RuleOverrideDto | null> {
    const row = await this.repo.findById(id);
    if (!row) throw new NotFoundAppException({}, 'fleet.repos');
    const override = await this.repo.findRuleOverride(id);
    return override === null ? null : RuleOverrideDto.from(override);
  }

  /**
   * Stores the repo's rule override and audits it as a repo write. The body is validated here (the
   * route validates it before the approval gate, so an invalid body never becomes a request) and
   * the hash is computed over the validated input, so the stored row and its summary agree.
   *
   * The principal is part of the signature because the approval engine re-enters this method as the
   * requesting actor; the override records who wrote it.
   */
  async setRuleOverride(principal: UserPrincipal | AgentPrincipal, id: string, raw: unknown): Promise<FleetRepoDto> {
    return this.txManager.run(async () => {
      const row = await this.repo.findById(id);
      if (!row) throw new NotFoundAppException({}, 'fleet.repos');
      const input = validateRuleOverride(raw);
      const sha256 = ruleOverrideSha256(input);
      await this.repo.upsertRuleOverride(id, input, sha256, {
        id: principal.id,
        type: principal.actorType === 'user' ? 'USER' : 'AGENT',
      });
      await this.audit.record({
        key: 'fleet.repo.rules.configure', resourceType: 'fleet-repo', resourceId: id, projectId: row.projectId,
        summary: `rule override set (${input.rules.length} files, ${input.rulesMode})`,
      });
      const updated = await this.repo.findById(id);
      return FleetRepoDto.from(updated ?? row);
    });
  }

  /**
   * Removes the repo's rule override. The audit entry is written only when there was an override to
   * remove, so a clear of a repo that never had one leaves no trace of a write that changed nothing.
   *
   * The principal is part of the signature because the approval engine re-enters this method as the
   * requesting actor; the removed row carried its own attribution, so nothing here records the
   * caller's id again.
   */
  async clearRuleOverride(principal: UserPrincipal | AgentPrincipal, id: string): Promise<FleetRepoDto> {
    return this.txManager.run(async () => {
      const row = await this.repo.findById(id);
      if (!row) throw new NotFoundAppException({}, 'fleet.repos');
      if (await this.repo.deleteRuleOverride(id)) {
        await this.audit.record({
          key: 'fleet.repo.rules.configure', resourceType: 'fleet-repo', resourceId: id, projectId: row.projectId,
          summary: 'rule override cleared',
        });
      }
      const updated = await this.repo.findById(id);
      return FleetRepoDto.from(updated ?? row);
    });
  }

  /**
   * The nax flow entry's repo lookup: `remoteUrl` is turned into a provider, owner and name by the
   * caller, and the row is matched case-insensitively (a forge URL and a registered row disagree on
   * case). Null means no such repo exists for the caller to use.
   */
  findByIdentity(provider: string, owner: string, name: string): Promise<FleetRepoRecord | null> {
    return this.repo.findByIdentity(provider, owner, name);
  }

  /**
   * US-005: the repo a GitHub review delivery names by its `repository.full_name`. The name is split
   * here, so the repository's lookup takes the two segments it compares; a name that is not exactly
   * `owner/name` (empty, or more than one slash) resolves to nothing rather than to a guessed repo.
   */
  findGithubRepoByFullName(fullName: string): Promise<FleetRepoRecord | null> {
    const segments = fullName.split('/');
    if (segments.length !== 2) return Promise.resolve(null);
    const [owner, name] = segments;
    if (owner === '' || name === '') return Promise.resolve(null);
    return this.repo.findGithubByFullName(owner, name);
  }

  /**
   * Resolve a canonical GitLab remote against the registered host, namespace and repo name.
   *
   * The row is matched on that whole identity, and the repository filters on it before it reads a
   * bounded page: a name that repeats on other hosts or namespaces can no longer hide the
   * registered repo behind a page of same-named rows (and the flow entry stops answering 404 for a
   * repo that is registered).
   */
  async findGitLabByRemoteUrl(url: string): Promise<FleetRepoRecord | null> {
    const identities = gitLabRemoteIdentities(url);
    if (identities.length === 0) return null;
    const rows = await this.repo.findGitLabByRemote(identities);
    return rows[0] ?? null;
  }

  /**
   * The repo row lock the nax entry's flow creation takes (flow lock order: repo, then flow). Must run
   * inside the caller's transaction, which is what makes the duplicate check and the insert atomic.
   */
  lockById(id: string): Promise<FleetRepoRecord | null> {
    return this.repo.lockById(id);
  }

  async findIdentity(id: string): Promise<Pick<FleetRepoRecord, 'provider' | 'owner' | 'name'> | null> {
    const row = await this.repo.findById(id);
    return row ? { provider: row.provider, owner: row.owner, name: row.name } : null;
  }

  /**
   * US-006: the projection a review event's mint needs — the repo's identity, its installation (null
   * for a repo with no GitHub App) and, since a review event can be a GitLab merge request's, the
   * forge it lives on: `provider` picks the mint path and `host` addresses its api.
   */
  async findReviewRepo(id: string): Promise<Pick<FleetRepoRecord, 'id' | 'projectId' | 'owner' | 'name' | 'githubInstallationId' | 'defaultBranch' | 'provider' | 'host'> | null> {
    const row = await this.repo.findById(id);
    if (!row) return null;
    const { projectId, owner, name, githubInstallationId, defaultBranch, provider, host } = row;
    return { id: row.id, projectId, owner, name, githubInstallationId, defaultBranch, provider, host };
  }

  /** flow-setup-check: what the check before a flow start needs to know about a repository. */
  async findFlowRepo(id: string): Promise<FlowRepo | null> {
    const row = await this.repo.findById(id);
    if (!row) return null;
    const { projectId, owner, name, githubInstallationId, defaultBranch, provider, host, fixAllowUnprotected } = row;
    const projectDeleted = row.project?.deleted === true;
    return {
      id: row.id, projectId, owner, name, githubInstallationId, defaultBranch, provider, host, fixAllowUnprotected,
      projectDeleted,
    };
  }

  /**
   * US-002 (missions merge): the repository facts a mission reads — the review projection, the
   * `missionMerge` switch the mission copies into `mergeAllowed`, and the owning project's soft
   * delete. The rows of a soft-deleted project stay in the table, so `projectDeleted` is the answer
   * the caller checks (the same one `findFlowRepo` gives) rather than a hidden row.
   */
  async findMissionRepo(id: string): Promise<MissionRepo | null> {
    const row = await this.repo.findById(id);
    if (!row) return null;
    const { projectId, owner, name, githubInstallationId, defaultBranch, provider, host } = row;
    return {
      id: row.id, projectId, owner, name, githubInstallationId, defaultBranch, provider, host,
      // The column defaults to off, so a row that carries no value reads as off, never as undefined.
      missionMerge: row.missionMerge === true,
      projectDeleted: row.project?.deleted === true,
    };
  }

  /**
   * US-003: the repos due for an auto-review pass at `now`, longest-waiting first. The due rule lives in
   * the repository's SQL because each row is compared against its own backup interval.
   */
  async listDueAutoReviewRepos(now: Date, setting: FleetReviewSettingValue, limit: number): Promise<FleetRepoRecord[]> {
    return this.repo.findDueAutoReviewPage(now, setting, limit);
  }

  /**
   * US-004: one repo's full record for the instant path. A webhook names a repo by id (or by the full name the
   * event carries, which resolves to one), and the per-repo step needs the whole row — provider, installation,
   * the stored enabler and the review profiles — so the read is the same full record a listing answers. Null
   * when no such repo exists.
   *
   * US-009 (REVIEW-BUG-4): the read is the live-project one, so a repo whose project was soft-deleted answers
   * null — nothing dispatches into a deleted project, and a delivery that names one authenticates against
   * nothing. It is the same rule the comment-command path takes through `findCommentCommandRepo`.
   */
  async findAutoReviewRepo(id: string): Promise<FleetRepoRecord | null> {
    return this.repo.findByIdWithLiveProject(id);
  }

  /**
   * US-002: the repo a PR comment command may run for, with the record the command needs — the
   * enabler it runs on behalf of, the provider and installation a forge lookup mints a token from, and
   * the profiles and cost cap the dispatch inherits.
   *
   * Null is the whole "ignore this comment" answer, and it covers all three of its reasons at once:
   * the repo is gone, its project was soft-deleted (nothing dispatches into a deleted project), or the
   * repo has not switched comment commands on. A comment on a repo that never opted in is therefore
   * as quiet as one on a repo that does not exist — no row, no reply.
   */
  async findCommentCommandRepo(repoId: string): Promise<FleetRepoRecord | null> {
    const row = await this.repo.findByIdWithLiveProject(repoId);
    return row !== null && row.commentCommands === true ? row : null;
  }

  /** US-003: marks a repo as polled at `at`, so the due rule waits its backup interval before taking it again. */
  async markAutoReviewPolled(id: string, at: Date): Promise<void> {
    return this.repo.markAutoReviewPolled(id, at);
  }

  /**
   * The compare-and-set turn-off (auto-review spec, call 4), with its audit in the same transaction. A pass
   * that read a stale repo list cannot turn off a repo someone else has just re-enabled: the repository only
   * changes a row still enabled by `expectedEnablerId`, and the audit is recorded only when it did.
   *
   * The project the entry names is the turned-off row's own; a row that is gone by the time the claim runs is
   * not changed at all, so no entry is written for it.
   */
  async disableAutoReview(id: string, reason: string, expectedEnablerId: string): Promise<boolean> {
    return this.txManager.run(async () => {
      if (!(await this.repo.disableAutoReviewIf(id, expectedEnablerId))) return false;
      const row = await this.repo.findById(id);
      await this.audit.record({
        key: 'system.pr-review.dispatch', resourceType: 'fleet-repo', resourceId: id,
        projectId: row?.projectId ?? null, summary: `auto-review disabled: ${reason}`,
      });
      return true;
    });
  }

  /** Compare-and-set disable of comment commands and its system audit, in one transaction. */
  async disableCommentCommands(id: string, reason: string, expectedEnablerId: string): Promise<boolean> {
    return this.txManager.run(async () => {
      if (!(await this.repo.disableCommentCommandsIf(id, expectedEnablerId))) return false;
      const row = await this.repo.findById(id);
      await this.audit.record({
        key: 'system.pr-command.dispatch', resourceType: 'fleet-repo', resourceId: id,
        projectId: row?.projectId ?? null, summary: `comment commands disabled: ${reason}`,
      });
      return true;
    });
  }

  async list(filters: { projectId?: string }, page: IPageOption): Promise<IPageResult<FleetRepoDto>> {
    return remapPage(await this.repo.findPage(filters, page), FleetRepoDto.from);
  }

  /**
   * Deletion is refused while any job on the repo is unfinished (plan D15). The row
   * is locked FOR UPDATE first so the count sees a stable row (review m6).
   */
  async remove(actorId: string, id: string): Promise<void> {
    const secretRefs = await this.txManager.run(async () => {
      await this.repo.lockForDelete(id);
      const row = await this.repo.findById(id);
      if (!row) throw new NotFoundAppException({}, 'fleet.repos');
      if ((await this.repo.countUnfinishedJobs(id)) > 0) throw new ConflictAppException({}, 'fleet.repoBusy');
      // US-009 (finding 5): this delete cascades away the job, log and artifact rows, which are the only
      // lookup for the repo's stored log prefixes and bundle keys. The targets are copied into the
      // independent cleanup records first — inside this transaction, so the copy commits or rolls back with
      // the delete — and the nightly retention pass deletes the files afterwards.
      await this.repo.captureCleanupTargets(id);
      // Read under the lock, before the delete cascades the rows away; discarded only once it committed.
      const refs = await this.secretValues.valueRefsOfRepo(id);
      const syncToken = await this.syncTokens.lockTokenRefOfRepo(id);
      await this.repo.delete(id);
      await this.activity.record({
        actorType: 'USER', actorId, action: 'repo.deleted', entityType: 'repo', entityId: id,
        payload: { provider: row.provider, owner: row.owner, name: row.name },
      });
      await this.audit.record({ key: 'fleet.repo.delete', resourceType: 'fleet-repo', resourceId: id, projectId: row.projectId, summary: 'deleted' });
      return syncToken ? [...refs, syncToken] : refs;
    });
    // An approved delete runs inside the approval execution's transaction, so the run above only joined
    // it: the values go once the owner committed. A delete that owns its transaction has committed here.
    const discard = () => this.secretValues.discard(secretRefs);
    if (!this.afterCommit.defer(discard)) await discard();
  }

  /**
   * Re-runs the registration forge check (overview D119): can koda still broker git for this repo?
   * A forge verdict is returned as data; anything else is a real error and propagates.
   */
  async check(id: string, now = new Date()): Promise<RepoCheckResultDto> {
    return (await this.prepareCheck(id, now))();
  }

  async prepareCheck(id: string, now = new Date()): Promise<() => Promise<RepoCheckResultDto>> {
    const row = await this.repo.findById(id);
    if (!row) throw new NotFoundAppException({}, 'fleet.repos');
    const result = (reachable: boolean, reason: RepoCheckResultDto['reason']) =>
      Object.assign(new RepoCheckResultDto(), { repoId: id, reachable, reason, checkedAt: now.toISOString() });
    let checked: RepoCheckResultDto;
    // The kind of the token the forge refused, when it refused one: the closure marks it invalid.
    let invalidToken: GitLabTokenKind | null = null;
    try {
      if (row.provider === 'github') {
        if (row.githubInstallationId === null) throw new RepoCheckException('app_not_installed');
        await this.github.verifyRepo(row.owner, row.name, row.githubInstallationId);
      } else {
        await this.checkGitLab(row, (kind) => { invalidToken = kind; });
      }
      checked = result(true, null);
    } catch (error) {
      if (!(error instanceof RepoCheckException)) throw error;
      checked = result(false, error.reason);
    }
    return async () => {
      const current = await this.repo.findById(id);
      // The credential summary is left out of the comparison: a token another caller marked invalid
      // in between is not a change of the repo, so it must not turn the check into a conflict.
      if (!isDeepStrictEqual(withoutCredential(current), withoutCredential(row))) {
        throw new ConflictAppException({}, 'fleet.repos');
      }
      // The mark is written after the comparison, so a repo that changed in between is not marked.
      if (invalidToken !== null) await this.credentials.markInvalid(id, invalidToken);
      return checked;
    };
  }

  /**
   * US-004: the GitLab reachability check of a registered repo. It re-runs the token, project and
   * read-access checks of the registration against the *stored* tokens and the stored project id —
   * never the account behind a token (a check does not change who a token belongs to) and never the
   * stored metadata (a check does not rewrite the row).
   *
   * The credential is read through `resolve` and the client is called directly, so the preparation
   * writes nothing: a token the forge refuses is marked invalid by the closure, after it has
   * compared the row.
   */
  private async checkGitLab(row: FleetRepoRecord, onInvalidToken: (kind: GitLabTokenKind) => void): Promise<void> {
    const read = await this.credentials.resolve(row, 'read');
    const write = await this.credentials.resolve(row, 'write');

    const writeSelf = await this.gitlabCall('write', onInvalidToken, () => this.gitlab.getTokenSelf(write.target.apiBase, write.token));
    if (!writeSelf.scopes.includes('api') || !writeSelf.scopes.includes('write_repository')) {
      throw new RepoCheckException('gitlab_scope_missing');
    }
    const readSelf = await this.gitlabCall('read', onInvalidToken, () => this.gitlab.getTokenSelf(read.target.apiBase, read.token));
    if (!readSelf.scopes.includes('read_api') || !readSelf.scopes.includes('read_repository')) {
      throw new RepoCheckException('gitlab_scope_missing');
    }
    if (readSelf.scopes.includes('api') || readSelf.scopes.includes('write_repository')) {
      throw new RepoCheckException('gitlab_read_token_writable');
    }

    const project = await this.gitlabCall('write', onInvalidToken, () =>
      this.gitlab.findProject(write.target.apiBase, write.token, write.target.projectId));
    if (project.accessLevel < GITLAB_DEVELOPER_ACCESS) throw new RepoCheckException('gitlab_access_insufficient');

    try {
      await this.gitlabCall('read', onInvalidToken, () =>
        this.gitlab.findProject(read.target.apiBase, read.token, read.target.projectId));
    } catch (error) {
      if (error instanceof RepoCheckException && error.reason === 'repo_not_found') {
        throw new RepoCheckException('gitlab_read_token_no_access');
      }
      throw error;
    }
  }

  /**
   * One GitLab call of the check, remembering which token the forge refused. A token the instance
   * no longer knows is an invalid token — and only that refusal marks the token, so a token that
   * cannot be decrypted (a changed key) is never marked.
   */
  private async gitlabCall<T>(
    kind: GitLabTokenKind,
    onInvalidToken: (kind: GitLabTokenKind) => void,
    call: () => Promise<T>,
  ): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof RepoCheckException && error.reason === 'gitlab_token_invalid') {
        onInvalidToken(kind);
      }
      throw error;
    }
  }
}

/** A repo row without its credential summary: the summary is not part of the row's identity. */
function withoutCredential(row: FleetRepoRecord | null): FleetRepoRecord | null {
  return row === null ? null : { ...row, gitlabCredential: undefined };
}

/**
 * Whether two switch moments are the same moment: both absent, or the same instant. The release
 * watch compares the moment it would store with the one the row carries, so a request that leaves
 * the moment alone is recognised as a request that changes nothing — two `Date` objects of one
 * instant are not `===`.
 */
function sameMoment(current: Date | null, next: Date | null): boolean {
  if (current === null || next === null) return current === next;
  return current.getTime() === next.getTime();
}

/**
 * US-009 (REVIEW-ENH-2): the audit summary of an auto-review enablement, naming the timing the write asked
 * for — the trigger and the interval it named, `default` for either it left to the instance setting. It is
 * read from the patch, which is the write's own decision: a body that names no trigger keeps whatever the repo
 * stores, so the summary says nothing it did not choose. `disabled` is the whole summary of a turn-off.
 */
function enabledAutoReviewSummary(patch: AutoReviewPatch): string {
  const trigger = patch.autoReviewTrigger ?? 'default';
  const intervalMinutes = patch.autoReviewIntervalMinutes ?? 'default';
  return `enabled; trigger=${trigger}; intervalMinutes=${intervalMinutes}`;
}

/**
 * US-002: the timing half of an auto-review patch, decided together because the two columns are one
 * setting.
 *
 * A field the body omits keeps what the repo stores; an explicit `null` means "follow the instance
 * default", and both are applied whether the switch is being turned on or off. A stored
 * `autoReviewIntervalMinutes` is non-null only while the stored `autoReviewTrigger` is `interval`, so
 * a trigger that is not `interval` clears the minutes and the patch never leaves the two disagreeing.
 * Minutes the resulting trigger cannot carry are refused here — the body's trigger when it names one,
 * else the stored one — before anything is written or audited.
 */
function autoReviewTimingPatch(
  row: Pick<FleetRepoRecord, 'autoReviewTrigger' | 'autoReviewIntervalMinutes'>,
  dto: UpdateAutoReviewDto,
): AutoReviewPatch {
  const resultingTrigger = dto.trigger === undefined ? (row.autoReviewTrigger ?? null) : dto.trigger;
  if (dto.intervalMinutes !== undefined && dto.intervalMinutes !== null && resultingTrigger !== 'interval') {
    throw new ValidationAppException({}, 'fleet.autoReviewTiming');
  }

  const patch: AutoReviewPatch = {};
  if (dto.trigger !== undefined) patch.autoReviewTrigger = dto.trigger;
  if (dto.intervalMinutes !== undefined) patch.autoReviewIntervalMinutes = dto.intervalMinutes;
  // The invariant: a stored interval is non-null only while the stored trigger is `interval`.
  if (dto.trigger !== undefined && dto.trigger !== 'interval') patch.autoReviewIntervalMinutes = null;
  return patch;
}
