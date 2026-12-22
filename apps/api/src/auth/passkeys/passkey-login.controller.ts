import { Controller, HttpCode, HttpStatus, Inject, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '@nathapp/nestjs-auth';
import { AppException, JsonResponse } from '@nathapp/nestjs-common';
import { Throttle } from '@nathapp/nestjs-throttler';
import { EMAIL_CFG, type IEmailConfig } from '../../config/email.config';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { PASSKEY_CEREMONY, type PasskeyCeremony } from './passkey-ceremony';
import { passkeyRelyingParty } from './passkey-relying-party';
import { PasskeyStore } from './passkey.store';

@ApiTags('auth')
@Controller('auth/login/passkey')
export class PasskeyLoginController {
  constructor(
    @Inject(EMAIL_CFG) private readonly email: Pick<IEmailConfig, 'webPublicUrl'>,
    @Inject(PASSKEY_CEREMONY) private readonly ceremony: PasskeyCeremony,
    private readonly store: PasskeyStore,
  ) {}

  @Post('options')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Start a passkey sign-in (no account named)' })
  @ApiResponse({ status: 200, description: 'The challenge id and the WebAuthn request options' })
  @ApiResponse({ status: 503, description: 'Passkeys are not available on this server' })
  @Public()
  @UseGuards(RequiresGuard)
  @Requires('session.login')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async options() {
    const rp = passkeyRelyingParty(this.email.webPublicUrl);
    if (rp === null) throw new AppException(503, {}, 'auth.passkeysUnavailable', 503);
    const { options, challenge } = await this.ceremony.signInOptions(rp);
    const issued = await this.store.issueChallenge({ kind: 'signIn' }, challenge, new Date());
    return JsonResponse.Ok({ challengeId: issued.id, options });
  }
}
