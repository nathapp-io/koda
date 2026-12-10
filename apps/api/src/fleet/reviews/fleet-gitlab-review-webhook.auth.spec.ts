import { AuthException } from '@nathapp/nestjs-common';
import type { InboundWebhookRequest } from '../../webhook-security/inbound-webhook-request';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import { FleetGitlabReviewWebhookController } from './fleet-gitlab-review-webhook.controller';

/**
 * US-009 (REVIEW-SEC-1): the delivery route answers one 401 whatever failed to authenticate it. The *work* it
 * does must be the same too: an attacker who times the answer must not learn whether a repo id exists, or
 * whether it is a GitLab row, from a refusal that skipped the constant-time comparison. So the secret
 * comparison is observed here, at the seam the route uses.
 */
const { safeEqualSecretMock } = vi.hoisted(() => ({ safeEqualSecretMock: vi.fn() }));

vi.mock('./review-webhook-signature', async (importOriginal) => {
  const original = await importOriginal<typeof import('./review-webhook-signature')>();
  return { ...original, safeEqualSecret: safeEqualSecretMock };
});

const STORED_SECRET = 'stored-secret';
const DELIVERED = 'delivered-token';

const request = (): InboundWebhookRequest =>
  ({ body: { object_kind: 'merge_request', object_attributes: { iid: 7, action: 'open' } } }) as InboundWebhookRequest;

const gitlabRepo = (over: Partial<FleetRepoRecord> = {}): FleetRepoRecord => ({
  id: 'r1', projectId: 'p1', provider: 'gitlab', owner: 'infra', name: 'app', defaultBranch: 'main',
  host: 'https://gitlab.example.com', githubInstallationId: null, createdById: 'u1', createdAt: new Date(0),
  autoReview: false, autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000',
  autoReviewEnabledById: null, autoReviewEnabledByType: null, autoReviewEnabledAt: null,
  ...over,
});

function harness(found: FleetRepoRecord | null) {
  const findAutoReviewRepo = vi.fn(async () => found);
  const readWebhookSecret = vi.fn(async () => STORED_SECRET);
  const controller = new FleetGitlabReviewWebhookController(
    { prReviewEnabled: true, sweepEnabled: true },
    { findAutoReviewRepo } as never,
    { get: vi.fn(async () => ({ trigger: 'interval' as const, intervalMinutes: 5 })) } as never,
    { readWebhookSecret } as never,
    { request: vi.fn() } as never,
    { accept: vi.fn(async () => null), process: vi.fn() } as never,
  );
  return { controller, findAutoReviewRepo, readWebhookSecret };
}

describe('FleetGitlabReviewWebhookController: how a delivery is refused', () => {
  beforeEach(() => {
    safeEqualSecretMock.mockReset();
    safeEqualSecretMock.mockImplementation((expected: string, received: string) => expected === received);
  });

  /** AC-6: an id no repo row holds is refused *after* the same comparison every other refusal makes. */
  it('AC-6: an unknown repo id compares the delivery token once before answering 401', async () => {
    const h = harness(null);

    await expect(h.controller.handle(request(), 'no-such-repo', DELIVERED)).rejects.toBeInstanceOf(AuthException);

    expect(safeEqualSecretMock).toHaveBeenCalledTimes(1);
    expect(safeEqualSecretMock).toHaveBeenCalledWith(expect.any(String), DELIVERED);
    // Nothing is read for a repo that does not exist.
    expect(h.readWebhookSecret).not.toHaveBeenCalled();
  });

  /** AC-7: a row of another provider is refused the same way, after the same comparison. */
  it('AC-7: a GitHub repo id compares the delivery token once before answering 401', async () => {
    const h = harness(gitlabRepo({ provider: 'github', host: 'https://github.com', githubInstallationId: 7n }));

    await expect(h.controller.handle(request(), 'gh-repo', DELIVERED)).rejects.toBeInstanceOf(AuthException);

    expect(safeEqualSecretMock).toHaveBeenCalledTimes(1);
    expect(safeEqualSecretMock).toHaveBeenCalledWith(expect.any(String), DELIVERED);
    expect(h.readWebhookSecret).not.toHaveBeenCalled();
  });

  /** The refusal that already compared keeps comparing: one call, and 401 for a token that is not the secret. */
  it('a GitLab repo with a wrong token compares once and answers 401', async () => {
    const h = harness(gitlabRepo());

    await expect(h.controller.handle(request(), 'r1', 'not-the-secret')).rejects.toBeInstanceOf(AuthException);

    expect(safeEqualSecretMock).toHaveBeenCalledTimes(1);
    expect(safeEqualSecretMock).toHaveBeenCalledWith(STORED_SECRET, 'not-the-secret');
  });

  /** A GitLab row that stores no secret is a refusal too, and it never skips the comparison. */
  it('a GitLab repo with no stored secret compares once and answers 401', async () => {
    const h = harness(gitlabRepo());
    h.readWebhookSecret.mockResolvedValue(null as never);

    await expect(h.controller.handle(request(), 'r1', DELIVERED)).rejects.toBeInstanceOf(AuthException);

    expect(safeEqualSecretMock).toHaveBeenCalledTimes(1);
  });

  /** The same comparison also admits a delivery that carries the secret: the refusals are not the only path. */
  it('answers the repo when the delivered token is the stored secret', async () => {
    const h = harness(gitlabRepo());

    await expect(h.controller.handle(request(), 'r1', STORED_SECRET)).resolves.toMatchObject({ data: { received: true } });

    expect(safeEqualSecretMock).toHaveBeenCalledTimes(1);
    expect(safeEqualSecretMock).toHaveBeenCalledWith(STORED_SECRET, STORED_SECRET);
  });
});
