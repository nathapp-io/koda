import { Injectable } from '@nestjs/common';
import { AuthException } from '@nathapp/nestjs-common';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { PrismaAuthRepository } from '../prisma-auth.repository';
import { AuthSessionService } from '../sessions/auth-session.service';
import type { PasskeyRegistration } from './passkey-ceremony';
import { MAX_PASSKEYS_PER_USER, PasskeyStore, type PasskeyRow } from './passkey.store';

/** Stores a verified passkey in one transaction, with the user row lock `AuthService.changePassword` takes. */
@Injectable()
export class PasskeyRegistrationService {
  constructor(
    private readonly audit: AuditRecorder,
    private readonly authRepo: PrismaAuthRepository,
    private readonly sessions: AuthSessionService,
    private readonly store: PasskeyStore,
  ) {}

  async register(userId: string, sessionId: string, name: string, registration: PasskeyRegistration): Promise<PasskeyRow> {
    return this.audit.audited(
      async () => {
        // User row first, like changePassword: the account and session are re-read under the lock.
        const locked = await this.authRepo.lockUser(userId);
        if (!locked || locked.disabled) throw new AuthException({}, 'auth');
        if (!(await this.sessions.isActive(sessionId, new Date()))) throw new AuthException({}, 'auth');
        if ((await this.store.countByUser(userId)) >= MAX_PASSKEYS_PER_USER) {
          throw new ConflictAppException({}, 'auth.passkeyLimit');
        }
        return this.store.insert({
          userId,
          credentialId: registration.credentialId,
          publicKey: registration.publicKey,
          counter: registration.counter,
          transports: registration.transports,
          aaguid: registration.aaguid,
          name,
        });
      },
      () => ({ key: 'auth.passkey.manage', resourceType: 'user', resourceId: userId, projectId: null, summary: `passkey added: ${name}` }),
    );
  }
}
