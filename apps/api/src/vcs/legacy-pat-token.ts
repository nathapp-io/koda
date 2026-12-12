import { ValidationAppException } from '@nathapp/nestjs-common';
import { decryptToken } from '../common/utils/encryption.util';

/** Legacy consumers cannot use a repo-bound connection's absent PAT. */
export function legacyPatToken(connection: { encryptedToken: string | null }, encryptionKey: string): string {
  if (connection.encryptedToken === null) throw new ValidationAppException({}, 'vcs');
  return decryptToken(connection.encryptedToken, encryptionKey);
}
