import { jobVariableScopesOf } from './job-variable-commands';
import { providerScopeLookupKey } from '../provider-credentials/provider-credential.domain';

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

  it('answers nothing for jobs that take no variables', () => {
    expect(jobVariableScopesOf([{ command: 'REVIEW', projectId: 'p1', repoId: 'a' }]).size).toBe(0);
  });
});
