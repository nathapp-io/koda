import type { AuditRecorder } from '../../audit/audit-recorder.service';
import type { PrismaAuthRepository } from '../prisma-auth.repository';
import type { AuthSessionService } from '../sessions/auth-session.service';
import type { PasskeyStore } from './passkey.store';
import { PasskeyRegistrationService } from './passkey-registration.service';

it('checks the removal session after acquiring the user lock and before touching the passkey', async () => {
  let active = true;
  const lockUser = vi.fn(async () => {
    active = false; // the previous lock holder revoked the session
    return { disabled: false };
  });
  const isActive = vi.fn(async () => active);
  const findOwned = vi.fn(async () => ({ name: 'Laptop' }));
  const deleteOwned = vi.fn(async () => 1);
  const service = new PasskeyRegistrationService(
    { audited: (write: () => Promise<unknown>) => write() } as unknown as AuditRecorder,
    { lockUser } as unknown as PrismaAuthRepository,
    { isActive } as unknown as AuthSessionService,
    { findOwned, deleteOwned } as unknown as PasskeyStore,
  );
  await expect(service.remove('user', 'session', 'key')).rejects.toThrow();
  expect(lockUser).toHaveBeenCalledWith('user');
  expect(isActive).toHaveBeenCalledWith('session', expect.any(Date));
  expect(findOwned).not.toHaveBeenCalled();
  expect(deleteOwned).not.toHaveBeenCalled();
});
