import { applyDecorators, SetMetadata, UseGuards } from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import { Throttle } from '@nathapp/nestjs-throttler';
import { AUTH_LOGIN_LIMIT, AUTH_LOGIN_TTL_MS } from '../auth-throttle';
import { IDENTITY_PROOF_WHEN, IdentityProofGuard, type IdentityProofWhen } from './identity-proof.guard';

/**
 * Asks the signed-in person for one fresh proof of identity before a sensitive change, so an unlocked
 * browser is not enough: a passkey with its PIN, a two-factor or recovery code, or the password.
 *
 * To use it on a route:
 * 1. import `IdentityProofModule` in the feature's module. `AuthModule`, `PasskeysModule` and `TwoFactorModule`
 *    cannot: it imports them. Give a route of theirs its own small module, as `PasskeyRuleModule` does;
 * 2. put `@RequiresIdentityProof()` on the route, with a `when` if only some changes need it. The permission
 *    guard must run first, or a person without the permission spends a recovery code for nothing: keep
 *    `@UseGuards(RequiresGuard)` on the class, or on the method BELOW this decorator (they apply bottom-up);
 * 3. add the proof fields to the body with `IdentityProofDto`;
 * 4. on the web, open `IdentityProofDialog` and send what it confirms along with the change.
 *
 * Requests are limited like sign-in, because a proof can be guessed. An agent key has no identity to prove
 * and always gets a 401 where a proof is needed.
 */
export function RequiresIdentityProof(when: IdentityProofWhen = () => true) {
  return applyDecorators(
    SetMetadata(IDENTITY_PROOF_WHEN, when),
    UseGuards(IdentityProofGuard),
    Throttle({ default: { limit: AUTH_LOGIN_LIMIT, ttl: AUTH_LOGIN_TTL_MS } }),
    ApiResponse({ status: 401, description: 'The change needs a signed-in user' }),
    ApiResponse({ status: 403, description: 'No permission, or no valid proof of identity' }),
    ApiResponse({ status: 429, description: 'Too many attempts' }),
    ApiResponse({ status: 503, description: 'That kind of proof is not available on this server' }),
  );
}
