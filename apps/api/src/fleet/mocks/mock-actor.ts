import { isAgentPrincipal, type KodaPrincipal } from '../../auth/principal/koda-principal.types';
import type { Actor } from './mocks.service';

/** The author a mock write records for the principal of a request. */
export const toMockActor = (principal: KodaPrincipal): Actor => ({
  type: isAgentPrincipal(principal) ? 'AGENT' : 'USER',
  id: principal.id,
});
