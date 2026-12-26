import { threadTakesVariables, type ThreadVariableFacts } from './thread-variables';

const facts = (over: Partial<ThreadVariableFacts> = {}): ThreadVariableFacts =>
  ({ action: 'SESSION', kind: 'REPO', mode: 'ask', backendKind: 'native', ...over });

describe('threadTakesVariables', () => {
  it.each([
    [{}, true], [{ mode: 'full' }, true], [{ kind: 'PROJECT' }, true], [{ kind: 'PROJECT', mode: 'full' }, true],
    [{ mode: 'read' }, false], [{ kind: 'WORKSPACE' }, false], [{ backendKind: 'acp' }, false],
    [{ action: 'PUBLISH' }, false], [{ action: 'DISCARD' }, false],
  ] as const)('threadTakesVariables(%o) is %s', (over, expected) => {
    expect(threadTakesVariables(facts(over))).toBe(expected);
  });
});
