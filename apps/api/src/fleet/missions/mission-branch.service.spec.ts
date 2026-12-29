import { currentBookkeepingReason } from '../../action-context/audit-coverage';
import { MissionBranchService } from './mission-branch.service';
import type { MissionRecord } from './domain/mission.domain';

const NOW = new Date('2026-12-28T00:00:00.000Z');
const PLAN_PATH = 'docs/mission/demo/plan.md';
const PLAN_TEXT = '# the plan\n\none step\n';

const bytes = (text: string) => Buffer.from(text, 'utf8');

/** The mission store the service reads: the plan text and the base commit. */
function harness() {
  const calls: string[] = [];
  const logged = <T>(name: string, value: T): T => {
    calls.push(name);
    return value;
  };
  const repo = {
    id: 'r1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'trunk',
    githubInstallationId: 77n as bigint | null,
  };
  const repos = { findReviewRepo: vi.fn(async (_id: string): Promise<typeof repo | null> => repo) };
  const bookkeepingReasons: Array<string | undefined> = [];
  const missions = {
    planText: vi.fn(async (_id: string): Promise<string | null> => PLAN_TEXT),
    setPlanBase: vi.fn(async (_id: string, sha: string): Promise<string> => {
      bookkeepingReasons.push(currentBookkeepingReason());
      return logged('setPlanBase', sha);
    }),
  };
  const github = {
    mintReadOnlyToken: vi.fn(async () => logged('mintReadOnlyToken', { token: 'read-token', expiresAt: NOW })),
    mintInstallationToken: vi.fn(async () => logged('mintInstallationToken', { token: 'write-token', expiresAt: NOW })),
    getBranchHead: vi.fn(async (_t: string, _o: string, _n: string, _b: string): Promise<string> => logged('getBranchHead', 'base-1')),
    findBranchHead: vi.fn(async (_t: string, _o: string, _n: string, _b: string): Promise<string | null> => logged('findBranchHead', null as string | null)),
    createBranch: vi.fn(async (): Promise<{ kind: 'created' } | { kind: 'exists'; sha: string } | { kind: 'refused' }> =>
      logged('createBranch', { kind: 'created' })),
    getFile: vi.fn(async (_t: string, _o: string, _n: string, _p: string, _r: string): Promise<{ sha: string; size: number; content: Buffer } | null> =>
      logged('getFile', null as { sha: string; size: number; content: Buffer } | null)),
    putFile: vi.fn(async (_t: string, _o: string, _n: string, _p: string, _input: Record<string, unknown>): Promise<{ kind: 'committed'; commitSha: string } | { kind: 'conflict' } | { kind: 'refused' }> =>
      logged('putFile', { kind: 'committed' as const, commitSha: 'commit-1' })),
    isSingleFileCommit: vi.fn(async (): Promise<boolean> => logged('isSingleFileCommit', false)),
  };
  const service = new MissionBranchService(missions as never, repos as never, github as never);
  return { service, repo, repos, missions, github, calls, bookkeepingReasons };
}

function mission(over: Partial<MissionRecord> = {}): MissionRecord {
  return {
    id: 'm1', projectId: 'p1', repoId: 'r1', name: 'demo', branch: 'mission/demo', planPath: PLAN_PATH,
    planThreadId: null, planThreadVersion: null, planSha256: null, planBaseSha: null, branchReadyAt: null,
    model: 'provider/model', reviewModel: null, mergeAllowed: false, costCapUsd: '20.0000', maxPhases: 50,
    phaseTimeoutSec: 3600, protectedPaths: [], state: 'RUNNING', stopReason: null, stopDetail: null,
    spentUsd: '0.0000', createdByType: 'USER', createdById: 'u1', approvalRequestId: 'ask-1', ...over,
  };
}

/** A mission that plans from a thread spec, before its branch exists. */
const threaded = (over: Partial<MissionRecord> = {}): MissionRecord =>
  mission({ planThreadId: 'thread-1', planThreadVersion: 2, planSha256: 'sha-of-spec', ...over });

describe('MissionBranchService', () => {
  describe('prepare for a mission without a plan thread', () => {
    it('AC-5: answers ready when the branch does not exist, and creates nothing', async () => {
      const h = harness();
      await expect(h.service.prepare(mission())).resolves.toEqual({ kind: 'ready' });

      expect(h.github.findBranchHead).toHaveBeenCalledWith('read-token', 'acme', 'app', 'mission/demo');
      expect(h.github.createBranch).not.toHaveBeenCalled();
      expect(h.github.putFile).not.toHaveBeenCalled();
      expect(h.missions.setPlanBase).not.toHaveBeenCalled();
    });

    it('AC-6: answers taken when the branch exists', async () => {
      const h = harness();
      h.github.findBranchHead.mockImplementation(async () => 'a-commit');
      await expect(h.service.prepare(mission())).resolves.toEqual({ kind: 'taken' });

      expect(h.github.createBranch).not.toHaveBeenCalled();
      expect(h.github.putFile).not.toHaveBeenCalled();
    });
  });

  describe('prepare for a mission planned from a thread', () => {
    it('AC-7: stores the head of the default branch as the base before it creates the branch at it', async () => {
      const h = harness();
      h.github.getBranchHead.mockImplementation(async () => 'base-1');

      await expect(h.service.prepare(threaded())).resolves.toEqual({ kind: 'ready' });

      expect(h.github.getBranchHead).toHaveBeenCalledWith('read-token', 'acme', 'app', 'trunk');
      expect(h.missions.setPlanBase).toHaveBeenCalledWith('m1', 'base-1');
      expect(h.github.createBranch).toHaveBeenCalledWith('write-token', 'acme', 'app', 'mission/demo', 'base-1');
      expect(h.calls.indexOf('setPlanBase')).toBeLessThan(h.calls.indexOf('createBranch'));
      expect(h.bookkeepingReasons).toEqual(['fleet.mission-bookkeeping']);
    });

    it('AC-8 (ruling D-1): writes the plan file once at the branch, with no blobSha, when the base has none', async () => {
      const h = harness();
      h.github.getBranchHead.mockImplementation(async () => 'base-1');
      h.github.getFile.mockImplementation(async () => null);

      await expect(h.service.prepare(threaded())).resolves.toEqual({ kind: 'ready' });

      expect(h.github.putFile).toHaveBeenCalledTimes(1);
      const [token, owner, name, path, input] = h.github.putFile.mock.calls[0];
      expect([token, owner, name, path]).toEqual(['write-token', 'acme', 'app', PLAN_PATH]);
      expect(input).toEqual({
        branch: 'mission/demo', content: bytes(PLAN_TEXT), message: 'docs(mission): add the plan of demo',
      });
      expect(input).not.toHaveProperty('blobSha');
    });

    it('AC-9: replaces a plan file that holds another text, with its blob as blobSha', async () => {
      const h = harness();
      h.github.getBranchHead.mockImplementation(async () => 'base-1');
      h.github.getFile.mockImplementation(async () => ({ sha: 'blob-old', size: 9, content: bytes('older one') }));

      await expect(h.service.prepare(threaded())).resolves.toEqual({ kind: 'ready' });

      expect(h.github.putFile).toHaveBeenCalledTimes(1);
      expect(h.github.putFile.mock.calls[0][4]).toEqual({
        branch: 'mission/demo', content: bytes(PLAN_TEXT), message: 'docs(mission): add the plan of demo', blobSha: 'blob-old',
      });
    });

    it('AC-10 (ruling D-2): with a stored base and a branch at that base it never creates the branch', async () => {
      const h = harness();
      h.github.findBranchHead.mockImplementation(async () => 'base-1');
      h.github.getFile.mockImplementation(async () => null);

      await expect(h.service.prepare(threaded({ planBaseSha: 'base-1' }))).resolves.toEqual({ kind: 'ready' });

      expect(h.github.createBranch).not.toHaveBeenCalled();
      expect(h.github.getBranchHead).not.toHaveBeenCalled();
      expect(h.missions.setPlanBase).not.toHaveBeenCalled();
      expect(h.github.putFile).toHaveBeenCalledTimes(1);
      expect(h.github.putFile.mock.calls[0][4]).not.toHaveProperty('blobSha');
    });

    it('AC-10 (ruling D-2): writes the file with blobSha when the base file holds different text', async () => {
      const h = harness();
      h.github.findBranchHead.mockImplementation(async () => 'base-1');
      h.github.getFile.mockImplementation(async () => ({ sha: 'blob-old', size: 9, content: bytes('older one') }));

      await expect(h.service.prepare(threaded({ planBaseSha: 'base-1' }))).resolves.toEqual({ kind: 'ready' });

      expect(h.github.createBranch).not.toHaveBeenCalled();
      expect(h.github.putFile.mock.calls[0][4]).toMatchObject({ blobSha: 'blob-old' });
    });

    it('AC-10 (ruling D-2): writes nothing when the base file already holds the plan text', async () => {
      const h = harness();
      h.github.findBranchHead.mockImplementation(async () => 'base-1');
      h.github.getFile.mockImplementation(async () => ({ sha: 'blob-same', size: PLAN_TEXT.length, content: bytes(PLAN_TEXT) }));

      await expect(h.service.prepare(threaded({ planBaseSha: 'base-1' }))).resolves.toEqual({ kind: 'ready' });

      expect(h.github.createBranch).not.toHaveBeenCalled();
      expect(h.github.putFile).not.toHaveBeenCalled();
    });

    it('AC-11: accepts its own commit of the plan file after a crash, asking for an added file', async () => {
      const h = harness();
      h.github.findBranchHead.mockImplementation(async () => 'head-1');
      h.github.getFile.mockImplementation(async (_t, _o, _n, _p, ref) => (
        ref === 'head-1' ? { sha: 'blob-plan', size: PLAN_TEXT.length, content: bytes(PLAN_TEXT) } : null
      ));
      h.github.isSingleFileCommit.mockImplementation(async () => true);

      await expect(h.service.prepare(threaded({ planBaseSha: 'base-1' }))).resolves.toEqual({ kind: 'ready' });

      expect(h.github.createBranch).not.toHaveBeenCalled();
      expect(h.github.putFile).not.toHaveBeenCalled();
      expect(h.github.isSingleFileCommit).toHaveBeenCalledWith(
        'read-token', 'acme', 'app', 'base-1', 'head-1', PLAN_PATH, 'added',
      );
    });

    it('AC-11: asks for a modified file when the base holds one, and accepts that recovery', async () => {
      const h = harness();
      h.github.findBranchHead.mockImplementation(async () => 'head-1');
      h.github.getFile.mockImplementation(async (_t, _o, _n, _p, ref) => (
        ref === 'head-1'
          ? { sha: 'blob-plan', size: PLAN_TEXT.length, content: bytes(PLAN_TEXT) }
          : { sha: 'blob-old', size: 9, content: bytes('older one') }
      ));
      h.github.isSingleFileCommit.mockImplementation(async () => true);

      await expect(h.service.prepare(threaded({ planBaseSha: 'base-1' }))).resolves.toEqual({ kind: 'ready' });

      expect(h.github.isSingleFileCommit).toHaveBeenCalledWith(
        'read-token', 'acme', 'app', 'base-1', 'head-1', PLAN_PATH, 'modified',
      );
      expect(h.github.putFile).not.toHaveBeenCalled();
    });

    it('AC-12 (ruling D-3): answers taken when the head holds another text', async () => {
      const h = harness();
      h.github.findBranchHead.mockImplementation(async () => 'other-commit');
      h.github.getFile.mockImplementation(async (_t, _o, _n, _p, ref) => (
        ref === 'other-commit' ? { sha: 'blob-x', size: 5, content: bytes('their') } : null
      ));

      await expect(h.service.prepare(threaded({ planBaseSha: 'base-1' }))).resolves.toEqual({ kind: 'taken' });

      expect(h.github.isSingleFileCommit).not.toHaveBeenCalled();
      expect(h.github.putFile).not.toHaveBeenCalled();
    });

    it('AC-12 (ruling D-3): answers taken when the head is not one commit that changes only the plan file', async () => {
      const h = harness();
      h.github.findBranchHead.mockImplementation(async () => 'other-commit');
      h.github.getFile.mockImplementation(async (_t, _o, _n, _p, ref) => (
        ref === 'other-commit' ? { sha: 'blob-plan', size: PLAN_TEXT.length, content: bytes(PLAN_TEXT) } : null
      ));
      h.github.isSingleFileCommit.mockImplementation(async () => false);

      await expect(h.service.prepare(threaded({ planBaseSha: 'base-1' }))).resolves.toEqual({ kind: 'taken' });

      expect(h.github.putFile).not.toHaveBeenCalled();
    });

    it('AC-12: answers taken when the head is not even at the plan file', async () => {
      const h = harness();
      h.github.findBranchHead.mockImplementation(async () => 'other-commit');
      h.github.getFile.mockImplementation(async () => null);

      await expect(h.service.prepare(threaded({ planBaseSha: 'base-1' }))).resolves.toEqual({ kind: 'taken' });
      expect(h.github.isSingleFileCommit).not.toHaveBeenCalled();
    });

    it('reads the plan file at the base once per pass', async () => {
      const h = harness();
      h.github.findBranchHead.mockImplementation(async () => 'base-1');
      h.github.getFile.mockImplementation(async () => ({ sha: 'blob-old', size: 9, content: bytes('older one') }));

      await h.service.prepare(threaded({ planBaseSha: 'base-1' }));

      expect(h.github.getFile).toHaveBeenCalledTimes(1);
      expect(h.github.getFile).toHaveBeenCalledWith('read-token', 'acme', 'app', PLAN_PATH, 'base-1');
    });

    it('goes on with the head of a branch that another pass created meanwhile', async () => {
      const h = harness();
      h.github.findBranchHead.mockImplementation(async () => null);
      h.github.createBranch.mockImplementation(async () => ({ kind: 'exists', sha: 'base-1' }));
      h.github.getFile.mockImplementation(async () => null);

      await expect(h.service.prepare(threaded({ planBaseSha: 'base-1' }))).resolves.toEqual({ kind: 'ready' });

      expect(h.github.createBranch).toHaveBeenCalledTimes(1);
      // The branch is at the base, so the plan file is written onto it.
      expect(h.github.putFile).toHaveBeenCalledTimes(1);
    });

    it('shares one write grant for the branch it creates and the file it writes', async () => {
      const h = harness();

      await h.service.prepare(threaded());

      expect(h.github.mintInstallationToken).toHaveBeenCalledTimes(1);
      expect(h.github.mintInstallationToken).toHaveBeenCalledWith(77n, 'app');
      expect(h.github.mintReadOnlyToken).toHaveBeenCalledTimes(1);
    });
  });

  describe('setPlanBase', () => {
    it('takes the base that another pass stored meanwhile', async () => {
      const h = harness();
      h.github.getBranchHead.mockImplementation(async () => 'head-of-default');
      h.missions.setPlanBase.mockImplementation(async () => 'stored-first');
      h.github.getFile.mockImplementation(async () => null);

      await expect(h.service.prepare(threaded())).resolves.toEqual({ kind: 'ready' });

      // The base of the branch is the one that is stored, not the head just read.
      expect(h.github.createBranch).toHaveBeenCalledWith('write-token', 'acme', 'app', 'mission/demo', 'stored-first');
      expect(h.github.getFile).toHaveBeenCalledWith('read-token', 'acme', 'app', PLAN_PATH, 'stored-first');
    });
  });

  describe('failures', () => {
    it('AC-13: throws when the branch is refused', async () => {
      const h = harness();
      h.github.createBranch.mockImplementation(async () => ({ kind: 'refused' }));

      await expect(h.service.prepare(threaded())).rejects.toThrow(/refused/i);
      expect(h.github.putFile).not.toHaveBeenCalled();
    });

    it('AC-13: throws when the write answers conflict', async () => {
      const h = harness();
      h.github.putFile.mockImplementation(async () => ({ kind: 'conflict' }));

      await expect(h.service.prepare(threaded())).rejects.toThrow(/conflict/i);
    });

    it('AC-13: throws when the write is refused', async () => {
      const h = harness();
      h.github.putFile.mockImplementation(async () => ({ kind: 'refused' }));

      await expect(h.service.prepare(threaded())).rejects.toThrow(/refused/i);
    });

    it('throws when the mission has no stored plan text', async () => {
      const h = harness();
      h.missions.planText.mockImplementation(async () => null);

      await expect(h.service.prepare(threaded())).rejects.toThrow(/plan text/i);
    });

    it('throws when the repository is gone or has no installation', async () => {
      const gone = harness();
      gone.repos.findReviewRepo.mockImplementation(async () => null);
      await expect(gone.service.prepare(threaded())).rejects.toThrow();

      const unconnected = harness();
      unconnected.repo.githubInstallationId = null;
      await expect(unconnected.service.prepare(threaded())).rejects.toThrow();
    });

    it('throws from exists when the repository has no installation', async () => {
      const h = harness();
      h.repo.githubInstallationId = null;
      await expect(h.service.exists(h.repo, 'mission/demo')).rejects.toThrow();
    });
  });

  describe('exists', () => {
    it('asks with a read-only token and answers whether the forge has the branch', async () => {
      const h = harness();
      await expect(h.service.exists(h.repo, 'mission/demo')).resolves.toBe(false);
      h.github.findBranchHead.mockImplementation(async () => 'a-commit');
      await expect(h.service.exists(h.repo, 'mission/demo')).resolves.toBe(true);
      expect(h.github.mintReadOnlyToken).toHaveBeenCalledWith(77n, 'app');
      expect(h.github.findBranchHead).toHaveBeenCalledWith('read-token', 'acme', 'app', 'mission/demo');
    });
  });
});
