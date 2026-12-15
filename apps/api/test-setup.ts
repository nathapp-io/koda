// Test setup file - runs before each test file
// Load .env.test so tests that bootstrap AppModule have required env vars
import { config } from 'dotenv';
import { resolve } from 'path';
import { Logger } from '@nestjs/common';
import { disableEnvProxy } from './test/helpers/no-env-proxy';
config({ path: resolve(__dirname, '.env.test'), quiet: true });

// The suites talk to an in-process server on loopback; a sandbox/CI HTTP proxy in the environment
// would answer those requests itself (a 407 "Proxy Authentication Required" in an unrelated test).
// Hermetic by construction: no proxy variables, loopback exempt.
disableEnvProxy();

// Mock NestJS Logger to no-ops to reduce test noise
// Unit specs share a module cache per worker (vitest.config.ts `unit-shared`), so a file that turned on fake
// timers and never turned them off would leave the next file's timers frozen. Every file starts on real timers.
beforeAll(() => {
  vi.useRealTimers();
});

vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => {});
vi.spyOn(Logger.prototype, 'verbose').mockImplementation(() => {});

// Asymmetric matchers (e.g. expect.objectContaining) expose an
// `asymmetricMatch` method; we narrow to this shape rather than using `any`.
interface AsymmetricMatcher {
  asymmetricMatch(other: unknown): boolean;
}

function isAsymmetricMatcher(value: unknown): value is AsymmetricMatcher {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { asymmetricMatch?: unknown }).asymmetricMatch === 'function'
  );
}

// `expect` is global only inside the test runner; guard so this setup file
// stays import-safe elsewhere.
if (typeof expect !== 'undefined' && typeof expect.extend === 'function') {
  expect.extend({
    toBeLessThanOrEqual(received: unknown, expected: unknown) {
      // Handle Date objects
      const receivedValue =
        received instanceof Date ? received.getTime() : (received as number);
      const expectedValue =
        expected instanceof Date ? expected.getTime() : (expected as number);

      const pass = receivedValue <= expectedValue;

      return {
        pass,
        message: () =>
          pass
            ? `expected ${receivedValue} not to be less than or equal to ${expectedValue}`
            : `expected ${receivedValue} to be less than or equal to ${expectedValue}`,
      };
    },
  });

  // Patch Array.prototype.includes to support asymmetric matchers for toContain.
  // Setup re-runs per file in non-isolated (shared module cache) DB runs, so patch once
  // instead of wrapping the previous patch again for every file.
  const PATCHED = Symbol.for('koda.asymmetricIncludes');
  type PatchedIncludes = typeof Array.prototype.includes & { [PATCHED]?: true };
  if (!(Array.prototype.includes as PatchedIncludes)[PATCHED]) {
    const originalIncludes = Array.prototype.includes;

    Array.prototype.includes = function (
      searchElement: unknown,
      fromIndex?: number
    ): boolean {
      // Check if searchElement is an asymmetric matcher (has asymmetricMatch method)
      if (isAsymmetricMatcher(searchElement)) {
        // Find if any element matches the asymmetric matcher
        for (let i = fromIndex || 0; i < this.length; i++) {
          if (searchElement.asymmetricMatch(this[i])) {
            return true;
          }
        }
        return false;
      }
      // Fall back to original includes for non-matcher values
      return originalIncludes.call(this, searchElement, fromIndex);
    };
    (Array.prototype.includes as PatchedIncludes)[PATCHED] = true;
  }
}
