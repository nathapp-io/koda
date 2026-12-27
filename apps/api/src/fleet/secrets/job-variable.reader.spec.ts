import { Logger } from '@nestjs/common';
import { providerScopeLookupKey } from '../provider-credentials/provider-credential.domain';
import { JobVariableReader } from './job-variable.reader';
import {
  DELIVERABLE_ROWS_MAX,
  type ISecretRepository,
  type JobVariableScope,
  type Secret,
  type SecretScope,
} from './secret.domain';
import { InMemorySecretValueStore } from './store/test-helpers/in-memory-secret-value-store';
import { StaticSecretStoreRegistry } from './store/test-helpers/static-secret-store-registry';

const SENTINEL = 'sentinel-value-that-must-not-be-logged';
const SCOPE: JobVariableScope = { projectId: 'project-1', repoId: 'repo-1' };

let sequence = 0;

function row(overrides: Partial<Secret> = {}): Secret {
  sequence += 1;
  const scope: SecretScope = overrides.scope ?? 'GLOBAL';
  const projectId = scope === 'GLOBAL' ? null : 'project-1';
  const repoId = scope === 'REPO' ? 'repo-1' : null;
  return {
    id: `secret-${sequence}`,
    scope,
    scopeKey: scope === 'GLOBAL' ? 'global' : scope === 'PROJECT' ? `project:${projectId}` : `repo:${repoId}`,
    projectId,
    repoId,
    name: `NAME_${sequence}`,
    level: 'LOW',
    deliveries: ['JOB_VARIABLE'],
    maskHosts: [],
    storeId: 'bao',
    storeKey: `low/secret-${sequence}/1`,
    version: 1,
    createdById: 'user-1',
    updatedById: 'user-1',
    disabledAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

/** The SQL filter of `listDeliverable` is covered against PostgreSQL; this fake answers what it is given. */
function setup(rows: Secret[], values: Record<string, string> = {}) {
  const store = new InMemorySecretValueStore('bao');
  const current = new Map(rows.map((entry) => [entry.id, entry]));
  const repository = {
    listDeliverable: vi.fn(async (_scope: JobVariableScope) => rows),
    findById: vi.fn(async (id: string) => current.get(id) ?? null),
    listDeliverableNames: vi.fn(
      async (scopes: readonly JobVariableScope[]) =>
        scopes.map((scope) => ({ scope, names: rows.map((entry) => entry.name) })),
    ),
  };
  const reader = new JobVariableReader(
    repository as unknown as ISecretRepository,
    new StaticSecretStoreRegistry([store], { LOW: 'bao' }),
  );
  const fill = async () => {
    for (const entry of rows) await store.put(entry.storeKey, values[entry.id] ?? `value-of-${entry.id}`);
  };
  return { reader, store, repository, current, fill };
}

async function resolved(reader: JobVariableReader, scope: JobVariableScope = SCOPE) {
  const resolution = await reader.resolve(scope);
  if (!('variables' in resolution)) throw new Error(`not resolved: ${resolution.reason}`);
  return resolution.variables;
}

describe('JobVariableReader', () => {
  let logged: Array<ReturnType<typeof vi.spyOn>>;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logged = (['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const).map((level) =>
      vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
    );
    logged.forEach((spy) => spy.mockClear());
    warn = logged[2];
  });

  afterEach(() => {
    logged.forEach((spy) => spy.mockRestore());
  });

  const logLines = () => JSON.stringify(logged.flatMap((spy) => spy.mock.calls));

  it('answers each variable with its id, name, version, scope and value', async () => {
    const entry = row({ scope: 'PROJECT', name: 'API_KEY', version: 3 });
    const { reader, fill, repository } = setup([entry], { [entry.id]: SENTINEL });
    await fill();

    expect(await reader.resolve(SCOPE)).toEqual({
      ok: true,
      variables: [{ secretId: entry.id, name: 'API_KEY', version: 3, scope: 'PROJECT', value: SENTINEL }],
      masked: [],
    });
    expect(repository.listDeliverable).toHaveBeenCalledWith(SCOPE);
    expect(logLines()).not.toContain(SENTINEL);
  });

  it('answers no variables for a scope without rows', async () => {
    const { reader } = setup([]);

    expect(await reader.resolve(SCOPE)).toEqual({ ok: true, variables: [], masked: [] });
  });

  it('takes one variable per name: REPO over PROJECT over GLOBAL, whatever the row order', async () => {
    const rows = [
      row({ scope: 'GLOBAL', name: 'ALL', id: 'all-global' }),
      row({ scope: 'REPO', name: 'ALL', id: 'all-repo' }),
      row({ scope: 'PROJECT', name: 'ALL', id: 'all-project' }),
      row({ scope: 'PROJECT', name: 'TWO', id: 'two-project' }),
      row({ scope: 'GLOBAL', name: 'TWO', id: 'two-global' }),
      row({ scope: 'GLOBAL', name: 'ONE', id: 'one-global' }),
    ];
    const { reader, fill, store } = setup(rows);
    await fill();
    const get = vi.spyOn(store, 'get');

    const variables = await resolved(reader);

    expect(variables.map((variable) => [variable.name, variable.secretId])).toEqual([
      ['ALL', 'all-repo'],
      ['TWO', 'two-project'],
      ['ONE', 'one-global'],
    ]);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('skips a name a job variable may not use, with one warning that carries the secret id only', async () => {
    const refused = row({ name: 'GH_HOST', id: 'refused-row' });
    const kept = row({ name: 'API_KEY' });
    const { reader, fill } = setup([refused, kept], { [refused.id]: SENTINEL });
    await fill();

    expect((await resolved(reader)).map((variable) => variable.name)).toEqual(['API_KEY']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain('refused-row');
    expect(logLines()).not.toContain('GH_HOST');
    expect(logLines()).not.toContain(SENTINEL);
  });

  it('reads the new value when the value was rotated after the rows were listed', async () => {
    const entry = row({ name: 'API_KEY' });
    const { reader, store, current, repository } = setup([entry]);
    current.set(entry.id, { ...entry, storeKey: 'low/rotated/2', version: 2 });
    await store.put('low/rotated/2', 'new-value');

    expect(await resolved(reader)).toEqual([
      { secretId: entry.id, name: 'API_KEY', version: 2, scope: 'GLOBAL', value: 'new-value' },
    ]);
    expect(repository.findById).toHaveBeenCalledTimes(1);
  });

  it('answers store_unavailable when the value is absent a second time', async () => {
    const entry = row();
    const { reader, store } = setup([entry]);
    const get = vi.spyOn(store, 'get');

    expect(await reader.resolve(SCOPE)).toEqual({ ok: false, reason: 'store_unavailable' });
    expect(get).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain(entry.id);
    expect(String(warn.mock.calls[0])).toContain('bao');
  });

  it.each<[string, Secret | null]>([
    ['deleted', null],
    ['disabled', row({ id: 'changed', disabledAt: new Date(0) })],
    ['raised above LOW', row({ id: 'changed', level: 'STANDARD' })],
    ['no longer a job variable', row({ id: 'changed', deliveries: [] })],
    ['moved to another project', row({ id: 'changed', scope: 'PROJECT', projectId: 'project-2' })],
    ['moved to another repo', row({ id: 'changed', scope: 'REPO', repoId: 'repo-2' })],
  ])('drops a variable whose value is absent because it was %s meanwhile', async (_change, changed) => {
    const gone = row({ id: 'changed', name: 'GONE' });
    const kept = row({ name: 'KEPT' });
    const { reader, store, current, repository } = setup([gone, kept]);
    await store.put(kept.storeKey, 'kept-value');
    repository.listDeliverable.mockResolvedValueOnce([gone, kept]).mockResolvedValue([kept]);
    if (changed) current.set(gone.id, changed);
    else current.delete(gone.id);

    expect((await resolved(reader)).map((variable) => variable.name)).toEqual(['KEPT']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('answers the PROJECT value when a REPO override of the name is removed during the read', async () => {
    const override = row({ id: 'override', scope: 'REPO', name: 'API_KEY' });
    const fallback = row({ id: 'fallback', scope: 'PROJECT', name: 'API_KEY' });
    const { reader, store, current, repository } = setup([override, fallback]);
    await store.put(fallback.storeKey, 'project-value');
    current.delete(override.id);
    repository.listDeliverable.mockResolvedValueOnce([override, fallback]).mockResolvedValue([fallback]);

    expect((await resolved(reader)).map(({ secretId, value }) => [secretId, value])).toEqual([['fallback', 'project-value']]);
    expect(repository.listDeliverable).toHaveBeenCalledTimes(2);
  });

  it('answers store_unavailable when a second pass also has to drop a variable', async () => {
    const first = row({ id: 'first', name: 'API_KEY' });
    const second = row({ id: 'second', name: 'API_KEY' });
    const { reader, current, repository } = setup([first]);
    current.clear();
    repository.listDeliverable.mockResolvedValueOnce([first]).mockResolvedValue([second]);

    expect(await reader.resolve(SCOPE)).toEqual({ ok: false, reason: 'store_unavailable' });
    expect(repository.listDeliverable).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  describe('time budget', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('answers store_unavailable after 15 seconds, with one warning that counts the unread variables', async () => {
      const rows = Array.from({ length: 10 }, () => row());
      const { reader, store } = setup(rows);
      let reads = 0;
      vi.spyOn(store, 'get').mockImplementation(() => {
        reads += 1;
        return reads <= 8 ? Promise.resolve(SENTINEL) : new Promise<string>(() => undefined);
      });
      let answer: unknown;
      void reader.resolve(SCOPE).then((resolution) => {
        answer = resolution;
      });

      await vi.advanceTimersByTimeAsync(14_999);
      expect(answer).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);

      expect(answer).toEqual({ ok: false, reason: 'store_unavailable' });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0])).toContain('2 variables not read');
      expect(logLines()).not.toContain(SENTINEL);
    });

    it('starts no further read once the budget is spent, and discards what arrives late', async () => {
      const rows = Array.from({ length: 20 }, () => row());
      const { reader, store } = setup(rows);
      const release: Array<() => void> = [];
      const get = vi.spyOn(store, 'get').mockImplementation(
        () => new Promise<string>((resolve) => release.push(() => resolve(SENTINEL))),
      );
      const pending = reader.resolve(SCOPE);

      await vi.advanceTimersByTimeAsync(15_000);
      release.forEach((done) => done());
      await vi.advanceTimersByTimeAsync(0);

      expect(await pending).toEqual({ ok: false, reason: 'store_unavailable' });
      expect(get).toHaveBeenCalledTimes(8);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0])).toContain('20 variables not read');
    });

    it('leaves no timer behind a resolution that answers in time', async () => {
      const { reader, fill } = setup([row()]);
      await fill();

      await resolved(reader);

      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it.each(['locked', 'unreachable', 'denied'] as const)(
    'answers store_unavailable and no partial list when the store is %s',
    async (failure) => {
      const rows = [row(), row()];
      const { reader, store, fill } = setup(rows, { [rows[0].id]: SENTINEL });
      await fill();
      store.setFailure(failure);

      expect(await reader.resolve(SCOPE)).toEqual({ ok: false, reason: 'store_unavailable' });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0])).toContain(`SecretStoreUnavailableError (${failure})`);
      expect(String(warn.mock.calls[0])).toContain(rows[0].id);
    },
  );

  it('answers store_unavailable when one read of many fails, and never logs what the store said', async () => {
    const rows = [row(), row()];
    const { reader, store, fill } = setup(rows);
    await fill();
    vi.spyOn(store, 'get')
      .mockResolvedValueOnce(SENTINEL)
      .mockRejectedValueOnce(new TypeError(`refused: ${SENTINEL}`));

    expect(await reader.resolve(SCOPE)).toEqual({ ok: false, reason: 'store_unavailable' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain('TypeError');
    expect(logLines()).not.toContain(SENTINEL);
  });

  it('answers store_unavailable for a row on a store the registry does not know', async () => {
    const entry = row({ storeId: 'retired' });
    const { reader } = setup([entry]);

    expect(await reader.resolve(SCOPE)).toEqual({ ok: false, reason: 'store_unavailable' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain('retired');
  });

  it('reads at most 8 values at a time', async () => {
    const rows = Array.from({ length: 20 }, () => row());
    const { reader, store, fill } = setup(rows);
    await fill();
    let running = 0;
    let most = 0;
    vi.spyOn(store, 'get').mockImplementation(async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setImmediate(resolve));
      running -= 1;
      return 'value';
    });

    expect(await resolved(reader)).toHaveLength(20);
    expect(most).toBe(8);
  });

  it('delivers 64 variables, and answers limit_exceeded for 65 without reading a value', async () => {
    const rows = Array.from({ length: 65 }, () => row());
    const within = setup(rows.slice(0, 64));
    await within.fill();
    const over = setup(rows);
    const get = vi.spyOn(over.store, 'get');

    expect(await resolved(within.reader)).toHaveLength(64);
    expect(await over.reader.resolve(SCOPE)).toEqual({ ok: false, reason: 'limit_exceeded' });
    expect(get).not.toHaveBeenCalled();
  });

  it('counts variables after precedence and skipping', async () => {
    const rows = [
      ...Array.from({ length: 64 }, (_, index) => row({ name: `V${index}` })),
      row({ name: 'V0', scope: 'PROJECT' }),
      row({ name: 'PATH' }),
    ];
    const { reader, fill } = setup(rows);
    await fill();

    expect(await resolved(reader)).toHaveLength(64);
  });

  it('answers limit_exceeded when the row read reached its bound, rather than a partial list', async () => {
    const rows = [
      ...Array.from({ length: DELIVERABLE_ROWS_MAX - 1 }, () => row({ name: 'PATH' })),
      row({ name: 'API_KEY' }),
    ];
    const { reader, fill } = setup(rows);
    await fill();

    expect(await reader.resolve(SCOPE)).toEqual({ ok: false, reason: 'limit_exceeded' });
  });

  it.each([
    [0, { ok: true }],
    [1, { ok: false, reason: 'limit_exceeded' }],
  ])('limits the values to 262144 UTF-8 bytes in total (%d over)', async (extra, expected) => {
    // Two bytes a character: the count is of bytes, not of characters.
    const rows = [row({ id: 'big' }), row({ id: 'rest' })];
    const { reader, fill } = setup(rows, { big: 'é'.repeat(131_000), rest: 'x'.repeat(144 + extra) });
    await fill();

    expect(await reader.resolve(SCOPE)).toMatchObject(expected);
  });

  describe('masked rows', () => {
    const hosts = ['api.example.com'];
    const masked = (overrides: Partial<Secret> = {}) =>
      row({ level: 'STANDARD', deliveries: ['MASKED_VARIABLE'], maskHosts: hosts, name: 'KEY', ...overrides });

    it('lists a REPO masked row by name and hosts, hiding the GLOBAL value without reading it', async () => {
      const wider = row({ name: 'KEY' });
      const { reader, store, fill } = setup([wider, masked({ scope: 'REPO' })]);
      await fill();
      const get = vi.spyOn(store, 'get');

      expect(await reader.resolve(SCOPE)).toEqual({ ok: true, variables: [], masked: [{ name: 'KEY', hosts }] });
      expect(get).not.toHaveBeenCalled();
    });

    it('delivers a REPO value over a GLOBAL masked row, and lists nothing as masked', async () => {
      const own = row({ scope: 'REPO', name: 'KEY' });
      const { reader, fill } = setup([masked(), own]);
      await fill();

      expect(await reader.resolve(SCOPE)).toMatchObject({ variables: [{ secretId: own.id }], masked: [] });
    });

    it('never calls the store for masked rows only', async () => {
      const { reader, store } = setup([masked(), masked({ name: 'OTHER' })]);
      const get = vi.spyOn(store, 'get');

      expect(await reader.resolve(SCOPE)).toEqual({
        ok: true,
        variables: [],
        masked: [{ name: 'KEY', hosts }, { name: 'OTHER', hosts }],
      });
      expect(get).not.toHaveBeenCalled();
    });

    it('lists a masked row that replaced a LOW one while the values were read', async () => {
      const low = row({ id: 'changed', name: 'KEY' });
      const raised = masked({ id: 'changed' });
      const { reader, current, repository } = setup([low]);
      current.set(low.id, raised);
      repository.listDeliverable.mockResolvedValueOnce([low]).mockResolvedValue([raised]);

      expect(await reader.resolve(SCOPE)).toEqual({ ok: true, variables: [], masked: [{ name: 'KEY', hosts }] });
    });

    it('counts both deliveries toward the 64 names', async () => {
      const rows = Array.from({ length: 65 }, (_, index) =>
        index % 2 === 0 ? masked({ name: `V${index}` }) : row({ name: `V${index}` }),
      );
      const { reader, store } = setup(rows);
      const get = vi.spyOn(store, 'get');

      expect(await reader.resolve(SCOPE)).toEqual({ ok: false, reason: 'limit_exceeded' });
      expect(get).not.toHaveBeenCalled();
    });

    describe('maskedRows', () => {
      it('lists the scope once for all the names', async () => {
        const rows = [masked(), masked({ name: 'OTHER' }), row({ name: 'PLAIN' })];
        const { reader, repository } = setup(rows);
        const list = vi.spyOn(repository, 'listDeliverable');

        const found = await reader.maskedRows(SCOPE, ['KEY', 'OTHER', 'PLAIN', 'ABSENT']);

        expect([...found.keys()].sort()).toEqual(['KEY', 'OTHER']);
        expect(list).toHaveBeenCalledTimes(1);
      });

      it('answers the masked row nearest to the job, without touching a store', async () => {
        const wider = masked();
        const near = masked({ scope: 'REPO' });
        const { reader, store } = setup([wider, near, masked({ name: 'OTHER' })]);
        const get = vi.spyOn(store, 'get');

        expect(await reader.maskedRows(SCOPE, ['KEY'])).toEqual(new Map([['KEY', near]]));
        expect(get).not.toHaveBeenCalled();
      });

      it.each<[string, Secret[], string]>([
        ['the nearest row is LOW', [masked(), row({ scope: 'REPO', name: 'KEY' })], 'KEY'],
        ['no row has the name', [masked()], 'OTHER'],
        ['the name may not be a job variable', [masked({ name: 'PATH' })], 'PATH'],
      ])('leaves the name out when %s, without touching a store', async (_case, rows, name) => {
        const { reader, store } = setup(rows);
        const get = vi.spyOn(store, 'get');

        expect(await reader.maskedRows(SCOPE, [name])).toEqual(new Map());
        expect(get).not.toHaveBeenCalled();
      });

      it('answers nothing when the row read reached its bound', async () => {
        const rows = [masked(), ...Array.from({ length: DELIVERABLE_ROWS_MAX - 1 }, () => row({ name: 'PATH' }))];
        const { reader } = setup(rows);

        expect(await reader.maskedRows(SCOPE, ['KEY'])).toEqual(new Map());
      });
    });
  });

  describe('readMasked', () => {
    const masked = (overrides: Partial<Secret> = {}) =>
      row({ name: 'API_KEY', level: 'STANDARD', deliveries: ['MASKED_VARIABLE'], maskHosts: ['api.example.com'], ...overrides });
    const answered = (entry: Secret, value: string) => ({
      kind: 'value',
      variable: { secretId: entry.id, name: entry.name, version: entry.version, scope: entry.scope, value },
    });

    it('answers the value of each row, in the order asked', async () => {
      const first = masked();
      const second = masked({ name: 'OTHER_KEY' });
      const { reader, fill } = setup([first, second], { [first.id]: 'one', [second.id]: 'two' });
      await fill();

      expect(await reader.readMasked([{ scope: SCOPE, row: second }, { scope: SCOPE, row: first }])).toEqual([
        answered(second, 'two'),
        answered(first, 'one'),
      ]);
    });

    it('reads an absent value once more against the current row', async () => {
      const listed = masked();
      const { reader, store, current } = setup([listed]);
      const rotated = { ...listed, version: 2, storeKey: `${listed.storeKey}-rotated` };
      current.set(listed.id, rotated);
      await store.put(rotated.storeKey, 'fresh');

      expect(await reader.readMasked([{ scope: SCOPE, row: listed }])).toEqual([answered(rotated, 'fresh')]);
    });

    it('fails a value that is absent again, naming only the secret and the store', async () => {
      const listed = masked();
      const { reader } = setup([listed]);

      expect(await reader.readMasked([{ scope: SCOPE, row: listed }])).toEqual([
        { kind: 'failed', secretId: listed.id, storeId: 'bao', detail: 'value absent' },
      ]);
    });

    it.each<[string, (listed: Secret) => Secret | null]>([
      ['gone', () => null],
      ['disabled', (listed) => ({ ...listed, disabledAt: new Date(0) })],
      ['no longer masked', (listed) => ({ ...listed, level: 'LOW', deliveries: ['JOB_VARIABLE'] })],
      ['moved to another project', (listed) => ({ ...listed, scope: 'PROJECT', projectId: 'project-9' })],
    ])('drops an absent value whose row is %s', async (_label, change) => {
      const listed = masked();
      const { reader, current } = setup([listed]);
      const next = change(listed);
      if (next) current.set(listed.id, next);
      else current.delete(listed.id);

      expect(await reader.readMasked([{ scope: SCOPE, row: listed }])).toEqual([{ kind: 'dropped' }]);
    });

    it('fails the one read a locked store refuses, and one whose row cannot be read again', async () => {
      const locked = masked();
      const { reader, store, fill, repository } = setup([locked]);
      await fill();
      store.setFailure('locked');

      const [refused] = await reader.readMasked([{ scope: SCOPE, row: locked }]);
      expect(refused).toMatchObject({ kind: 'failed', secretId: locked.id });
      expect(JSON.stringify(refused)).not.toContain(`value-of-${locked.id}`);

      store.setFailure(null);
      repository.findById.mockRejectedValueOnce(new TypeError(SENTINEL));
      const absent = masked({ storeKey: 'low/nothing/1' });
      expect(await reader.readMasked([{ scope: SCOPE, row: absent }])).toEqual([
        { kind: 'failed', secretId: absent.id, storeId: 'bao', detail: 'TypeError' },
      ]);
    });

    it('gives up after its time budget, keeping what was read', async () => {
      vi.useFakeTimers();
      try {
        const quick = masked();
        const slow = masked({ name: 'OTHER_KEY' });
        const { reader, store, fill } = setup([quick, slow], { [quick.id]: 'one' });
        await fill();
        const get = store.get.bind(store);
        vi.spyOn(store, 'get').mockImplementation((key) =>
          key === slow.storeKey ? new Promise<string>(() => undefined) : get(key));

        const reading = reader.readMasked([{ scope: SCOPE, row: quick }, { scope: SCOPE, row: slow }]);
        await vi.advanceTimersByTimeAsync(15_000);

        expect(await reading).toEqual([
          answered(quick, 'one'),
          { kind: 'failed', secretId: slow.id, storeId: 'bao', detail: 'out of time' },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reads at most 8 values at a time', async () => {
      const rows = Array.from({ length: 20 }, (_, index) => masked({ name: `KEY_${index}` }));
      const { reader, store, fill } = setup(rows);
      await fill();
      const get = store.get.bind(store);
      let reading = 0;
      let most = 0;
      vi.spyOn(store, 'get').mockImplementation(async (key) => {
        reading += 1;
        most = Math.max(most, reading);
        await Promise.resolve();
        reading -= 1;
        return get(key);
      });

      expect(await reader.readMasked(rows.map((entry) => ({ scope: SCOPE, row: entry })))).toHaveLength(20);
      expect(most).toBe(8);
    });
  });

  describe('hasAny', () => {
    it('answers the keys of the scopes with a deliverable name, reading no value', async () => {
      const { reader, repository, store } = setup([]);
      const get = vi.spyOn(store, 'get');
      const with_ = { projectId: 'project-1', repoId: 'repo-1' };
      const refusedOnly = { projectId: 'project-2', repoId: null };
      const none = { projectId: 'project-3', repoId: null };
      repository.listDeliverableNames.mockResolvedValueOnce([
        { scope: with_, names: ['PATH', 'API_KEY'] },
        { scope: refusedOnly, names: ['PATH', 'GH_HOST'] },
        { scope: none, names: [] },
      ]);

      const found = await reader.hasAny([with_, refusedOnly, none]);

      expect([...found]).toEqual([providerScopeLookupKey(with_)]);
      expect(repository.listDeliverableNames).toHaveBeenCalledTimes(1);
      expect(get).not.toHaveBeenCalled();
    });

    it('takes 200 scopes, and refuses 201', async () => {
      const { reader, repository } = setup([]);
      const scopes = Array.from({ length: 201 }, (_, index) => ({ projectId: `p${index}`, repoId: null }));

      await expect(reader.hasAny(scopes.slice(0, 200))).resolves.toEqual(new Set());
      await expect(reader.hasAny(scopes)).rejects.toThrow('at most 200 scopes');
      expect(repository.listDeliverableNames).toHaveBeenCalledTimes(1);
    });
  });
});
