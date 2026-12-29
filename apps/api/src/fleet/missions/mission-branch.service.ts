import { Inject, Injectable } from '@nestjs/common';
import { AppException } from '@nathapp/nestjs-common';
import { bookkeeping } from '../../action-context/audit-coverage';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { FleetReposService } from '../repos/fleet-repos.service';
import { MISSION_REPOSITORY, type IMissionRepository, type MissionRecord } from './domain/mission.domain';
import type { PlanRepo } from './mission-plan.reader';

/** What preparing a mission's branch answered: it can be worked on, or a branch that is not koda's is in the way. */
export type BranchOutcome = { kind: 'ready' } | { kind: 'taken' };

/** One file the forge holds at a ref. */
type ForgeFile = Awaited<ReturnType<GitHubAppClient['getFile']>>;

/** The tokens of one pass: the read grant minted at most once, the write grant only when something is written. */
interface Forge {
  read(): Promise<string>;
  write(): Promise<string>;
}

/** A forge failure while a start asks about the branch: the answers the plan reads of `MissionPlanReader` give. */
function missionForgeError(error: unknown): unknown {
  if (!(error instanceof RepoCheckException)) return error;
  if (error.reason === 'app_not_installed' || error.reason === 'app_permissions_insufficient') {
    return new ConflictAppException({}, 'fleet.missions.repoNotConnected');
  }
  return new AppException(503, {}, 'fleet.missions.planUnreadable', 503);
}

/**
 * The branch of a mission (spec: "The mission's branch"). The runner works on `mission/<name>` when the forge has
 * it and cuts it from the default branch when it does not, so a mission planned from a thread needs its own branch
 * of koda, holding the plan file. Every pass asks the forge afresh and repairs what a crash left behind; nothing
 * here runs inside a transaction.
 */
@Injectable()
export class MissionBranchService {
  constructor(
    @Inject(MISSION_REPOSITORY) private readonly missions: IMissionRepository,
    private readonly repos: FleetReposService,
    private readonly github: GitHubAppClient,
  ) {}

  /** Whether the forge already has this branch: the question a new mission's start asks. */
  async exists(repo: PlanRepo, branch: string): Promise<boolean> {
    const forge = this.forge(repo);
    try {
      return (await this.github.findBranchHead(await forge.read(), repo.owner, repo.name, branch)) !== null;
    } catch (error) {
      throw missionForgeError(error);
    }
  }

  /**
   * Makes the mission's branch ready to work on, or answers that a branch somebody else made is there. A mission
   * that plans from a file of the default branch needs nothing but a free branch; one planned from a thread needs
   * `mission/<name>` cut at the base, holding the plan file.
   */
  async prepare(mission: MissionRecord): Promise<BranchOutcome> {
    const repo = await this.repos.findReviewRepo(mission.repoId);
    if (!repo || repo.githubInstallationId === null) throw new ConflictAppException({}, 'fleet.missions.repoNotConnected');
    if (mission.planThreadId === null) return (await this.exists(repo, mission.branch)) ? { kind: 'taken' } : { kind: 'ready' };

    const forge = this.forge(repo);
    const base = await this.planBase(mission, repo, forge);
    const text = await this.missions.planText(mission.id);
    if (text === null) throw new Error(`the mission ${mission.id} has no stored plan text`);
    // The plan file at the base decides both the write of step 4 and the recovery of step 5, so it is read once.
    const atBase = await this.github.getFile(await forge.read(), repo.owner, repo.name, mission.planPath, base);
    const head = await this.branchHead(repo, mission.branch, base, forge);
    return head === base
      ? this.writePlan(repo, mission, forge, atBase, text)
      : this.ownCommit(repo, mission, forge, { base, head, atBase, text });
  }

  /** The commit the branch is cut from: the stored one, else the head of the default branch, stored first. */
  private async planBase(mission: MissionRecord, repo: PlanRepo, forge: Forge): Promise<string> {
    if (mission.planBaseSha !== null) return mission.planBaseSha;
    const head = await this.github.getBranchHead(await forge.read(), repo.owner, repo.name, repo.defaultBranch);
    // The base is stored before the branch is created: a crash after this finds the branch's base again.
    return bookkeeping('fleet.mission-bookkeeping', () => this.missions.setPlanBase(mission.id, head));
  }

  /** The head of the branch, created at the base when the forge has none; a branch that appeared meanwhile goes on. */
  private async branchHead(repo: PlanRepo, branch: string, base: string, forge: Forge): Promise<string> {
    const head = await this.github.findBranchHead(await forge.read(), repo.owner, repo.name, branch);
    if (head !== null) return head;
    const created = await this.github.createBranch(await forge.write(), repo.owner, repo.name, branch, base);
    if (created.kind === 'refused') throw new Error(`the forge refused the branch ${branch} of ${repo.owner}/${repo.name}`);
    return created.kind === 'created' ? base : created.sha;
  }

  /** Step 4: the branch is at the base, so its first commit is the plan file, unless it already holds the text. */
  private async writePlan(
    repo: PlanRepo, mission: MissionRecord, forge: Forge, atBase: ForgeFile, text: string,
  ): Promise<BranchOutcome> {
    const content = Buffer.from(text, 'utf8');
    if (atBase !== null && atBase.content.equals(content)) return { kind: 'ready' };
    const written = await this.github.putFile(await forge.write(), repo.owner, repo.name, mission.planPath, {
      branch: mission.branch, content, message: `docs(mission): add the plan of ${mission.name}`,
      // A file that exists at the base is replaced: the forge needs its blob.
      ...(atBase === null ? {} : { blobSha: atBase.sha }),
    });
    if (written.kind !== 'committed') throw new Error(`the forge answered ${written.kind} for ${mission.planPath} of ${repo.owner}/${repo.name}`);
    return { kind: 'ready' };
  }

  /** Step 5: the branch is past the base, which is only koda's own commit of the plan file after a crash. */
  private async ownCommit(
    repo: PlanRepo, mission: MissionRecord, forge: Forge,
    seen: { base: string; head: string; atBase: ForgeFile; text: string },
  ): Promise<BranchOutcome> {
    const { base, head, atBase, text } = seen;
    const atHead = await this.github.getFile(await forge.read(), repo.owner, repo.name, mission.planPath, head);
    if (atHead === null || !atHead.content.equals(Buffer.from(text, 'utf8'))) return { kind: 'taken' };
    const change = atBase === null ? 'added' : 'modified';
    const own = await this.github.isSingleFileCommit(
      await forge.read(), repo.owner, repo.name, base, head, mission.planPath, change,
    );
    return own ? { kind: 'ready' } : { kind: 'taken' };
  }

  private forge(repo: PlanRepo): Forge {
    const installationId = repo.githubInstallationId;
    if (installationId === null) throw new ConflictAppException({}, 'fleet.missions.repoNotConnected');
    const once = (mint: () => Promise<{ token: string }>): (() => Promise<string>) => {
      let minted: Promise<string> | null = null;
      return () => (minted ??= mint().then(({ token }) => token));
    };
    return {
      read: once(() => this.github.mintReadOnlyToken(installationId, repo.name)),
      write: once(() => this.github.mintInstallationToken(installationId, repo.name)),
    };
  }
}
