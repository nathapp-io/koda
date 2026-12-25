import type { SecretLevel } from '../../config/secret-stores.config';
import type { SecretStoreHealthSnapshot } from '../secrets/store/secret-store-registry';
import { secretStoreItems } from './attention-secret-stores';

const SINCE = new Date('2026-10-05T11:50:00.000Z');
const snapshot = (storeId: string, over: Partial<SecretStoreHealthSnapshot> = {}): SecretStoreHealthSnapshot => ({
  storeId, reachable: true, locked: false, checkedAt: new Date('2026-10-05T12:00:00.000Z'), since: null, ...over,
});
const locked = (storeId: string) => snapshot(storeId, { locked: true, since: SINCE });
const unreachable = (storeId: string) => snapshot(storeId, { reachable: false, since: SINCE });
const bind = (low: string | null, standard: string | null = null, high: string | null = null) => [
  { level: 'LOW' as SecretLevel, storeId: low },
  { level: 'STANDARD' as SecretLevel, storeId: standard },
  { level: 'HIGH' as SecretLevel, storeId: high },
];

describe('secretStoreItems', () => {
  it('says nothing about a healthy store', () => {
    expect(secretStoreItems([snapshot('bao')], bind('bao'))).toEqual([]);
  });

  it('reports a locked store with every structured field', () => {
    expect(secretStoreItems([locked('bao')], bind('bao'))).toEqual([{
      key: 'secret_store:bao', kind: 'secret_store_unavailable', severity: 'error', subjectType: 'secret_store', subjectId: 'bao',
      subjectName: 'bao', projectSlug: null, since: SINCE.toISOString(), storeId: 'bao', state: 'locked', levels: ['LOW'],
    }]);
  });

  it('reports an unreachable store, and locked wins when both apply', () => {
    expect(secretStoreItems([unreachable('bao')], bind('bao'))).toMatchObject([{ state: 'unreachable' }]);
    expect(secretStoreItems([snapshot('bao', { reachable: false, locked: true, since: SINCE })], bind('bao'))).toMatchObject([{ state: 'locked' }]);
  });

  it('reports each unavailable store on its own', () => {
    expect(secretStoreItems([locked('a'), unreachable('b')], bind('a', 'b')).map((i) => [i.key, i.state, i.levels])).toEqual([
      ['secret_store:a', 'locked', ['LOW']], ['secret_store:b', 'unreachable', ['STANDARD']],
    ]);
  });

  it('lists every level bound to the store, lowest first', () => {
    expect(secretStoreItems([locked('bao')], [...bind('bao', 'bao', 'other')].reverse())).toMatchObject([{ levels: ['LOW', 'STANDARD'] }]);
  });

  it('ignores a store no level is bound to', () => {
    expect(secretStoreItems([locked('spare')], bind('bao'))).toEqual([]);
  });
});
