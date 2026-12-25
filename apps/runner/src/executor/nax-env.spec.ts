// apps/runner/src/executor/nax-env.spec.ts
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { composeNaxEnv } from './nax-env';

const INHERITED = 'KJV_ENV_SPEC_INHERITED';
const CREDENTIAL = 'GH_TOKEN';
const saved = { inherited: process.env[INHERITED], credential: process.env[CREDENTIAL] };
const restore = (name: string, value: string | undefined): void => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};
beforeAll(() => { process.env[INHERITED] = 'from-daemon'; process.env[CREDENTIAL] = 'daemon-token'; });
afterAll(() => { restore(INHERITED, saved.inherited); restore(CREDENTIAL, saved.credential); });

describe('composeNaxEnv', () => {
  test('a job variable replaces an inherited value, and an inherited credential variable is stripped', () => {
    const env = composeNaxEnv({ [INHERITED]: 'from-job' }, {});
    expect(env[INHERITED]).toBe('from-job');
    expect(env[CREDENTIAL]).toBeUndefined();
  });

  test('a variable named like one koda sets never replaces koda\'s value', () => {
    const own = { PATH: '/koda/bin', NAX_GLOBAL_CONFIG_DIR: '/koda/nax', KODA_PROVIDER_CRED_SOCKET: '/koda/s.sock' };
    const env = composeNaxEnv({ PATH: '/job', NAX_GLOBAL_CONFIG_DIR: '/job', KODA_PROVIDER_CRED_SOCKET: '/job' }, own);
    expect(env).toMatchObject(own);
  });
});
