import type { NewSecret, Secret, SecretPatch } from '../secret.domain';

const scopeKeyOf = (row: { scope: string; projectId?: string | null; repoId?: string | null }): string =>
  row.scope === 'GLOBAL' ? 'global' : row.scope === 'PROJECT' ? `project:${row.projectId}` : `repo:${row.repoId}`;

/** The repository as the service sees it, holding its rows in a map. */
export class FakeSecretRepository {
  readonly rows = new Map<string, Secret>();
  readonly repoProjects = new Map([
    ['repo-1', 'project-1'],
    ['repo-2', 'project-2'],
  ]);
  inserts = 0;

  insert = async (data: NewSecret): Promise<Secret> => {
    this.inserts += 1;
    const now = new Date('2026-01-02T03:04:05.000Z');
    const row: Secret = {
      ...data,
      scopeKey: scopeKeyOf(data),
      projectId: data.projectId ?? null,
      repoId: data.repoId ?? null,
      version: 1,
      updatedById: data.createdById,
      disabledAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(row.id, row);
    return row;
  };
  findById = async (id: string): Promise<Secret | null> => this.rows.get(id) ?? null;
  lockById = async (id: string): Promise<Secret | null> => this.rows.get(id) ?? null;
  findRepoProject = async (repoId: string): Promise<string | null> => this.repoProjects.get(repoId) ?? null;
  patch = async (id: string, patch: SecretPatch): Promise<Secret | null> => {
    const current = this.rows.get(id);
    if (!current) return null;
    const merged = { ...current, ...patch };
    const next = { ...merged, scopeKey: scopeKeyOf(merged) };
    this.rows.set(id, next);
    return next;
  };
  remove = async (id: string): Promise<boolean> => this.rows.delete(id);
  countOffBoundStore = async (level: string, boundStoreId: string): Promise<number> =>
    [...this.rows.values()].filter((row) => row.level === level && row.storeId !== boundStoreId).length;
  listGlobal = async () => this.page([...this.rows.values()].filter((row) => row.scope === 'GLOBAL'));
  listForProject = async (projectId: string) =>
    this.page([...this.rows.values()].filter((row) => row.projectId === projectId));
  private page = (records: Secret[]) => ({
    records, total: records.length, current: 1, size: 50, hasNext: false, hasPrev: false,
  });
}
