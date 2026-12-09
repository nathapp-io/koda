import type { ITransactionManager } from '@nathapp/nestjs-data';
import type { AuditRecorder } from '../../audit/audit-recorder.service';
import type { IProviderCredentialsConfig } from '../../config/provider-credentials.config';
import type { FleetActivityService } from '../activity/fleet-activity.service';
import type { IProviderCredentialRepository } from './provider-credential.domain';
import { ProviderCredentialsService } from './provider-credentials.service';
import { LocalSecretStore } from './secret-store';

const MASTER_KEY = '0123456789abcdef'.repeat(4);

/**
 * thread-mcp US-002: the sealing facade the OAuth tables are written through.
 *
 * These four cases run the **real** `LocalSecretStore` over a real master key — a mocked store would make
 * AC-13 (seal's fingerprint equals `fingerprint(plaintext)`) assert a stub against itself. The rest of the
 * service's collaborators are unused here.
 */
function setup({ vaultOff = false }: { vaultOff?: boolean } = {}) {
  const config: IProviderCredentialsConfig = { encryptionKey: vaultOff ? undefined : MASTER_KEY };
  const secretStore = new LocalSecretStore(config);
  const repository = {} as IProviderCredentialRepository;
  const activity = { record: vi.fn() } as unknown as FleetActivityService;
  const audit = { record: vi.fn() } as unknown as AuditRecorder;
  const txManager: ITransactionManager = {
    run: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    getClient: () => undefined,
    isInTransaction: () => false,
  };
  return new ProviderCredentialsService(repository, secretStore, config, activity, txManager, audit);
}

describe('ProviderCredentialsService seal/open facade', () => {
  it('AC-12: openSecret(sealSecret(plaintext).encryptedKey) returns the plaintext', () => {
    const service = setup();

    expect(service.openSecret(service.sealSecret('tok').encryptedKey)).toBe('tok');
  });

  it("AC-13: sealSecret('tok').fingerprint equals fingerprint('tok')", () => {
    const service = setup();

    expect(service.sealSecret('tok').fingerprint).toBe(service.fingerprint('tok'));
  });

  it('AC-14: sealSecret with the vault off throws the 503 fleet.providerCredentials.vaultOff exception', () => {
    const service = setup({ vaultOff: true });

    expect(() => service.sealSecret('tok')).toThrow('fleet.providerCredentials.vaultOff');
    expect(() => service.sealSecret('tok')).toThrow(expect.objectContaining({ httpStatus: 503 }));
  });

  it("AC-15: openSecret('not-a-ciphertext') returns null", () => {
    const service = setup();

    expect(service.openSecret('not-a-ciphertext')).toBeNull();
  });
});
