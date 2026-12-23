import { type CanActivate, Inject, Injectable } from '@nestjs/common';
import { AppException } from '@nathapp/nestjs-common';
import { EMAIL_CFG, type IEmailConfig } from '../../config/email.config';
import { passkeyRelyingParty } from './passkey-relying-party';

/** 503 `auth.passkeysUnavailable` when the server has no relying party. Runs before any step-up guard. */
@Injectable()
export class PasskeysAvailableGuard implements CanActivate {
  constructor(@Inject(EMAIL_CFG) private readonly email: Pick<IEmailConfig, 'webPublicUrl'>) {}

  canActivate(): boolean {
    if (passkeyRelyingParty(this.email.webPublicUrl) === null) {
      throw new AppException(503, {}, 'auth.passkeysUnavailable', 503);
    }
    return true;
  }
}
