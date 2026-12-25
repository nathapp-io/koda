import { SECRET_LEVELS, type SecretLevel } from '../../config/secret-stores.config';
import type { SecretStoreHealthSnapshot } from '../secrets/store/secret-store-registry';
import type { AttentionItem } from './dashboard.types';

export interface SecretStoreAttentionInput {
  health: readonly SecretStoreHealthSnapshot[];
  bindings: ReadonlyArray<{ level: SecretLevel; storeId: string | null }>;
}

/** One item per bound store that is not both reachable and unlocked. Global dashboard only. */
export function secretStoreItems(
  health: SecretStoreAttentionInput['health'],
  bindings: SecretStoreAttentionInput['bindings'],
): AttentionItem[] {
  return health.flatMap(({ storeId, reachable, locked, since }): AttentionItem[] => {
    const levels = SECRET_LEVELS.filter((level) => bindings.some((b) => b.level === level && b.storeId === storeId));
    if ((reachable && !locked) || levels.length === 0) return [];
    return [{
      key: `secret_store:${storeId}`, kind: 'secret_store_unavailable', severity: 'error', subjectType: 'secret_store',
      subjectId: storeId, subjectName: storeId, projectSlug: null, since: since?.toISOString() ?? null,
      storeId, state: locked ? 'locked' : 'unreachable', levels,
    }];
  });
}
