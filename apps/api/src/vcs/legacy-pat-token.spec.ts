import { ValidationAppException } from '@nathapp/nestjs-common';
import { encryptToken } from '../common/utils/encryption.util';

describe('legacyPatToken', () => {
  it('rejects a null PAT with the VCS validation exception', async () => {
    const { legacyPatToken } = await import('./legacy-pat-token');
    try {
      legacyPatToken({ encryptedToken: null }, 'key');
      expect.unreachable('null token must reject');
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationAppException);
      expect(error).toMatchObject({ prefix: 'vcs' });
    }
  });
  it('decrypts an existing PAT', async () => {
    const { legacyPatToken } = await import('./legacy-pat-token');
    const key = 'ab'.repeat(32);
    const encryptedToken = encryptToken('pat', key);
    expect(legacyPatToken({ encryptedToken }, key)).toBe('pat');
  });
});
