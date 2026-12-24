import { EMPTY_MOCK_SET_SHA256 } from '../mocks/mock-set';
import { flowMockPath, mockCommitted, UI_MOCK_GAP_SENTENCE, uiMockGapOf } from './flow-mock-gap';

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
