import type { PlacementThread } from '../jobs/placement-rules';
import { everyRunnerDelivers, jobVariableScopesOf, takesJobVariables, variableCapabilityOf, variableScopeOf } from './job-variable-commands';
import { providerScopeLookupKey } from '../provider-credentials/provider-credential.domain';

const thread = (over: Partial<PlacementThread> = {}): PlacementThread =>
  ({ action: 'SESSION', kind: 'REPO', mode: 'ask', enabled: true, backend: { kind: 'native', model: 'm1' }, ...over });
const row = { command: 'THREAD', projectId: 'p1', repoId: 'a' };

describe('variableScopeOf', () => {
  it('takes a thread\'s scope from its kind', () => {
    expect(variableScopeOf({ ...row, thread: thread() })).toEqual({ projectId: 'p1', repoId: 'a' });
    expect(variableScopeOf({ ...row, thread: thread({ kind: 'PROJECT' }) })).toEqual({ projectId: 'p1', repoId: null });
    expect(variableScopeOf({ ...row, thread: thread({ mode: 'read' }) })).toBeNull();
    expect(variableScopeOf(row)).toBeNull();
  });

  it('reads an absent kind as REPO and an absent mode as read', () => {
    expect(variableScopeOf({ ...row, thread: thread({ kind: undefined, mode: 'full' }) })).toEqual({ projectId: 'p1', repoId: 'a' });
    expect(variableScopeOf({ ...row, thread: thread({ mode: undefined }) })).toBeNull();
    expect(variableScopeOf({ ...row, thread: thread({ action: undefined }) })).toBeNull();
  });

  it('names the capability by command', () => {
    expect(variableCapabilityOf('THREAD')).toBe('threadVariables');
    expect(['RUN', 'FIX', 'AGENT'].map(variableCapabilityOf)).toEqual(['jobVariables', 'jobVariables', 'jobVariables']);
  });
});

describe('PHASE jobs (missions)', () => {
  it('take job variables and masked variables like a RUN job', () => {
    expect(takesJobVariables('PHASE')).toBe(true);
    expect(variableScopeOf({ command: 'PHASE', projectId: 'p1', repoId: 'a' })).toEqual({ projectId: 'p1', repoId: 'a' });
    expect(variableCapabilityOf('PHASE')).toBe('jobVariables');
  });
});

describe('everyRunnerDelivers', () => {
  const run = { command: 'RUN', projectId: 'p1', repoId: 'a' };
  const runners = (...capabilities: Array<Record<string, true> | null>) =>
    capabilities.map((c) => ({ capabilities: c as never }));

  it('asks each runner for the capability of every queued job that takes variables', () => {
    const asking = [run, { ...row, thread: thread() }];
    expect(everyRunnerDelivers(asking, runners({ jobVariables: true }))).toBe(false);
    expect(everyRunnerDelivers(asking, runners({ threadVariables: true }))).toBe(false);
    expect(everyRunnerDelivers(asking, runners({ jobVariables: true, threadVariables: true }, null))).toBe(true);
  });

  it('asks nothing of a runner for jobs that take no variables', () => {
    expect(everyRunnerDelivers([{ ...row, thread: thread({ mode: 'read' }) }, row], runners({}))).toBe(true);
  });
});

describe('jobVariableScopesOf', () => {
  it('answers each distinct scope of the jobs that take variables once, under its lookup key', () => {
    const scope = (repoId: string) => ({ projectId: 'p1', repoId });
    const jobs = [
      { command: 'RUN', ...scope('a') },
      { command: 'FIX', ...scope('a') },
      { command: 'AGENT', ...scope('b') },
      { command: 'PLAN', ...scope('c') },
    ];

    expect([...jobVariableScopesOf(jobs)]).toEqual([
      [providerScopeLookupKey(scope('a')), scope('a')],
      [providerScopeLookupKey(scope('b')), scope('b')],
    ]);
  });

  it('keys a project thread under the project scope', () => {
    const scope = { projectId: 'p1', repoId: null };
    expect([...jobVariableScopesOf([{ ...row, thread: thread({ kind: 'PROJECT' }) }])]).toEqual([[providerScopeLookupKey(scope), scope]]);
  });

  it('answers nothing for jobs that take no variables', () => {
    expect(jobVariableScopesOf([{ command: 'REVIEW', projectId: 'p1', repoId: 'a' }]).size).toBe(0);
  });
});
