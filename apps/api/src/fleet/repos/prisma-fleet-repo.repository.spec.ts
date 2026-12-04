/**
 * The Prisma client is faked here so this runs without a database: the GitLab remote lookup reads
 * a bounded page of the rows that carry the whole identity, never the whole table (the API data
 * rule), and it matches that identity literally — `LOWER(a) = LOWER(b)`, never `ILIKE`, where the
 * `_` of a namespace such as `grp_one` would also match `grpXone`.
 */
import type { PrismaService } from '@nathapp/nestjs-prisma';
import type { PrismaClient } from '../../generated/prisma/client';
import { MAX_GITLAB_REMOTE_CANDIDATES, PrismaFleetRepoRepository } from './prisma-fleet-repo.repository';

/** A rendered `Prisma.Sql`: the SQL fragments and the parameters that sit between them. */
interface SqlLike {
  strings: readonly string[];
  values: readonly unknown[];
}

function build(ids: Array<{ id: string }> = [], rows: Record<string, unknown>[] = []): {
  repo: PrismaFleetRepoRepository;
  queryRaw: ReturnType<typeof vi.fn>;
  findMany: ReturnType<typeof vi.fn>;
} {
  const queryRaw = vi.fn(async (_query: SqlLike) => ids);
  const findMany = vi.fn(async (_args: Record<string, unknown>) => rows);
  const repo = new PrismaFleetRepoRepository({ client: { $queryRaw: queryRaw, fleetRepo: { findMany } } } as unknown as PrismaService<PrismaClient>);
  return { repo, queryRaw, findMany };
}

/** The rendered SQL with every parameter replaced by a placeholder. */
const sqlText = (query: SqlLike): string => query.strings.join('?');

/** A stored repo row as the hydration read answers it (only what `toDomain` reads matters). */
function repoRow(id: string): Record<string, unknown> {
  return {
    id, projectId: 'p1', provider: 'gitlab', owner: 'grp', name: 'app', host: 'https://gitlab.com',
    defaultBranch: 'main', createdById: 'u1', createdAt: new Date('2026-01-01T00:00:00.000Z'),
    autoReview: false, autoReviewProfiles: [], autoReviewMaxCostUsd: 1, autoReviewEnabledById: null,
    autoReviewEnabledByType: null, autoReviewEnabledAt: null, fixTrustDetectedChecks: false,
    fixAllowUnprotected: false, ruleOverride: null, gitlabCredential: null,
  };
}

describe('PrismaFleetRepoRepository.findGitLabByRemote', () => {
  it('matches the whole identity with literal case-insensitive equality, in registration order and within a bound', async () => {
    const { repo, queryRaw } = build();

    await repo.findGitLabByRemote([{ host: 'https://gitlab.com', owner: 'grp', name: 'app' }]);

    const query = queryRaw.mock.calls[0][0] as SqlLike;
    const text = sqlText(query);
    expect(text).toContain('SELECT "id" FROM "FleetRepo"');
    expect(text).toContain('"provider" = \'gitlab\'');
    expect(text).toContain('ORDER BY "createdAt" ASC, "id" ASC');
    expect(text).toContain('LIMIT ?');
    // Every column compares through LOWER on both sides: a `_` or `%` in a stored or requested
    // identity stays a character, which ILIKE would read as a wildcard.
    expect(text).not.toContain('ILIKE');
    for (const column of ['host', 'owner', 'name']) {
      expect(text.match(new RegExp(`LOWER\\("${column}"\\) = LOWER\\(`, 'g'))).toHaveLength(2);
    }
    // The values carry the identity (and its trailing-slash host variant) and the bound, never a
    // wildcard pattern.
    expect(query.values).toEqual(['https://gitlab.com', 'grp', 'app', 'https://gitlab.com/', 'grp', 'app', MAX_GITLAB_REMOTE_CANDIDATES]);
  });

  it('hydrates the rows in the filter\'s order, not the order the hydration read answers', async () => {
    const { repo, findMany } = build([{ id: 'b' }, { id: 'a' }], [repoRow('a'), repoRow('b')]);

    const found = await repo.findGitLabByRemote([{ host: 'https://gitlab.com', owner: 'grp', name: 'app' }]);

    expect(findMany).toHaveBeenCalledWith({ where: { id: { in: ['b', 'a'] } }, take: MAX_GITLAB_REMOTE_CANDIDATES });
    expect(found.map((row) => row.id)).toEqual(['b', 'a']);
  });

  it('keeps a positive, finite bound on the read', () => {
    expect(MAX_GITLAB_REMOTE_CANDIDATES).toBeGreaterThan(0);
    expect(Number.isFinite(MAX_GITLAB_REMOTE_CANDIDATES)).toBe(true);
  });

  it('reads nothing without an identity', async () => {
    const { repo, queryRaw } = build();

    await expect(repo.findGitLabByRemote([])).resolves.toEqual([]);
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
/**
 * US-002 AC-12: the webhook secret is projected as a boolean, never as the ciphertext. The admin page
 * has to know whether a repo has a secret (to offer "Regenerate"), and the encrypted column holds it:
 * the read answers `webhookSecretSet` and drops the column, so no answer can leak the ciphertext.
 */
describe('PrismaFleetRepoRepository gitlab webhook secret projection', () => {
  function buildRead(row: Record<string, unknown>) {
    const findUnique = vi.fn(async (_args: Record<string, unknown>) => row);
    const repo = new PrismaFleetRepoRepository({
      client: { fleetRepo: { findUnique } },
    } as unknown as PrismaService<PrismaClient>);
    return { repo, findUnique };
  }

  const gitlabRow = (encryptedWebhookSecret: string | null): Record<string, unknown> => ({
    ...repoRow('r1'),
    gitlabCredential: {
      gitlabProjectId: 42, readTokenUsername: 'koda-read', writeTokenUsername: 'koda-bot',
      writeTokenIsBot: true, readTokenExpiresAt: null, writeTokenExpiresAt: null,
      readTokenInvalidAt: null, writeTokenInvalidAt: null, encryptedWebhookSecret,
    },
  });

  it('answers webhookSecretSet true without carrying the ciphertext', async () => {
    const { repo } = buildRead(gitlabRow('enc-secret-ciphertext'));

    const found = await repo.findById('r1');

    expect(found?.gitlabCredential?.webhookSecretSet).toBe(true);
    expect(found?.gitlabCredential).not.toHaveProperty('encryptedWebhookSecret');
    expect(JSON.stringify(found)).not.toContain('enc-secret-ciphertext');
  });

  it('answers webhookSecretSet false when the column is null', async () => {
    const { repo } = buildRead(gitlabRow(null));

    expect((await repo.findById('r1'))?.gitlabCredential?.webhookSecretSet).toBe(false);
  });

  it('selects the encrypted column without selecting anything it must not answer', async () => {
    const { repo, findUnique } = buildRead(gitlabRow(null));

    await repo.findById('r1');

    // The select names the boolean's source; the token columns are not part of it either.
    expect(JSON.stringify(findUnique.mock.calls[0][0])).toContain('encryptedWebhookSecret');
    expect(JSON.stringify(findUnique.mock.calls[0][0])).not.toContain('encryptedReadToken');
  });
});
