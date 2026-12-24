import { EMPTY_MOCK_SET_SHA256 } from '../mocks/mock-set';
import { flowMockPath, mockCommitted, MOCK_UNNAMED_SENTENCE, UI_MOCK_GAP_SENTENCE, uiMockGapOf, unnamedMockPaths } from './flow-mock-gap';

describe('uiMockGapOf', () => {
  it.each([
    ['none', false, null],
    ['none', true, null],
    ['changes', true, null],
    ['changes', false, 'changes'],
    [null, true, null],
    [null, false, 'undeclared'],
  ] as const)('UI impact %s with a committed mock %s is the gap %s', (uiImpact, committed, expected) => {
    expect(uiMockGapOf({ uiImpact, mockCommitted: committed })).toBe(expected);
  });

  it('words each gap as the notice table does', () => {
    expect(UI_MOCK_GAP_SENTENCE).toEqual({
      changes: 'This spec changes UI, and no approved mock is committed with it.',
      undeclared: 'This spec does not say whether it changes UI, and no approved mock is committed with it.',
    });
  });
});

describe('mockCommitted', () => {
  it.each([
    [null, false],
    [EMPTY_MOCK_SET_SHA256, false],
    ['a'.repeat(64), true],
  ])('reads a published set digest of %s as committed: %s', (publishedMockSetSha256, expected) => {
    expect(mockCommitted({ publishedMockSetSha256 })).toBe(expected);
  });
});

describe('flowMockPath', () => {
  it('is the path a publish writes a mock to', () => {
    expect(flowMockPath('add-auth', 'sign-in')).toBe('.nax/features/add-auth/mocks/sign-in.html');
  });
});

describe('unnamedMockPaths (#765)', () => {
  const inbox = '.nax/features/add-auth/mocks/inbox.html';
  const empty = '.nax/features/add-auth/mocks/inbox-empty.html';

  it.each([
    ['a spec that names no mock', '# SPEC\n\nBuild the inbox page.', [empty, inbox]],
    ['a spec that names one of two', `Follow \`${inbox}\` for the layout.`, [empty]],
    ['a spec that names both', `Follow ${inbox} and ${empty}.`, []],
    ['a spec that names the mock of another feature', 'Follow .nax/features/other/mocks/inbox.html.', [empty, inbox]],
  ])('%s', (_name, spec, expected) => {
    expect(unnamedMockPaths(spec, 'add-auth', ['inbox', 'inbox-empty'])).toEqual(expected);
  });

  it('is empty when no mock is committed', () => {
    expect(unnamedMockPaths('# SPEC', 'add-auth', [])).toEqual([]);
  });

  it('is empty when the published spec could not be read: nothing can be said about it', () => {
    expect(unnamedMockPaths(null, 'add-auth', ['inbox'])).toEqual([]);
  });

  it('words the notice', () => {
    expect(MOCK_UNNAMED_SENTENCE).toBe('An approved mock is committed, and the published spec does not name its path.');
  });
});
