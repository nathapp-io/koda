import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { FleetHttpClient } from '../git-broker/fleet-http-client';
import { GitLabAccessChecker } from '../git-broker/gitlab-access-checker';
import { assertGitLabHostAllowed } from '../git-broker/gitlab-host';
import {
  asCiSync, asCiWrite, beforeDeadline, CiSyncError, failForStatus, isRefused, isSuccess, pathSegment, remainingMs,
  type CiForgeClient, type WriteLog,
} from './ci-forge';
import { gitlabValueProblem, type CiDestination } from './ci-target.domain';

type GitLabDestination = Extract<CiDestination, { kind: 'GITLAB_PROJECT' }>;

type GitLabProject = Pick<GitLabDestination, 'apiBase' | 'projectId' | 'token'>;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null ? (v as Obj) : {});

/** The one environment scope koda writes. */
const SCOPE_FILTER = 'filter[environment_scope]=*';

/**
 * Writes GitLab project variables, masked and hidden. koda's own variable is always hidden, so one that is
 * not hidden belongs to somebody else: it is replaced only with consent and never removed. An answer about a variable can hold its value, so only
 * the status and the `hidden` flag are read. The value is only ever sent to a variable confirmed hidden.
 */
@Injectable()
export class GitLabCiVariablesClient implements CiForgeClient {
  constructor(
    private readonly http: FleetHttpClient,
    private readonly checker: GitLabAccessChecker,
  ) {}

  /**
   * Proves a token can manage the project's variables by listing them; the listing holds values, so only its
   * status is read. A `read_api` token lists them too, so a token whose scopes are read and lack `api` is
   * refused. The token's user and record are extra: one that cannot be read is answered empty and accepted.
   */
  checkAccess(project: GitLabProject, deadline: number): Promise<{ username: string; expiresAt: Date | null }> {
    return asCiSync(async () => {
      const { status } = await this.send(project, 'GET', `${this.variablesUrl(project)}?per_page=1`, deadline);
      if (!isSuccess(status)) failForStatus(status);
      const { apiBase, token } = project;
      const [username, self] = await Promise.all([
        beforeDeadline(() => this.checker.getCurrentUser(apiBase, token), deadline)
          .then((user) => user.username, () => ''),
        beforeDeadline(() => this.checker.getTokenSelf(apiBase, token), deadline)
          .then((record) => record, () => null),
      ]);
      if (self && !self.scopes.includes('api')) throw new CiSyncError('token_scope_missing');
      return { username, expiresAt: self?.expiresAt ?? null };
    });
  }

  /** GitLab keeps no time of change for a variable. */
  exists(target: CiDestination, deadline: number): Promise<{ exists: boolean; updatedAt: Date | null }> {
    return asCiSync(async () => ({ exists: (await this.find(gitlab(target), deadline)) !== null, updatedAt: null }));
  }

  put(target: CiDestination, value: string, options: { replace: boolean }, deadline: number): Promise<{ updatedAt: Date | null }> {
    return asCiWrite(async (log) => {
      const destination = gitlab(target);
      const problem = gitlabValueProblem(value);
      if (problem) throw new CiSyncError(problem);

      const found = await this.find(destination, deadline);
      if (found && !found.hidden && !options.replace) throw new CiSyncError('already_exists');
      if (found?.hidden && !options.replace) {
        await this.update(destination, value, deadline, log);
      } else {
        // Only a new variable can be hidden.
        if (found) {
          await this.drop(destination, deadline, log);
          log.left(false);
        }
        await this.create(destination, value, deadline, log);
      }
      return { updatedAt: null };
    });
  }

  /** A variable that is not hidden is not koda's: it stays, and counts as removed. */
  remove(target: CiDestination, deadline: number): Promise<void> {
    return asCiWrite(async (log) => {
      const destination = gitlab(target);
      const found = await this.find(destination, deadline);
      if (!found) return this.assertProjectVisible(destination, deadline);
      if (found.hidden) await this.drop(destination, deadline, log);
    });
  }

  /** Null when there is no such variable, or none the token can see. */
  private async find(target: GitLabDestination, deadline: number): Promise<{ hidden: boolean } | null> {
    const { status, body } = await this.send(target, 'GET', this.variableUrl(target), deadline);
    if (status === 404) return null;
    if (!isSuccess(status)) failForStatus(status);
    return { hidden: obj(body).hidden === true };
  }

  /** Creates with a throwaway value, and writes the real one only after GitLab confirms the variable is hidden. */
  private async create(target: GitLabDestination, value: string, deadline: number, log: WriteLog): Promise<void> {
    const res = await this.write(target, 'POST', this.variablesUrl(target), deadline, log, {
      key: target.name,
      // 32 letters and digits: GitLab can mask it.
      value: randomBytes(16).toString('hex'),
      masked_and_hidden: true,
      protected: target.protected,
      // Keeps GitLab from expanding `$` inside the value.
      raw: true,
      environment_scope: '*',
      variable_type: 'env_var',
    });
    // GitLab also answers 400 for a name that is taken: one that is there now was made since the lookup.
    if (res.status === 400 && (await this.find(target, deadline))) throw new CiSyncError('already_exists');
    this.checkWrite(res.status);
    // From here a placeholder exists, whatever a later request answers.
    const placed: WriteLog = { ...log, left: () => undefined };
    if (obj(res.body).hidden === true) return this.update(target, value, deadline, placed);
    // GitLab before 17.4 ignores `masked_and_hidden` and leaves the dummy readable: take the variable back, with
    // a second try while time is left. The failure is permanent, so it is not created again and again.
    const deleted = await this.drop(target, deadline, placed)
      .catch(() => this.drop(target, deadline, placed))
      .then(() => true, () => false);
    log.left(!deleted);
    throw new CiSyncError('hiding_unsupported');
  }

  private async update(target: GitLabDestination, value: string, deadline: number, log: WriteLog): Promise<void> {
    const { status } = await this.write(target, 'PUT', this.variableUrl(target), deadline, log, {
      value,
      masked: true,
      protected: target.protected,
      raw: true,
      variable_type: 'env_var',
    });
    this.checkWrite(status);
  }

  private async drop(target: GitLabDestination, deadline: number, log: WriteLog): Promise<void> {
    const { status } = await this.write(target, 'DELETE', this.variableUrl(target), deadline, log);
    if (status === 404) return this.assertProjectVisible(target, deadline);
    if (!isSuccess(status)) failForStatus(status);
  }

  /**
   * GitLab also answers 404 for a project the token cannot see: "no such variable" is believed only while the
   * project's variables can be listed. The listing holds values, so only its status is read.
   */
  private async assertProjectVisible(target: GitLabProject, deadline: number): Promise<void> {
    const { status } = await this.send(target, 'GET', `${this.variablesUrl(target)}?per_page=1`, deadline);
    if (status === 403 || status === 404) throw new CiSyncError('destination_missing');
    if (!isSuccess(status)) failForStatus(status);
  }

  /** A request that changes something: until GitLab refuses it, it may have been applied. */
  private async write(
    target: GitLabDestination,
    method: 'POST' | 'PUT' | 'DELETE',
    url: string,
    deadline: number,
    log: WriteLog,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    let answered: (status: number) => void = () => undefined;
    const res = await this.send(target, method, url, deadline, body, () => {
      log.left(true);
      answered = log.sending();
    });
    answered(res.status);
    if (isRefused(res.status)) log.left(false);
    return res;
  }

  /** The masking rules are checked before any request, so what a 400 on a write refuses is not known. */
  private checkWrite(status: number): void {
    if (status === 400) throw new CiSyncError('value_refused');
    if (!isSuccess(status)) failForStatus(status);
  }

  private variablesUrl(target: GitLabProject): string {
    return `${target.apiBase.replace(/\/+$/, '')}/projects/${target.projectId}/variables`;
  }

  private variableUrl(target: GitLabDestination): string {
    return `${this.variablesUrl(target)}/${pathSegment(target.name)}?${SCOPE_FILTER}`;
  }

  /** Every request passes the host check first. */
  private async send(
    target: GitLabProject,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    deadline: number,
    body?: unknown,
    /** Called once the request is about to leave. */
    onSend?: () => void,
  ): Promise<{ status: number; body: unknown }> {
    await beforeDeadline(() => assertGitLabHostAllowed(target.apiBase), deadline);
    const timeoutMs = remainingMs(deadline);
    onSend?.();
    return this.http.request(method, url, { 'private-token': target.token }, body, { timeoutMs });
  }
}

function gitlab(target: CiDestination): GitLabDestination {
  if (target.kind !== 'GITLAB_PROJECT') throw new CiSyncError('provider_error');
  return target;
}
