import { Inject, Injectable } from '@nestjs/common';
import sodium from 'libsodium-wrappers';
import { IVcsConfig, VCS_CFG } from '../../config/vcs.config';
import { FleetHttpClient } from '../git-broker/fleet-http-client';
import { GitHubAppClient } from '../git-broker/github-app-client';
import {
  asCiSync, asCiWrite, CiSyncError, failForStatus, isRefused, isSuccess, pathSegment, remainingMs,
  type CiForgeClient, type WriteLog,
} from './ci-forge';
import { forgeValueProblem, type CiDestination } from './ci-target.domain';

type GitHubDestination = Extract<CiDestination, { installationId: bigint }>;

/** One operation's access: a single minted token, and the urls of one destination. */
interface Session {
  token: string;
  secretsUrl: string;
  secretUrl: string;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null ? (v as Obj) : {});

/** Writes GitHub repository and environment secrets. GitHub takes a value only sealed to its public key. */
@Injectable()
export class GitHubCiSecretsClient implements CiForgeClient {
  constructor(
    private readonly app: GitHubAppClient,
    private readonly http: FleetHttpClient,
    @Inject(VCS_CFG) private readonly vcsConfig: Pick<IVcsConfig, 'githubApiUrl'>,
  ) {}

  exists(target: CiDestination, deadline: number): Promise<{ exists: boolean; updatedAt: Date | null }> {
    return asCiSync(async () => this.read(await this.open(target, deadline), deadline));
  }

  /**
   * GitHub's write creates or updates, so `replace` changes nothing here. A failure means GitHub did not say it
   * took the value: once it has, reading the time of change back is extra and cannot fail the push.
   */
  put(target: CiDestination, value: string, _options: { replace: boolean }, deadline: number): Promise<{ updatedAt: Date | null }> {
    return asCiWrite(async (log) => {
      const problem = forgeValueProblem(target.kind, value);
      if (problem) throw new CiSyncError(problem);
      const session = await this.open(target, deadline);
      const key = await this.send(session, 'GET', `${session.secretsUrl}/public-key`, deadline);
      if (!isSuccess(key.status)) fail(key);
      const { key: publicKey, key_id: keyId } = obj(key.body);
      if (typeof publicKey !== 'string' || typeof keyId !== 'string') throw new CiSyncError('provider_error');

      const body = { encrypted_value: await seal(value, publicKey), key_id: keyId };
      const written = await this.write(session, 'PUT', deadline, log, body);
      if (!isSuccess(written.status)) {
        log.left(!isRefused(written.status));
        fail(written);
      }

      const stored = await this.read(session, deadline).catch(() => null);
      return { updatedAt: stored?.updatedAt ?? null };
    });
  }

  remove(target: CiDestination, deadline: number): Promise<void> {
    return asCiWrite(async (log) => {
      const session = await this.open(target, deadline);
      const res = await this.write(session, 'DELETE', deadline, log);
      if (res.status !== 404 && !isSuccess(res.status)) fail(res);
    });
  }

  /** Builds the urls first, so a destination that cannot be addressed costs no token. */
  private async open(target: CiDestination, deadline: number): Promise<Session> {
    if (target.kind === 'GITLAB_PROJECT') throw new CiSyncError('provider_error');
    const secretsUrl = this.secretsUrl(target);
    const secretUrl = `${secretsUrl}/${pathSegment(target.name)}`;
    const permission = target.kind === 'GITHUB_REPO' ? 'secrets' : 'environments';
    const { token } = await this.app.mintCiSecretToken(target.installationId, target.repo, permission, {
      timeoutMs: remainingMs(deadline),
    });
    return { token, secretsUrl, secretUrl };
  }

  private secretsUrl(target: GitHubDestination): string {
    const api = this.vcsConfig.githubApiUrl.replace(/\/+$/, '');
    const repo = `${api}/repos/${pathSegment(target.owner)}/${pathSegment(target.repo)}`;
    return target.kind === 'GITHUB_REPO'
      ? `${repo}/actions/secrets`
      : `${repo}/environments/${pathSegment(target.environment)}/secrets`;
  }

  private async read(session: Session, deadline: number): Promise<{ exists: boolean; updatedAt: Date | null }> {
    const res = await this.send(session, 'GET', session.secretUrl, deadline);
    if (res.status === 404) return { exists: false, updatedAt: null };
    if (!isSuccess(res.status)) fail(res);
    const updatedAt = obj(res.body).updated_at;
    if (typeof updatedAt !== 'string' || Number.isNaN(Date.parse(updatedAt))) throw new CiSyncError('provider_error');
    return { exists: true, updatedAt: new Date(updatedAt) };
  }

  /** A request that changes the secret. */
  private async write(
    session: Session,
    method: 'PUT' | 'DELETE',
    deadline: number,
    log: WriteLog,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    let answered: (status: number) => void = () => undefined;
    const res = await this.send(session, method, session.secretUrl, deadline, body, () => {
      log.left(true);
      answered = log.sending();
    });
    answered(res.status);
    return res;
  }

  private send(
    session: Session,
    method: 'GET' | 'PUT' | 'DELETE',
    url: string,
    deadline: number,
    body?: unknown,
    /** Called once the request is about to leave. */
    onSend?: () => void,
  ): Promise<{ status: number; body: unknown }> {
    const headers = {
      authorization: `Bearer ${session.token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
    };
    const timeoutMs = remainingMs(deadline);
    onSend?.();
    return this.http.request(method, url, headers, body, { timeoutMs });
  }
}

/** GitHub also answers 403 when it limits the rate, which passes. The message decides and is dropped. */
function fail(res: { status: number; body: unknown }): never {
  const message = obj(res.body).message;
  if (res.status === 403 && typeof message === 'string' && /rate limit/i.test(message)) {
    throw new CiSyncError('provider_error');
  }
  failForStatus(res.status);
}

/** libsodium's sealed box, base64 in and out, as GitHub's secrets API expects it. */
async function seal(value: string, publicKey: string): Promise<string> {
  await sodium.ready;
  const sealed = sodium.crypto_box_seal(
    sodium.from_string(value),
    sodium.from_base64(publicKey, sodium.base64_variants.ORIGINAL),
  );
  return sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL);
}
