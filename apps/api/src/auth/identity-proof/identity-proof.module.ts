import { Module } from '@nestjs/common';
import { PasskeysModule } from '../passkeys/passkeys.module';
import { TwoFactorModule } from '../two-factor/two-factor.module';
import { IdentityProofService } from './identity-proof.service';

/** All a feature module imports to use `@RequiresIdentityProof()` on its routes. */
@Module({
  imports: [PasskeysModule, TwoFactorModule],
  providers: [IdentityProofService],
  exports: [IdentityProofService],
})
export class IdentityProofModule {}
