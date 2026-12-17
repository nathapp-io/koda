import { AssistantToolRegistry } from '../assistant-tool.registry';
import type { ToolContext } from '../assistant-tool.types';
import { DispatchPreCheckService } from '../../repo-config/dispatch-pre-check.service';
import { FleetJobsService } from '../../jobs/fleet-jobs.service';
import { KnowledgeIndexService } from '../../knowledge/knowledge-index.service';
import { FleetWriteTools } from './fleet-write-tools';

describe('FleetWriteTools dispatch pre-check registration', () => {
  it('AC-6: registers a dispatch preview that checks the resolved repository once', async () => {
    const registry = new AssistantToolRegistry();
    const check = vi.fn(async () => ({ kind: 'ok' as const }));
    const resolveProjectRepo = vi.fn(async () => ({
      id: 'r1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main',
      githubInstallationId: null,
    }));
    const group = new FleetWriteTools(
      registry,
      { dispatch: vi.fn() } as unknown as FleetJobsService,
      { resolveProjectRepo } as unknown as KnowledgeIndexService,
      { check } as unknown as DispatchPreCheckService,
    );

    group.onModuleInit();
    const tool = registry.get('koda_dispatch_job');
    if (!tool?.preview) throw new Error('dispatch tool preview was not registered');
    await tool.preview({ projectId: 'p1', projectSlug: 'web' } as ToolContext, {
      repo: 'acme/app', command: 'RUN', feature: 'f', maxCostUsd: 1,
    });

    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith({ repoId: 'r1', command: 'RUN', feature: 'f' });
  });
});
