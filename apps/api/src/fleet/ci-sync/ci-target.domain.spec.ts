import {
  environmentLookupFor,
  isTemporary,
  nameLookupFor,
  gitlabValueProblem,
  forgeValueProblem,
  targetNameProblem,
  type CiSyncFailure,
  type CiTargetKind,
} from './ci-target.domain';

describe('isTemporary', () => {
  it.each([
    ['store_unavailable', true],
    ['provider_unreachable', true],
    ['provider_error', true],
    ['permission_missing', false],
    ['token_missing', false],
    ['token_invalid', false],
    ['destination_missing', false],
    ['already_exists', false],
    ['value_not_maskable', false],
    ['value_too_long', false],
    ['value_refused', false],
    ['hiding_unsupported', false],
  ] satisfies Array<[CiSyncFailure, boolean]>)('%s -> %s', (failure, expected) => {
    expect(isTemporary(failure)).toBe(expected);
  });
});

describe('targetNameProblem', () => {
  it.each([
    ['GITHUB_REPO', 'GITHUB_TOKEN', 'reserved'],
    ['GITHUB_REPO', 'github_value', 'reserved'],
    ['GITHUB_ENVIRONMENT', 'GitHub_Value', 'reserved'],
    ['GITHUB_REPO', 'GITHUB', null],
    ['GITHUB_REPO', 'MY_GITHUB_VALUE', null],
    ['GITHUB_ENVIRONMENT', 'DEPLOY_VALUE', null],
    ['GITLAB_PROJECT', 'GITHUB_TOKEN', null],
  ] satisfies Array<[CiTargetKind, string, 'reserved' | null]>)('%s %s -> %s', (kind, name, expected) => {
    expect(targetNameProblem(kind, name)).toBe(expected);
  });
});

describe('nameLookupFor', () => {
  it.each([
    ['GITHUB_REPO', 'Foo', 'FOO'],
    ['GITHUB_ENVIRONMENT', 'Foo', 'FOO'],
    ['GITLAB_PROJECT', 'Foo', 'Foo'],
  ] satisfies Array<[CiTargetKind, string, string]>)('%s %s -> %s', (kind, name, expected) => {
    expect(nameLookupFor(kind, name)).toBe(expected);
  });
});

describe('environmentLookupFor', () => {
  it.each([
    ['GITHUB_ENVIRONMENT', 'Prod', 'prod'],
    ['GITHUB_REPO', '', ''],
    ['GITHUB_REPO', 'Prod', ''],
    ['GITLAB_PROJECT', '*', '*'],
    ['GITLAB_PROJECT', 'Prod', 'Prod'],
  ] satisfies Array<[CiTargetKind, string, string]>)('%s "%s" -> "%s"', (kind, environment, expected) => {
    expect(environmentLookupFor(kind, environment)).toBe(expected);
  });
});

describe('gitlabValueProblem', () => {
  it.each([
    ['eight characters', 'a'.repeat(8), null],
    ['the longest value', 'a'.repeat(10_000), null],
    ['punctuation', 'p@ss:w.rd~+/=', null],
    ['seven characters', 'a'.repeat(7), 'value_not_maskable'],
    ['empty', '', 'value_not_maskable'],
    ['a space', 'abcd efgh', 'value_not_maskable'],
    ['a tab', 'abcd\tefgh', 'value_not_maskable'],
    ['a line break', 'abcdefgh\nijklmnop', 'value_not_maskable'],
    ['a trailing line break', 'abcdefgh\n', 'value_not_maskable'],
    ['a carriage return', 'abcdefgh\r', 'value_not_maskable'],
    ['too long', 'a'.repeat(10_001), 'value_too_long'],
  ] as const)('%s', (_label, value, expected) => {
    expect(gitlabValueProblem(value)).toBe(expected);
  });
});

describe('forgeValueProblem', () => {
  const LIMIT = 48 * 1024;

  it.each([
    ['48 KB', 'a'.repeat(LIMIT), null],
    ['one byte over', 'a'.repeat(LIMIT + 1), 'value_too_long'],
    ['over in bytes, not in characters', '\u00e9'.repeat(LIMIT / 2 + 1), 'value_too_long'],
    ['short, with line breaks', 'a\nb', null],
  ] as const)('on GitHub: %s', (_label, value, expected) => {
    expect(forgeValueProblem('GITHUB_REPO', value)).toBe(expected);
    expect(forgeValueProblem('GITHUB_ENVIRONMENT', value)).toBe(expected);
  });

  it('keeps the GitLab rules for a GitLab variable', () => {
    expect(forgeValueProblem('GITLAB_PROJECT', 'short')).toBe('value_not_maskable');
    expect(forgeValueProblem('GITLAB_PROJECT', 'a'.repeat(10_001))).toBe('value_too_long');
  });
});
