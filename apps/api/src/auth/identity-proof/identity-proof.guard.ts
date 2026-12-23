import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IdentityProofService } from './identity-proof.service';

export const IDENTITY_PROOF_WHEN = 'koda:identity-proof-when';

/**
 * Whether this request needs a proof. It sees the raw JSON body: guards run before validation, so test for
 * the exact value that is sensitive and let the DTO refuse every other type.
 */
export type IdentityProofWhen = (body: Readonly<Record<string, unknown>>) => boolean;

/** The guard behind `@RequiresIdentityProof()`. Without that decorator's condition it always asks. */
@Injectable()
export class IdentityProofGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly proof: IdentityProofService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const raw = ctx.switchToHttp().getRequest<{ body?: unknown }>().body;
    const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    const when = this.reflector.get<IdentityProofWhen | undefined>(IDENTITY_PROOF_WHEN, ctx.getHandler());
    if (when !== undefined && !when(body)) return true;
    return await this.proof.prove(ctx, body);
  }
}
