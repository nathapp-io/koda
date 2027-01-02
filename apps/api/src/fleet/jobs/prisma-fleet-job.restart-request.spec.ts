/**
 * Review B2 (re-review): the restart request is taken for the boot of the sync that takes it, not for whatever boot
 * is stored on the row at the moment the statement runs. The Prisma client is faked here so this runs without a
 * database: what is pinned is the statement — one conditional clear that also filters on the calling boot, so an
 * overlapping poll of a boot that is gone leaves the request untouched — and the reading of the row it answers.
 * Its behaviour against PostgreSQL is pinned by the overlapping-sync case in
 * `test/integration/fleet/runner-reprobe.integration.spec.ts`.
 */
import type { PrismaService } from '@nathapp/nestjs-prisma';
import type { PrismaClient } from '../../generated/prisma/client';
import { PrismaFleetJobRepository } from './prisma-fleet-job.repository';

/** A `Prisma.sql` fragment: its SQL strings and the parameters that sit between them. */
interface SqlLike {
  strings: readonly string[];
  values: readonly unknown[];
}

const isSql = (part: unknown): part is SqlLike =>
  typeof part === 'object' && part !== null && Array.isArray((part as SqlLike).strings);

/** The SQL with every parameter replaced by `?`, nested fragments inlined, and the parameters in order. */
function render(strings: readonly string[], values: readonly unknown[]): { text: string; values: unknown[] } {
  let text = '';
  const flat: unknown[] = [];
  strings.forEach((fragment, index) => {
    text += fragment;
    if (index >= values.length) return;
    const value = values[index];
    if (isSql(value)) {
      const inner = render(value.strings, value.values);
      text += inner.text;
      flat.push(...inner.values);
    } else {
      text += '?';
      flat.push(value);
    }
  });
  return { text, values: flat };
}

/** A tagged `$queryRaw` call: the tag's strings first, then one argument per placeholder. */
const renderCall = (call: readonly unknown[]): { text: string; values: unknown[] } =>
  render(call[0] as readonly string[], call.slice(1));

const now = new Date('2027-03-01T12:00:00.000Z');

function build(rows: Array<{ requestedAt: Date; requestedBootId: string | null; bootId: string }>): {
  repo: PrismaFleetJobRepository;
  queryRaw: ReturnType<typeof vi.fn>;
} {
  const queryRaw = vi.fn(async (..._args: unknown[]) => rows);
  const repo = new PrismaFleetJobRepository({ client: { $queryRaw: queryRaw } } as unknown as PrismaService<PrismaClient>);
  return { repo, queryRaw };
}

describe('PrismaFleetJobRepository.takeRestartRequest', () => {
  it('filters the read and the clear on the calling sync boot, and leaves the row when the stored boot is another', async () => {
    // The runner row is on boot-b, the request names boot-b, and this poll is boot-a's: the statement matches
    // nothing, so it neither clears the request nor answers with it.
    const { repo, queryRaw } = build([]);

    expect(await repo.takeRestartRequest('r1', now, 'boot-a')).toBe(false);

    const query = renderCall(queryRaw.mock.calls[0] as unknown[]);
    // The clear joins the row the locked read answered, so the one boot filter there holds for both, and the read
    // always runs first: what was stored is answered, never the cleared row.
    expect(query.text.match(/AND "bootId" = \?/g)).toHaveLength(1);
    expect(query.text).toContain('WHERE r."id" = taken."id"');
    expect(query.text).toContain('FOR UPDATE');
    expect(query.text).toContain('SET "restartRequestedAt" = NULL, "restartRequestedBootId" = NULL');
    expect(query.values).toEqual(['r1', 'boot-a']);
  });

  it('keeps the two-argument spec call comparing the request with the boot stored on the row', async () => {
    const { repo, queryRaw } = build([]);

    await repo.takeRestartRequest('r1', now);

    const query = renderCall(queryRaw.mock.calls[0] as unknown[]);
    expect(query.text).not.toContain('"bootId" = ?');
    expect(query.text).toContain('FOR UPDATE');
    expect(query.values).toEqual(['r1']);
  });

  it('answers true for a fresh request of the boot it was made for', async () => {
    const requestedAt = new Date(now.getTime() - 1_000);
    const { repo } = build([{ requestedAt, requestedBootId: 'boot-b', bootId: 'boot-b' }]);

    expect(await repo.takeRestartRequest('r1', now, 'boot-b')).toBe(true);
  });

  it('answers false for a request older than the five-minute window, though it was cleared', async () => {
    const requestedAt = new Date(now.getTime() - 301_000);
    const { repo } = build([{ requestedAt, requestedBootId: 'boot-b', bootId: 'boot-b' }]);

    expect(await repo.takeRestartRequest('r1', now, 'boot-b')).toBe(false);
  });

  it('answers false for a fresh request made for a boot the runner no longer runs', async () => {
    const requestedAt = new Date(now.getTime() - 1_000);
    const { repo } = build([{ requestedAt, requestedBootId: 'boot-1', bootId: 'boot-2' }]);

    expect(await repo.takeRestartRequest('r1', now, 'boot-2')).toBe(false);
  });

  it('answers false when the runner has no request at all', async () => {
    const { repo } = build([]);

    expect(await repo.takeRestartRequest('r1', now, 'boot-b')).toBe(false);
  });
});
