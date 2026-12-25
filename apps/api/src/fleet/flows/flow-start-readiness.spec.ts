import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { ThreadFlowBundlesController } from './thread-flow-bundles.controller';
import { ThreadFlowsController } from './thread-flows.controller';

const ctx = { project: { id: 'p1', slug: 'web' } } as never;
const roles = { reviewer: 'acp:claude', supervisor: 'native:fast' };
const sha = 'a'.repeat(40);
const flowBody = { features: [{ feature: 'flow-x', specPath: 'docs/spec.md' }], roles, costCapUsd: 5 };
const bundleBody = { repos: [{ repoId: 'r1', specSha: sha, costCapUsd: 5 }, { repoId: 'r2', specSha: sha, costCapUsd: 5 }], roles };

function setup() {
  const gate = { run: vi.fn().mockResolvedValue({ status: 'pending', request: { id: 'ask' } }) };
  const readiness = { assertReady: vi.fn().mockResolvedValue(undefined) };
  const threads = { flowRepoId: vi.fn().mockResolvedValue('r1') };
  return {
    gate, readiness, threads,
    flow: new ThreadFlowsController(gate as never, readiness as never, threads as never),
    bundle: new ThreadFlowBundlesController(gate as never, readiness as never),
  };
}
const unprotected = () => new ConflictAppException({ repos: 'acme/app (main)' }, 'fleet.flows.branchUnprotected');

describe('the thread start routes check the repositories before the approval gate', () => {
  it('single flow: checks the thread\'s repository, then opens the gate', async () => {
    const { flow, readiness, gate, threads } = setup();
    await expect(flow.create('t1', flowBody, ctx)).rejects.toMatchObject({ request: { id: 'ask' } });
    expect(threads.flowRepoId).toHaveBeenCalledWith('p1', 't1');
    expect(readiness.assertReady).toHaveBeenCalledWith('p1', ['r1']);
    expect(gate.run.mock.calls[0][0].input).toEqual({ projectId: 'p1', threadId: 't1', body: flowBody });
  });

  it('single flow: a refusal never reaches the gate', async () => {
    const { flow, readiness, gate } = setup();
    readiness.assertReady.mockRejectedValue(unprotected());
    await expect(flow.create('t1', flowBody, ctx)).rejects.toMatchObject({ status: 409 });
    expect(gate.run).not.toHaveBeenCalled();
  });

  it('single flow: a thread that names no repository goes on to the gate\'s own refusal', async () => {
    const { flow, readiness, gate, threads } = setup();
    threads.flowRepoId.mockResolvedValue(null);
    await expect(flow.create('t1', flowBody, ctx)).rejects.toMatchObject({ request: { id: 'ask' } });
    expect(readiness.assertReady).toHaveBeenCalledWith('p1', []);
    expect(gate.run).toHaveBeenCalledOnce();
  });

  it('bundle: checks every pinned repository, and a refusal never reaches the gate', async () => {
    const { bundle, readiness, gate } = setup();
    await expect(bundle.create('t1', bundleBody, ctx)).rejects.toMatchObject({ request: { id: 'ask' } });
    expect(readiness.assertReady).toHaveBeenCalledWith('p1', ['r1', 'r2']);
    gate.run.mockClear();
    readiness.assertReady.mockRejectedValue(unprotected());
    await expect(bundle.create('t1', bundleBody, ctx)).rejects.toMatchObject({ status: 409 });
    expect(gate.run).not.toHaveBeenCalled();
  });

  it('invalid input is refused before the forge is asked', async () => {
    const { flow, bundle, readiness } = setup();
    await expect(flow.create('t1', {}, ctx)).rejects.toMatchObject({ status: 400 });
    await expect(bundle.create('t1', {}, ctx)).rejects.toMatchObject({ status: 400 });
    expect(readiness.assertReady).not.toHaveBeenCalled();
  });
});
