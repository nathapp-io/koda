import { Test, TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { findCatalogEntry } from '../../permissions/catalog';
import { MemoryGovernanceService } from '../../memory/memory-governance.service';
import { ProjectsService } from '../../projects/projects.service';
import { AssistantModule } from './assistant.module';
import { AssistantToolExecutor } from './assistant-tool.executor';
import { AssistantToolRegistry } from './assistant-tool.registry';
import type { AssistantTool } from './assistant-tool.types';
import { McpController } from './mcp/mcp.controller';
import { KODA_GET_ACTION, KODA_MY_PROJECTS, KODA_START_FLOW, KODA_TOOL_DESCRIPTORS } from './koda-tool-descriptors';
import { MOCK_TOOL_DESCRIPTORS } from './koda-mock-tool-descriptors';
import { FleetWriteTools } from './tools/fleet-write-tools';
import { FleetFlowWriteTools } from './tools/fleet-flow-write-tools';
import { KnowledgeTools } from './tools/knowledge-tools';
import { MemoryWriteTools } from './tools/memory-write-tools';

import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';

const commandSamples: Record<string, unknown> = {
  'comment.create': { ref: 'KODA-1', body: 'hello' },
  'ticket.create': { tickets: [{ title: 'A ticket', type: 'TASK' }] },
  'ticket.update': { ref: 'KODA-1', title: 'Updated' },
  'ticket.link.add': { links: [{ ref: 'KODA-1', url: 'https://example.com' }] },
  'memory.create': { slug: 'subject', type: 'project', description: 'A memory note', body: 'value' },
  'memory.decision.record': { topic: 'topic', decision: 'decision' },
  'fleet.job.dispatch': { repo: 'owner/repo', command: 'RUN', feature: 'feature', maxCostUsd: 1 },
  'fleet.job.cancel': { jobId: 'j1' },
  'fleet.job.requeue': { jobId: 'j1' },
  'fleet.job.rule': { jobId: 'j1', itemId: 'D-1', text: 'confirm: ok' },
  'fleet.flow.start': {},
};

describe('AssistantModule', () => {
  let module: TestingModule;

  beforeEach(async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, AssistantModule] }).compile();
    // Compiling this graph (AssistantModule pulls in the fleet, memory and approvals modules) is the
    // expensive call of this file, and the repo gate runs it beside the web and runner suites: the
    // 10 s default hook timeout was exceeded under that load (B1, missions-from-web branch fix).
  }, 30_000);

  afterEach(async () => {
    await module.close();
  });

  it('AC-1 / AC-7: registers exactly eleven write commands whose parsers accept their own outputs', async () => {
    await module.init();
    const registry = module.get(ApprovalCommandRegistry);
    const tools = module.get(AssistantToolRegistry).list().filter((tool) => tool.kind === 'write');
    expect(tools.map((tool) => tool.key).sort()).toEqual(Object.keys(commandSamples).sort());
    for (const tool of tools) {
      const command = registry.get(tool.key, tool.commandVariant);
      expect(command, tool.key).toBeDefined();
      if (!command) throw new Error(`missing command: ${tool.key}`);
      const parsed = command.parse({ projectId: 'p1', threadId: null, jobId: null, args: commandSamples[tool.key] });
      expect(command.parse(parsed), tool.key).toEqual(parsed);
    }
  });

  it('AC-15: compiles and resolves AssistantToolExecutor', () => {
    expect(module.get(AssistantToolExecutor)).toBeDefined();
  });

  it('AC-1 (US-004): every tool the registry holds declares a catalog key, and the three named tools name theirs', async () => {
    // The registry answers one tool by name, so the group `onModuleInit`s are read through `register` itself.
    const registered = vi.spyOn(AssistantToolRegistry.prototype, 'register');
    try {
      await module.init();
      const tools = registered.mock.calls.flat() as AssistantTool[];
      const registry = module.get(AssistantToolRegistry);

      expect(tools.map((tool) => tool.descriptor.name).sort()).toEqual([
        ...KODA_TOOL_DESCRIPTORS.map((descriptor) => descriptor.name),
        KODA_MY_PROJECTS.name,
        KODA_START_FLOW.name,
        ...MOCK_TOOL_DESCRIPTORS.map((descriptor) => descriptor.name),
      ].sort());
      for (const tool of tools) expect(findCatalogEntry(tool.key), tool.descriptor.name).toBeDefined();

      expect(registry.get('koda_add_comment')?.key).toBe('comment.create');
      expect(registry.get('koda_dispatch_job')?.key).toBe('fleet.job.dispatch');
      expect(registry.get('koda_kb_search')?.key).toBe('kb.search');
    } finally {
      registered.mockRestore();
    }
  });

  it('AC-14 (US-007): resolves McpController', () => {
    expect(module.get(McpController)).toBeInstanceOf(McpController);
  });

  it('AC-1 (US-004): provides KnowledgeTools with the memory service it injects', () => {
    // Resolving the group is what proves the provider is registered *and* that MemoryModule (imported for
    // `MemoryGovernanceService`) is in the module graph: the registry is filled by `onModuleInit`, which
    // `compile()` alone does not run (knowledge-tools.spec.ts covers the registration itself).
    expect(module.get(KnowledgeTools)).toBeInstanceOf(KnowledgeTools);
    expect(module.get(MemoryGovernanceService)).toBeInstanceOf(MemoryGovernanceService);
  });

  it('AC-14 (US-003): init() registers koda_my_projects as the workspace-scoped KODA_MY_PROJECTS tool', async () => {
    await module.init();

    const tool = module.get(AssistantToolRegistry).get('koda_my_projects');
    expect(tool?.descriptor).toBe(KODA_MY_PROJECTS);
    expect(tool?.scope).toBe('workspace');
  });

  it('AC-14 (US-003): ProjectsService is in the module graph for the workspace tool group', () => {
    expect(module.get(ProjectsService)).toBeInstanceOf(ProjectsService);
  });

  it('AC-16 (US-003): init() registers koda_add_comment as a write tool', async () => {
    await module.init();

    const tool = module.get(AssistantToolRegistry).get('koda_add_comment');
    expect(tool?.kind).toBe('write');
    expect(tool?.key).toBe('comment.create');
  });

  it('AC-11 (US-003): init() registers koda_create_tickets as a write tool needing create Ticket', async () => {
    await module.init();

    const tool = module.get(AssistantToolRegistry).get('koda_create_tickets');
    expect(tool?.kind).toBe('write');
    expect(tool?.key).toBe('ticket.create');
  });

  it('AC-13 (US-004): init() registers koda_update_ticket as a write tool needing update Ticket', async () => {
    await module.init();

    const tool = module.get(AssistantToolRegistry).get('koda_update_ticket');
    expect(tool?.kind).toBe('write');
    expect(tool?.key).toBe('ticket.update');
  });

  it('AC-11 (US-005): init() registers koda_link_tickets as a write tool that needs membership only', async () => {
    await module.init();

    const tool = module.get(AssistantToolRegistry).get('koda_link_tickets');
    expect(tool?.kind).toBe('write');
    expect(tool?.key).toBe('ticket.link.add');
  });

  it('AC-9 (US-006): init() registers koda_add_memory as a write tool that needs membership only', async () => {
    // The group is what fills the entry: resolving it proves the provider is registered and that MemoryModule
    // (which exports the repository it upserts through) is in the module graph.
    expect(module.get(MemoryWriteTools)).toBeInstanceOf(MemoryWriteTools);

    await module.init();

    const tool = module.get(AssistantToolRegistry).get('koda_add_memory');
    expect(tool?.kind).toBe('write');
    expect(tool?.key).toBe('memory.create');
  });

  it('AC-9 (US-007): init() registers koda_record_decision as a write tool that needs membership only', async () => {
    // The memory write group is what fills the entry: resolving it proves the provider is registered and that
    // MemoryModule (which exports both the repository the preview reads and ExtractionService the approve calls)
    // is in the module graph.
    expect(module.get(MemoryWriteTools)).toBeInstanceOf(MemoryWriteTools);

    await module.init();

    const tool = module.get(AssistantToolRegistry).get('koda_record_decision');
    expect(tool?.kind).toBe('write');
    expect(tool?.key).toBe('memory.decision.record');
  });

  it('AC-12 (US-003): init() registers koda_dispatch_job as a write tool needing create FleetJob', async () => {
    // The fleet write group is what fills the entry: resolving it proves the provider is registered and that
    // FleetJobsModule (the service it dispatches through) and KnowledgeModule (the repository it resolves) are in
    // the module graph.
    expect(module.get(FleetWriteTools)).toBeInstanceOf(FleetWriteTools);

    await module.init();

    const tool = module.get(AssistantToolRegistry).get('koda_dispatch_job');
    expect(tool?.kind).toBe('write');
    expect(tool?.key).toBe('fleet.job.dispatch');
  });

  it('AC-11 (US-004): init() registers koda_requeue_job as a write tool needing update FleetJob', async () => {
    // The same fleet write group fills this entry: registering it proves `FleetWriteTools.onModuleInit` registers the
    // requeue tool beside the dispatch tool, over the same two collaborators.
    expect(module.get(FleetWriteTools)).toBeInstanceOf(FleetWriteTools);

    await module.init();

    const tool = module.get(AssistantToolRegistry).get('koda_requeue_job');
    expect(tool?.kind).toBe('write');
    expect(tool?.key).toBe('fleet.job.requeue');
  });

  it('AC-9 (US-005): init() registers koda_cancel_job as a write tool needing update FleetJob', async () => {
    // The same fleet write group fills this entry: registering it proves `FleetWriteTools.onModuleInit` registers the
    // cancel tool beside the dispatch and requeue tools, over the same two collaborators.
    expect(module.get(FleetWriteTools)).toBeInstanceOf(FleetWriteTools);

    await module.init();

    const tool = module.get(AssistantToolRegistry).get('koda_cancel_job');
    expect(tool?.kind).toBe('write');
    expect(tool?.key).toBe('fleet.job.cancel');
  });

  it('AC-16 (US-003): init() registers koda_get_action as the member-scoped read tool', async () => {
    await module.init();

    const tool = module.get(AssistantToolRegistry).get('koda_get_action');
    expect(tool?.descriptor).toBe(KODA_GET_ACTION);
    expect(tool?.kind).toBeUndefined();
    expect(tool?.key).toBe('assistant.action.read');
  });

  it('AC-14 (US-008): init() answers koda_start_flow with key fleet.flow.start', async () => {
    // The flow write group is what fills the entry: resolving it proves the provider is registered and that
    // ThreadsModule and FlowsModule (the services the tool reads and starts through) are in the module graph.
    expect(module.get(FleetFlowWriteTools)).toBeInstanceOf(FleetFlowWriteTools);

    await module.init();

    const tool = module.get(AssistantToolRegistry).get('koda_start_flow');
    expect(tool?.kind).toBe('write');
    expect(tool?.key).toBe('fleet.flow.start');
    expect(tool?.descriptor).toBe(KODA_START_FLOW);
  });

});
