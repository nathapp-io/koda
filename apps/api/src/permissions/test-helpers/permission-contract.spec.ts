import { describe, expect, it, vi } from 'vitest';
import { ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { AssistantToolRegistry } from '../../fleet/assistant/assistant-tool.registry';
import { EMAIL_CFG } from '../../config/email.config';
import { ProjectMcpOAuthController } from '../../projects/mcp/oauth/project-mcp-oauth.controller';
import { ProjectMcpOAuthService } from '../../projects/mcp/oauth/project-mcp-oauth.service';
import { PERMISSION_CATALOG, PENDING_SURFACE_KEYS } from '../catalog';
import { ProjectAccessService } from '../../projects/project-access.service';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import { PermissionService } from '../permission.service';
import { RequiresGuard } from '../requires.guard';
import { Reflector } from '@nestjs/core';
import type { RequiresMetadata } from '../requires.decorator';
import {
  collectPermissionDeclarations,
  findContractViolations,
  type ContractViolation,
  type PermissionDeclarations,
} from './permission-contract';

/** The service module reaches nax-agent's ESM entry, which this contract test never exercises. */
vi.mock('../../projects/mcp/oauth/project-mcp-oauth.service', () => ({ ProjectMcpOAuthService: class {} }));

describe('permission contract checker', () => {
  const expectedPending = new Set([
    // secret-store-core: the secret routes that declare these arrive next.
    'fleet.secret.read',
    'fleet.secret.create',
    'fleet.secret.update',
    'fleet.secret.delete',
    'project.secret.read',
    'project.secret.create',
    'project.secret.update',
    'project.secret.delete',
    'member.remove',
    'fleet.job.shell.escalate',
    'fleet.budget.override',
    // mock-workspace-threads declared the four `mock.workspace.*` keys on the workspace mock routes and tools, so
    // they are no longer pending.
    // mock-approval-manage declared `mock.approve` on the approval routes, so it is no longer pending.
    // mock-approval-manage declared `mock.manage` on the manage routes, so it is no longer pending.
    // mock-comments declared `mock.comment` on the comment routes, so it is no longer pending.
    // thread-spec-panel-flow US-008 declared `fleet.flow.start` on the `koda_start_flow` tool, so it is no
    // longer pending.
    // thread-mcp US-007 declared `project.mcp.connect` on the Connect route, so it is no longer pending.
  ]);
  const requires = (keys: readonly string[], enforcedBy: 'guard' | 'service' = 'guard'): RequiresMetadata => ({
    keys,
    mode: 'all',
    enforcedBy,
  });
  const declarations = (overrides: Partial<PermissionDeclarations> = {}): PermissionDeclarations => ({
    routes: [], tools: [], systemWriters: [], ...overrides,
  });
  const route = (
    keys: readonly string[] | undefined,
    enforcedBy: 'guard' | 'service' = 'guard',
    hasRequiresGuard = true,
    method = 'GET',
    gated = false,
    label = `${method} /x`,
  ) => ({ route: label, method, gated, requires: keys === undefined ? undefined : requires(keys, enforcedBy), hasRequiresGuard });
  const entry = (key: string, approvable: boolean, defaultMode: 'none' | 'human' = 'none') => ({
    key, scope: 'global' as const, access: 'role' as const, risk: 'low' as const,
    principals: ['agent'] as const, ownable: false,
    approval: { approvable, floor: 'none' as const, default: defaultMode },
  });
  const isolated = (routes: PermissionDeclarations['routes'], catalog = [entry('label.delete', true)]) =>
    findContractViolations(declarations({ routes }), catalog, new Set());
  const asSet = (violations: readonly ContractViolation[]) => new Set(violations.map((violation) => JSON.stringify(violation)));
  const contains = (violations: readonly ContractViolation[], expected: ContractViolation) =>
    expect(asSet(violations)).toContain(JSON.stringify(expected));

  it('AC-1: reports an ungated approvable write', () => {
    contains(isolated([route(['label.delete'], 'service', false, 'DELETE', false, 'DELETE /labels/:id')]), {
      kind: 'ungated-approvable-write', route: 'DELETE /labels/:id',
    });
  });

  it('AC-3: reports a gated route without an approvable key', () => {
    contains(isolated([route(['ticket.read'], 'service', false, 'POST', true)], [entry('ticket.read', false)]), {
      kind: 'gated-without-approvable-key', route: 'POST /x',
    });
  });

  it('AC-6: does not gate read routes', () => {
    expect(isolated([route(['approval.decide'], 'service', false, 'GET')], [entry('approval.decide', true)])).toEqual([]);
  });

  it('AC-7: uses the supplied catalog approvability', () => {
    expect(isolated([route(['label.delete'], 'service', false, 'DELETE')], [entry('label.delete', false)])).toEqual([]);
  });

  it('AC-8: approval.decide is no longer pending', () => expect(PENDING_SURFACE_KEYS.has('approval.decide')).toBe(false));
  it('AC-14: audit.read is no longer pending', () => expect(PENDING_SURFACE_KEYS.has('audit.read')).toBe(false));

  it('defines exactly the pending surface keys and each exists in the catalog', () => {
    expect(PENDING_SURFACE_KEYS).toEqual(expectedPending);
    const catalogKeys = new Set(PERMISSION_CATALOG.map(({ key }) => key));
    for (const key of PENDING_SURFACE_KEYS) expect(catalogKeys.has(key)).toBe(true);
  });

  it('reports a route without Requires metadata', () => {
    contains(findContractViolations(declarations({ routes: [route(undefined)] })), {
      kind: 'route-without-key', route: 'GET /x',
    });
  });

  it('reports unknown keys declared by routes, tools and system writers', () => {
    contains(findContractViolations(declarations({ routes: [route(['no.such.key'])] })), { kind: 'unknown-key', source: 'GET /x', key: 'no.such.key' });
    contains(findContractViolations(declarations({ tools: [{ tool: 'koda_x', key: 'no.such.key' }] })), { kind: 'unknown-key', source: 'koda_x', key: 'no.such.key' });
    contains(findContractViolations(declarations({ systemWriters: [{ writer: 'XSweeper', key: 'no.such.key' }] })), { kind: 'unknown-key', source: 'XSweeper', key: 'no.such.key' });
  });

  it('requires a guard only when a route is guard-enforced', () => {
    const catalog = [entry('k.one', false)];
    contains(findContractViolations(declarations({ routes: [route(['k.one'], 'guard', false)] }), catalog, new Set()), { kind: 'guard-missing', route: 'GET /x' });
    expect(findContractViolations(declarations({ routes: [route(['k.one'], 'service', false)] }), catalog, new Set()).some(({ kind }) => kind === 'guard-missing')).toBe(false);
  });

  it('reports exactly the catalog key not declared by a route', () => {
    const violations = findContractViolations(declarations({ routes: [route(['k.one'])] }), [entry('k.one', false), entry('k.two', false)], new Set());
    expect(asSet(violations)).toEqual(new Set([JSON.stringify({ kind: 'unused-key', key: 'k.two' })]));
  });

  it('still checks unused catalog keys when a route lacks Requires metadata', () => {
    const violations = findContractViolations(declarations({ routes: [route(undefined)] }), [entry('k.one', false), entry('k.two', false)], new Set());
    contains(violations, { kind: 'unused-key', key: 'k.one' });
    contains(violations, { kind: 'unused-key', key: 'k.two' });
  });

  it('exempts pending keys until declared, then reports the pending declaration', () => {
    const catalog = [entry('k.one', false), entry('k.two', false)];
    const pending = new Set(['k.two']);
    expect(findContractViolations(declarations({ routes: [route(['k.one'])] }), catalog, pending)).toEqual([]);
    contains(findContractViolations(declarations({ routes: [route(['k.one', 'k.two'])] }), catalog, pending), { kind: 'pending-key-declared', source: 'GET /x', key: 'k.two' });
  });

  it('counts tools and system writers as declarations', () => {
    expect(findContractViolations(declarations({ tools: [{ tool: 'koda_x', key: 'k.one' }], systemWriters: [{ writer: 'XSweeper', key: 'k.two' }] }), [entry('k.one', false), entry('k.two', false)], new Set())).toEqual([]);
  });

  /**
   * thread-mcp US-007 AC-12 — the Connect route the catalog now expects. The declarations are collected off a
   * Nest container holding the real controller, so the walk reads the route exactly as the booted app's walk
   * does: `@Requires('project.mcp.connect')`, `RequiresGuard` in the handler's own `@UseGuards`, and no approval
   * gate — a gate without an approvable key would be a violation of its own.
   *
   * Every other catalog key reads as `unused-key` here, because this container holds one controller; that kind
   * is the collection's scope, not the route's contract, so it is filtered out.
   */
  it('US-007 AC-12: reports no violation for the Connect route', async () => {
    const module = await Test.createTestingModule({
      controllers: [ProjectMcpOAuthController],
      providers: [
        { provide: ProjectMcpOAuthService, useValue: {} },
        { provide: EMAIL_CFG, useValue: { webPublicUrl: null } },
        // The guards' own dependencies: Nest builds the classes named by `@UseGuards`, and this container
        // never enters them — it only reads their metadata through the walker.
        { provide: ProjectMembershipGuard, useValue: {} },
        { provide: RequiresGuard, useValue: {} },
        { provide: ProjectAccessService, useValue: {} },
        { provide: PermissionService, useValue: {} },
        { provide: Reflector, useValue: {} },
      ],
    }).compile();

    try {
      const collected = collectPermissionDeclarations(
        module.get(ModulesContainer),
        { list: () => [] } as unknown as AssistantToolRegistry,
      );
      const connectRoute = 'POST /projects/:slug/mcp-servers/:serverId/oauth/connect';
      // The walk has to have found the route, or the assertion below would hold over nothing.
      expect(collected.routes.map(({ route }) => route)).toContain(connectRoute);

      const violations = findContractViolations(collected);
      expect(violations.filter((violation) => violation.kind !== 'unused-key')).toEqual([]);
      expect(violations.filter((violation) => 'route' in violation && violation.route === connectRoute)).toEqual([]);
    } finally {
      await module.close();
    }
  });
});
