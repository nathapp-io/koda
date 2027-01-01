import {
  ENVIRONMENT_NAME_MAX,
  ENVIRONMENT_URL_MAX,
  FLEET_ENVIRONMENTS_MAX,
  isValidVersionField,
  VERSION_FIELD_DEFAULT,
  VERSION_FIELD_MAX,
  VERSION_FIELD_PATTERN,
} from './fleet-environment.domain';

/**
 * Operator release watch (US-004): the rules of an environment's `versionField` — one to five names
 * of letters, digits, hyphens and underscores, with dots between them, at most 100 characters. The
 * default field is `version`.
 */
describe('fleet environment domain', () => {
  it('US-004: accepts one to five dotted names of letters, digits, hyphens and underscores', () => {
    for (const value of [
      'version',
      'build.version',
      'app.release-1_build',
      'a.b.c.d.e',
      'app.release-1_build.dot.name',
      'A_Z-0',
    ]) {
      expect(isValidVersionField(value), value).toBe(true);
    }
  });

  it('US-004: refuses an empty name, an empty segment and more than five names', () => {
    for (const value of ['', '.', 'a..b', '.a', 'a.', 'a.b.c.d.e.f', 'a.b.c.d.e.f.g']) {
      expect(isValidVersionField(value), value).toBe(false);
    }
  });

  it('US-004: refuses a name with a character outside the four classes, a space or a newline', () => {
    for (const value of ['a b', 'a/b', 'a.b$', 'ver sion', 'version\n', 'version.beta!']) {
      expect(isValidVersionField(value), value).toBe(false);
    }
  });

  it('US-004: refuses a field longer than 100 characters', () => {
    const long = `${'a'.repeat(VERSION_FIELD_MAX - 1)}b`;
    expect(long).toHaveLength(VERSION_FIELD_MAX);
    expect(isValidVersionField(long)).toBe(true);
    expect(isValidVersionField(`${long}c`)).toBe(false);
  });

  /**
   * The exported pattern is what the OpenAPI schema documents, so it states the same rule the
   * validator applies: a schema that admitted `a..b` would let a client send a body the API refuses.
   */
  it('US-004: the documented pattern agrees with the rule', () => {
    const pattern = new RegExp(VERSION_FIELD_PATTERN);
    for (const value of ['version', 'build.version', 'app.release-1_build', 'a.b.c.d.e']) {
      expect(pattern.test(value), value).toBe(true);
    }
    for (const value of ['', 'a..b', '.a', 'a.', 'a.b.c.d.e.f', 'a b']) {
      expect(pattern.test(value), value).toBe(false);
    }
  });

  it('US-004: the bounds and the default are the ones the route refuses against', () => {
    expect(VERSION_FIELD_DEFAULT).toBe('version');
    expect(ENVIRONMENT_NAME_MAX).toBe(80);
    expect(ENVIRONMENT_URL_MAX).toBe(500);
    expect(FLEET_ENVIRONMENTS_MAX).toBe(100);
  });
});
