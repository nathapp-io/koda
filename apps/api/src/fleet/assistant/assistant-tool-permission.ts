import type { AgentPrincipal, UserPrincipal } from '../../auth/principal/koda-principal.types';
import { findCatalogEntry } from '../../permissions/catalog';
import type { PermissionService } from '../../permissions/permission.service';

export const isGlobalKey = (key: string): boolean => findCatalogEntry(key)?.scope === 'global';

/**
 * Whether `actor` holds a tool's `key` for a call in `projectId`, for a call that runs at once and for an approved
 * action alike. A global key belongs to no project, so it is asked with none, as `RequiresGuard` asks it for a route
 * with no project.
 */
export async function holdsToolKey(
  permissions: Pick<PermissionService, 'can'>,
  actor: UserPrincipal | AgentPrincipal,
  key: string,
  projectId: string,
): Promise<boolean> {
  return (await permissions.can(actor, key, isGlobalKey(key) ? {} : { projectId })).allowed;
}
