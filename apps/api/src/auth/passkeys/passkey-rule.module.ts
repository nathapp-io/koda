import { Module } from '@nestjs/common';
import { ApprovalEngineModule } from '../../approvals/approval-engine.module';
import { IdentityProofModule } from '../identity-proof/identity-proof.module';
import { TwoFactorModule } from '../two-factor/two-factor.module';
import { InstancePasskeysController } from './instance-passkeys.controller';

/** The admin route for the passkey PIN rule. Apart from `PasskeysModule`, which `IdentityProofModule` imports. */
@Module({
  imports: [IdentityProofModule, TwoFactorModule, ApprovalEngineModule],
  controllers: [InstancePasskeysController],
})
export class PasskeyRuleModule {}
