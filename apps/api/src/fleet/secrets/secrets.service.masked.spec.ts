import type { SecretsService } from './secrets.service';
import {
  refusal,
  secretsServiceHarness,
  SENTINEL,
  validation,
  VALUE,
} from '../../../test/helpers/secrets-service-harness';

describe('SecretsService masked variables', () => {
  type Harness = ReturnType<typeof secretsServiceHarness>;
  let store: Harness['store'];
  let repository: Harness['repository'];
  let activity: Harness['activity'];
  let audit: Harness['audit'];
  let log: Harness['log'];
  let create: Harness['create'];
  let rowOf: Harness['rowOf'];
  let service: SecretsService;

  beforeEach(() => {
    const harness = secretsServiceHarness();
    ({ store, repository, activity, audit, log, create, rowOf } = harness);
    service = harness.service();
  });

  afterEach(() => vi.restoreAllMocks());

  const HOSTS = ['api.example.com'];
  const masked = (overrides: Partial<Parameters<SecretsService['createGlobal']>[1]> = {}) =>
    create({ level: 'STANDARD', deliveries: ['MASKED_VARIABLE'], maskHosts: HOSTS, ...overrides });
  const update = (id: string, patch: Parameters<SecretsService['updateGlobal']>[2]) =>
    service.updateGlobal('user-1', id, patch);
  const BROKEN = `${SENTINEL}\nsecond-line`;

  it('creates a masked secret with its hosts', async () => {
    const dto = await masked({ maskHosts: ['API.Example.com'] });

    expect(rowOf(dto.id)).toMatchObject({ deliveries: ['MASKED_VARIABLE'], maskHosts: HOSTS });
    expect(dto).toMatchObject({ deliveries: ['MASKED_VARIABLE'], maskHosts: HOSTS });
  });

  it.each([[undefined], [[]], [['localhost']], [null as never]])('refuses masking without hosts (%j)', async (maskHosts) => {
    await expect(masked({ maskHosts })).rejects.toMatchObject(validation('maskHosts'));

    expect(store.keys()).toEqual([]);
    expect(repository.inserts).toBe(0);
  });

  it('refuses hosts on a secret that is not masked', async () => {
    await expect(masked({ deliveries: ['CI_SECRET'] })).rejects.toMatchObject(validation('maskHosts'));
    const dto = await create({ level: 'STANDARD' });

    await expect(update(dto.id, { maskHosts: HOSTS })).rejects.toMatchObject(validation('maskHosts'));
    expect(rowOf(dto.id).maskHosts).toEqual([]);
  });

  it('refuses a masked value with a line break, on create and on rotate', async () => {
    await expect(masked({ value: BROKEN })).rejects.toMatchObject(validation('value'));
    expect(store.keys()).toEqual([]);
    const dto = await masked();
    const put = vi.spyOn(store, 'put');

    await expect(update(dto.id, { value: BROKEN })).rejects.toMatchObject(validation('value'));

    expect(put).not.toHaveBeenCalled();
    expect(rowOf(dto.id).version).toBe(1);
  });

  it('refuses a reserved name for a masked secret', async () => {
    await expect(masked({ name: 'GITHUB_TOKEN' })).rejects.toMatchObject(validation('deliveries'));

    expect(store.keys()).toEqual([]);
  });

  it('turning masking on reads the stored value once and refuses one that does not fit', async () => {
    const dto = await create({ level: 'STANDARD', value: BROKEN });
    const before = rowOf(dto.id);
    const get = vi.spyOn(store, 'get');

    const error = await refusal(update(dto.id, { deliveries: ['MASKED_VARIABLE'], maskHosts: HOSTS }));

    expect(error).toMatchObject(validation('deliveries'));
    expect(get).toHaveBeenCalledTimes(1);
    expect(rowOf(dto.id)).toEqual(before);
    expect(JSON.stringify([error, log.map((spy) => spy.mock.calls)])).not.toContain(SENTINEL);
  });

  it('turns masking on for a stored value that fits, reading it outside the transaction', async () => {
    const dto = await create({ level: 'STANDARD', deliveries: ['CI_SECRET'] });
    const order: string[] = [];
    const get = store.get.bind(store);
    vi.spyOn(store, 'get').mockImplementation(async (key) => {
      order.push('get');
      return get(key);
    });
    repository.lockById = async (id) => {
      order.push('lock');
      return rowOf(id);
    };

    await expect(update(dto.id, { deliveries: ['CI_SECRET', 'MASKED_VARIABLE'], maskHosts: HOSTS }))
      .resolves.toMatchObject({ maskHosts: HOSTS, version: 1 });

    expect(order).toEqual(['get', 'lock']);
  });

  it('reads no stored value when a new one comes with the same request', async () => {
    const dto = await create({ level: 'STANDARD', value: BROKEN });
    const get = vi.spyOn(store, 'get');

    await expect(update(dto.id, { deliveries: ['MASKED_VARIABLE'], maskHosts: HOSTS, value: 'next-value' }))
      .resolves.toMatchObject({ maskHosts: HOSTS, version: 2 });

    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    ['the store fails', () => store.setFailure('locked')],
    ['the value is absent', () => vi.spyOn(store, 'get').mockResolvedValue(null)],
  ])('answers 503 storeUnavailable and changes nothing when %s', async (_case, fail) => {
    const dto = await create({ level: 'STANDARD' });
    const before = rowOf(dto.id);
    fail();

    await expect(update(dto.id, { deliveries: ['MASKED_VARIABLE'], maskHosts: HOSTS }))
      .rejects.toMatchObject({ prefix: 'fleet.secrets.storeUnavailable' });

    expect(rowOf(dto.id)).toEqual(before);
  });

  it('answers 409 when the value was rotated after it was read', async () => {
    const dto = await create({ level: 'STANDARD' });
    const before = rowOf(dto.id);
    repository.lockById = async () => ({ ...before, version: 2 });

    await expect(update(dto.id, { deliveries: ['MASKED_VARIABLE'], maskHosts: HOSTS }))
      .rejects.toMatchObject({ prefix: 'fleet.secrets.conflict' });

    expect(rowOf(dto.id)).toEqual(before);
  });

  it('checks a new value against the locked row, which may have been masked meanwhile', async () => {
    const dto = await create({ level: 'STANDARD' });
    const before = rowOf(dto.id);
    repository.lockById = async () => ({ ...before, deliveries: ['MASKED_VARIABLE'], maskHosts: HOSTS });

    await expect(update(dto.id, { value: BROKEN })).rejects.toMatchObject(validation('value'));

    expect(store.keys()).toEqual([before.storeKey]);
  });

  it('refuses hosts when masking was turned off before the lock', async () => {
    const dto = await masked();
    const before = rowOf(dto.id);
    repository.lockById = async () => ({ ...before, deliveries: [], maskHosts: [] });

    await expect(update(dto.id, { maskHosts: ['eu.example.com'] }))
      .rejects.toMatchObject(validation('maskHosts'));

    expect(rowOf(dto.id)).toEqual(before);
  });

  it('turning masking off clears the hosts', async () => {
    const dto = await masked();
    const patch = vi.spyOn(repository, 'patch');

    await expect(update(dto.id, { deliveries: ['CI_SECRET'] })).resolves.toMatchObject({ maskHosts: [] });

    expect(patch).toHaveBeenCalledWith(dto.id, expect.objectContaining({ maskHosts: [] }));
  });

  it('records changed hosts', async () => {
    const dto = await masked();

    await update(dto.id, { maskHosts: ['eu.example.com'] });

    expect(rowOf(dto.id).maskHosts).toEqual(['eu.example.com']);
    expect(activity.record).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'secret.updated',
      payload: expect.objectContaining({ maskHosts: ['eu.example.com'] }),
    }));
    expect(JSON.stringify([activity.record.mock.calls, audit.record.mock.calls])).not.toContain(VALUE);
  });

  it('keeps the hosts and records a plain disable as one', async () => {
    const dto = await masked();

    await update(dto.id, { disabled: true });

    expect(rowOf(dto.id).maskHosts).toEqual(HOSTS);
    expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
      summary: 'disabled DEPLOY_VALUE (STANDARD, GLOBAL)',
    }));
  });

  it.each([
    ['with a new value', { value: 'next-value' }],
    ['without one', {}],
  ])('answers 409 when an already masked secret moved on, naming the delivery %s', async (_case, value) => {
    const dto = await masked();
    const before = rowOf(dto.id);
    repository.lockById = async () => ({ ...before, version: 2 });

    await expect(update(dto.id, { deliveries: ['MASKED_VARIABLE'], ...value }))
      .rejects.toMatchObject({ prefix: 'fleet.secrets.conflict' });

    expect(rowOf(dto.id)).toEqual(before);
    expect(store.keys()).toEqual([before.storeKey]);
  });

  it('answers 409, not 503, when the stored value is gone because the row moved on', async () => {
    const dto = await create({ level: 'STANDARD' });
    const before = rowOf(dto.id);
    vi.spyOn(store, 'get').mockResolvedValue(null);
    vi.spyOn(repository, 'findById')
      .mockResolvedValueOnce(before)
      .mockResolvedValueOnce({ ...before, version: 2 });

    await expect(update(dto.id, { deliveries: ['MASKED_VARIABLE'], maskHosts: HOSTS }))
      .rejects.toMatchObject({ prefix: 'fleet.secrets.conflict' });

    expect(rowOf(dto.id)).toEqual(before);
  });
});
