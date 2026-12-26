import { NotFoundAppException } from '@nathapp/nestjs-common';
import type { FlowRepo } from '../repos/fleet-repos.service';
import type { Secret } from '../secrets/secret.domain';

/** `projectId: null` is a GLOBAL route, which sees GLOBAL secrets; a project route sees its own. */
export function assertSecretOnRoute(secret: Secret | null, projectId: string | null): Secret {
  const visible = secret !== null
    && (projectId === null ? secret.scope === 'GLOBAL' : secret.scope !== 'GLOBAL' && secret.projectId === projectId);
  if (!visible) throw new NotFoundAppException({}, 'fleet.secrets.notFound');
  return secret;
}

/** One answer for a repo that is unknown, another project's or outside the scope, so none can be told apart. */
export function repoNotFound(): NotFoundAppException {
  return new NotFoundAppException({}, 'fleet.repos');
}
