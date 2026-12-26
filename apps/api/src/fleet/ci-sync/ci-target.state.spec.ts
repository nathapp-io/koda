import { ciTargetState, type CiTarget } from './ci-target.domain';

const row = (patch: Partial<CiTarget> = {}): CiTarget => ({
  removing: false, lastError: null, managed: true, revision: 2, syncedRevision: 2, syncedVersion: 3, ...patch,
} as CiTarget);
const enabled = { version: 3, disabledAt: null };
const disabled = { version: 3, disabledAt: new Date() };

describe('ciTargetState', () => {
  it.each([
    ['removing before anything else', row({ removing: true, lastError: 'provider_error' }), disabled, 'removing'],
    ['failed before off', row({ lastError: 'permission_missing', managed: false }), disabled, 'failed'],
    ['off once a disabled secret has no copy', row({ managed: false, syncedRevision: null }), disabled, 'off'],
    ['pending while a disabled secret still has its copy', row({ revision: 3 }), disabled, 'pending'],
    ['synced at the current revision and version', row(), enabled, 'synced'],
    ['pending behind the revision', row({ revision: 3 }), enabled, 'pending'],
    ['pending behind the version', row(), { version: 4, disabledAt: null }, 'pending'],
  ])('is %s', (_label, target, secret, state) => {
    expect(ciTargetState(target, secret)).toBe(state);
  });
});
