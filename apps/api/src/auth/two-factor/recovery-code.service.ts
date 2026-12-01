import { Injectable } from '@nestjs/common';
import { PrismaTwoFactorRepository } from './prisma-two-factor.repository';

/**
 * account-2fa US-002 — how many recovery codes a user has left.
 *
 * Only `remaining` is this story's: enrollment stores the codes and sign-in consumes one in US-003 and
 * US-004, which add `replace` and `consume` here. It depends on no config, because counting hashes needs
 * no key — a user with 2FA off simply has no codes.
 */
@Injectable()
export class RecoveryCodeService {
  constructor(private readonly repo: PrismaTwoFactorRepository) {}

  /** The number of recovery codes of `userId` that are still unused. */
  async remaining(userId: string): Promise<number> {
    return await this.repo.countUnusedRecoveryCodes(userId);
  }
}
