import type { VcsManualSync } from './vcs-manual-sync.service';
import { ValidationAppException } from '@nathapp/nestjs-common';
import { ApprovalCommandRegistry } from '../approvals/approval-command.registry';
import type { ActorPrincipalLoader } from '../auth/principal/actor-principal.loader';
import type { VcsConnectionService } from './vcs-connection.service';
import type { VcsRepoImportService } from './vcs-repo-import.service';
import { VcsRouteCommands, VCS_ROUTE_VARIANTS } from './vcs-route.commands';

describe('VcsRouteCommands', () => {
  function build() {
    const registry = new ApprovalCommandRegistry();
    const secret = 's'.repeat(32);
    const service = {
      delete: vi.fn().mockResolvedValue(undefined),
      testConnection: vi.fn().mockResolvedValue({ ok: false, latencyMs: 12, error: 'Invalid token' }),
      rotateWebhookSecret: vi.fn().mockResolvedValue({ webhookSecret: secret }),
    };
    const repoImports = {
      create: vi.fn().mockResolvedValue({ id: 'ri1', fleetRepoId: 'repo1' }),
      update: vi.fn().mockResolvedValue({ id: 'ri1', fleetRepoId: 'repo1', syncMode: 'off' }),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const loader = { forContext: vi.fn().mockResolvedValue({ id: 'a1' }) };
    const apply = vi.fn().mockResolvedValue({ issuesSynced: 1 });
    const manual = {
      startPrExtractions: vi.fn(), syncPr: vi.fn(), prepareSyncPr: vi.fn(),
      syncIssue: vi.fn().mockResolvedValue({ issuesSynced: 1 }), syncAll: vi.fn().mockResolvedValue({ issuesSynced: 1 }),
      prepareSyncIssue: vi.fn().mockResolvedValue(apply), prepareSyncAll: vi.fn().mockResolvedValue(apply),
      syncAllForRepo: vi.fn().mockResolvedValue({ issuesSynced: 1 }), prepareSyncAllForRepo: vi.fn().mockResolvedValue(apply),
    };
    new VcsRouteCommands(
      registry,
      service as unknown as VcsConnectionService,
      loader as unknown as ActorPrincipalLoader,
      manual as unknown as VcsManualSync,
      repoImports as unknown as VcsRepoImportService,
    ).onModuleInit();
    const command = registry.get('vcs.connection.test', VCS_ROUTE_VARIANTS.test);
    if (!command) throw new Error('Missing test command');
    return { registry, service, repoImports, loader, command, manual, apply, secret };
  }
  it.each([['vcs.sync.issue', 'rest:vcs.sync-issue'], ['vcs.sync.all', 'rest:vcs.sync-all']])('AC-9: registers prepared %s / %s', (key, variant) => {
    const { registry } = build();
    expect(registry.get(key, variant)).toMatchObject({ key, variant, prepare: expect.any(Function) });
  });
  it.each([
    ['vcs.sync.issue', 'rest:vcs.sync-issue', 'syncIssue', 'prepareSyncIssue'],
    ['vcs.sync.all', 'rest:vcs.sync-all', 'syncAll', 'prepareSyncAll'],
  ] as const)('parses and delegates immediate and prepared %s', async (key, variant, run, prepare) => {
    const { registry, manual, apply, loader } = build();
    const command = registry.get(key, variant);
    if (!command?.prepare) throw new Error('Missing prepared command');
    const input = command.parse({ slug: 'alpha', projectId: 'p', issueNumber: '7', token: 'discard', headers: {} });
    expect(input).toEqual({ slug: 'alpha', projectId: 'p', ...(run === 'syncIssue' ? { issueNumber: '7' } : {}) });
    const result = await command.execute(input);
    expect(command.toResult?.(result)).toBe(result);
    const args = run === 'syncIssue' ? ['alpha', '7'] : ['alpha'];
    expect(manual[run]).toHaveBeenCalledWith(...args);
    const mutate = await command.prepare(input);
    expect(manual[prepare]).toHaveBeenCalledWith(...args);
    expect(apply).not.toHaveBeenCalled();
    expect(await mutate()).toEqual({ issuesSynced: 1 });
    expect(apply).toHaveBeenCalledOnce();
    expect(loader.forContext).toHaveBeenCalledTimes(3);
  });
  it('PR AC-10: sync-pr stores only updated and maps the extraction follow-up', async () => {
    const { registry, manual } = build();
    const command = registry.get('vcs.sync.pr', 'rest:vcs.sync-pr');
    if (!command?.toResult || !command.afterCommit) throw new Error('Missing sync-pr hooks');
    const result = { updated: 1, skipped: 0, extractions: [{ ticket: { id: 't' } }] };
    expect(command.toResult(result)).toEqual({ updated: 1 });
    expect(command.parse({ slug: 'alpha', projectId: 'p', token: 'secret' })).toEqual({ slug: 'alpha', projectId: 'p' });
    expect(command.prepare).toBeTypeOf('function');
    expect(command.afterCommit).toBeTypeOf('function');
    await command.afterCommit({ slug: 'alpha', projectId: 'p' }, undefined, result);
    expect(manual.startPrExtractions).toHaveBeenCalledExactlyOnceWith(result);
  });
  it('AC-11: registers both exact variants', () => {
    const { registry } = build();
    expect(registry.get('vcs.connection.delete', 'rest:vcs.delete')).toBeDefined();
    expect(registry.get('vcs.connection.test', 'rest:vcs.test')).toBeDefined();
  });
  it('AC-9: executes with the parsed project id and stores the service DTO unchanged', async () => {
    const { command, service, loader } = build();
    const input = command.parse({ projectId: 'p1', encryptionKey: 'ignored', token: 'ignored' });
    expect(input).toEqual({ projectId: 'p1' });
    const output = await command.execute(input);
    expect(service.testConnection).toHaveBeenCalledExactlyOnceWith('p1');
    expect(loader.forContext).toHaveBeenCalledOnce();
    expect(command.toResult?.(output)).toBe(output);
    expect(output).toEqual({ ok: false, latencyMs: 12, error: 'Invalid token' });
  });
  it('AC-10: US-004 — the test command no longer reads the deployment encryption key', async () => {
    // The connection's credential, and any key it needs, is the resolver's business: the command never
    // reads the deployment's key, so nothing here can be unset for it.
    const { command, service } = build();
    const input = command.parse({ projectId: 'p1' });
    await expect(command.execute(input)).resolves.toEqual({ ok: false, latencyMs: 12, error: 'Invalid token' });
    expect(service.testConnection).toHaveBeenCalledExactlyOnceWith('p1');
  });
  it('deletes using parsed project id, returning null without toResult', async () => {
    const { registry, service } = build();
    const command = registry.get('vcs.connection.delete', VCS_ROUTE_VARIANTS.delete);
    if (!command) throw new Error('Missing delete command');
    expect(await command.execute(command.parse({ projectId: 'p1', extra: 1 }))).toBeNull();
    expect(service.delete).toHaveBeenCalledExactlyOnceWith('p1');
    expect(command.toResult).toBeUndefined();
    for (const value of [null, [], {}, { projectId: '' }, { projectId: 3 }]) expect(() => command.parse(value)).toThrow(ValidationAppException);
  });

  it('US-003 AC-12: registers the rotate redeem command', () => {
    const { registry } = build();

    const rotate = registry.get('vcs.webhook-secret.rotate', VCS_ROUTE_VARIANTS.rotateWebhookSecret);

    expect(VCS_ROUTE_VARIANTS.rotateWebhookSecret).toBe('rest:vcs.rotate-webhook-secret');
    expect(rotate).toMatchObject({ key: 'vcs.webhook-secret.rotate', variant: 'rest:vcs.rotate-webhook-secret', redeem: expect.any(Object) });
  });

  it('US-012: registers no legacy create or update command, and no variant for them', () => {
    const { registry } = build();

    // The keys survive — the per-repo import commands serve them — but the PAT route commands do not.
    expect(VCS_ROUTE_VARIANTS).not.toHaveProperty('create');
    expect(VCS_ROUTE_VARIANTS).not.toHaveProperty('update');
    expect(registry.get('vcs.connection.create', 'rest:vcs.create')).toBeUndefined();
    expect(registry.get('vcs.connection.update', 'rest:vcs.update')).toBeUndefined();
  });

  it('US-003 AC-7: the rotate command runs with the connection id and stores only rotated', async () => {
    const { registry, service, secret } = build();
    const command = registry.get('vcs.webhook-secret.rotate', VCS_ROUTE_VARIANTS.rotateWebhookSecret);
    if (!command) throw new Error('Missing rotate command');

    const input = command.parse({ slug: 's', projectId: 'p1', connectionId: 'c1', body: 'ignored' });
    expect(input).toEqual({ slug: 's', projectId: 'p1', connectionId: 'c1' });

    const output = await command.execute(input);
    expect(service.rotateWebhookSecret).toHaveBeenCalledExactlyOnceWith('p1', 'c1');
    expect(output).toEqual({ webhookSecret: secret });
    expect(command.toResult?.(output)).toEqual({ rotated: true });
  });

  it('US-003: the rotate command refuses an input without a connection id', () => {
    const { registry } = build();
    const command = registry.get('vcs.webhook-secret.rotate', VCS_ROUTE_VARIANTS.rotateWebhookSecret);
    if (!command) throw new Error('Missing rotate command');

    for (const value of [null, [], {}, { slug: 's', projectId: 'p1' }, { slug: 's', projectId: 'p1', connectionId: '' }]) {
      expect(() => command.parse(value)).toThrow(ValidationAppException);
    }
  });

  it('US-006: registers the per-repo create variant, without a redeem', () => {
    const { registry } = build();

    const command = registry.get('vcs.connection.create', VCS_ROUTE_VARIANTS.repoImportCreate);

    expect(VCS_ROUTE_VARIANTS.repoImportCreate).toBe('rest:vcs.repo-import.create');
    expect(command).toMatchObject({ key: 'vcs.connection.create', variant: 'rest:vcs.repo-import.create' });
    // A repo-bound record names no token, so an approved request executes the command instead of
    // releasing it to a redemption.
    expect(command?.redeem).toBeUndefined();
  });

  it('US-006: the per-repo create runs the repo-import service with the parsed settings', async () => {
    const { registry, repoImports } = build();
    const command = registry.get('vcs.connection.create', VCS_ROUTE_VARIANTS.repoImportCreate);
    if (!command) throw new Error('Missing repo-import create command');

    const input = command.parse({
      slug: 's', projectId: 'p1', repoId: 'repo1',
      settings: { syncMode: 'off', pollingIntervalMs: 60000, allowedAuthors: ['alice'], token: 'discard' },
    });

    // `whitelist` drops the field the DTO does not declare.
    expect(input).toEqual({
      slug: 's', projectId: 'p1', repoId: 'repo1',
      settings: { syncMode: 'off', pollingIntervalMs: 60000, allowedAuthors: ['alice'] },
    });
    expect(await command.execute(input)).toEqual({ id: 'ri1', fleetRepoId: 'repo1' });
    expect(repoImports.create).toHaveBeenCalledExactlyOnceWith('p1', 'repo1', (input as { settings: unknown }).settings);
  });

  it('US-006: an empty body parses as empty settings, and an out-of-bounds one is refused', () => {
    const { registry } = build();
    const command = registry.get('vcs.connection.create', VCS_ROUTE_VARIANTS.repoImportCreate);
    if (!command) throw new Error('Missing repo-import create command');

    expect(command.parse({ slug: 's', projectId: 'p1', repoId: 'repo1' })).toEqual({
      slug: 's', projectId: 'p1', repoId: 'repo1', settings: {},
    });
    for (const settings of [{ syncMode: 'webhook' }, { pollingIntervalMs: 59999 }, { pollingIntervalMs: 86400001 }]) {
      expect(() => command.parse({ slug: 's', projectId: 'p1', repoId: 'repo1', settings })).toThrow(ValidationAppException);
    }
    for (const value of [null, {}, { slug: 's', projectId: 'p1' }]) {
      expect(() => command.parse(value)).toThrow(ValidationAppException);
    }
  });

  it('US-007: registers the per-repo update and delete variants beside the legacy delete, without a redeem', () => {
    const { registry } = build();

    const update = registry.get('vcs.connection.update', VCS_ROUTE_VARIANTS.repoImportUpdate);
    const remove = registry.get('vcs.connection.delete', VCS_ROUTE_VARIANTS.repoImportDelete);

    expect(VCS_ROUTE_VARIANTS.repoImportUpdate).toBe('rest:vcs.repo-import.update');
    expect(VCS_ROUTE_VARIANTS.repoImportDelete).toBe('rest:vcs.repo-import.delete');
    expect(update).toMatchObject({ key: 'vcs.connection.update', variant: 'rest:vcs.repo-import.update' });
    expect(remove).toMatchObject({ key: 'vcs.connection.delete', variant: 'rest:vcs.repo-import.delete' });
    // Neither carries a secret, so an approved request executes the command itself.
    expect(update?.redeem).toBeUndefined();
    expect(remove?.redeem).toBeUndefined();
    // The legacy delete stays registered; the legacy update does not (US-012 removed it).
    expect(registry.get('vcs.connection.delete', VCS_ROUTE_VARIANTS.delete)).toBeDefined();
    expect(registry.get('vcs.connection.update', 'rest:vcs.update')).toBeUndefined();
  });

  it('US-007: the per-repo update runs with the pinned record and the parsed settings', async () => {
    const { registry, repoImports } = build();
    const command = registry.get('vcs.connection.update', VCS_ROUTE_VARIANTS.repoImportUpdate);
    if (!command) throw new Error('Missing repo-import update command');

    const input = command.parse({
      slug: 's', projectId: 'p1', repoId: 'repo1', connectionId: 'ri1',
      settings: { allowedAuthors: ['alice'], token: 'discard' },
    });

    expect(input).toEqual({
      slug: 's', projectId: 'p1', repoId: 'repo1', connectionId: 'ri1', settings: { allowedAuthors: ['alice'] },
    });
    expect(await command.execute(input)).toEqual({ id: 'ri1', fleetRepoId: 'repo1', syncMode: 'off' });
    expect(repoImports.update).toHaveBeenCalledExactlyOnceWith('p1', 'repo1', (input as { settings: unknown }).settings, 'ri1');
  });

  it('US-007: the per-repo delete runs with the pinned record and returns null', async () => {
    const { registry, repoImports } = build();
    const command = registry.get('vcs.connection.delete', VCS_ROUTE_VARIANTS.repoImportDelete);
    if (!command) throw new Error('Missing repo-import delete command');

    const input = command.parse({ slug: 's', projectId: 'p1', repoId: 'repo1', connectionId: 'ri1', body: 'ignored' });

    expect(input).toEqual({ slug: 's', projectId: 'p1', repoId: 'repo1', connectionId: 'ri1' });
    expect(await command.execute(input)).toBeNull();
    expect(repoImports.delete).toHaveBeenCalledExactlyOnceWith('p1', 'repo1', 'ri1');
    expect(command.toResult).toBeUndefined();
  });

  it('US-007: both per-repo commands refuse an input without a pinned record or repo', () => {
    const { registry } = build();

    for (const variant of [VCS_ROUTE_VARIANTS.repoImportUpdate, VCS_ROUTE_VARIANTS.repoImportDelete]) {
      const key = variant === VCS_ROUTE_VARIANTS.repoImportUpdate ? 'vcs.connection.update' : 'vcs.connection.delete';
      const command = registry.get(key, variant);
      if (!command) throw new Error(`Missing repo-import command ${variant}`);
      for (const value of [
        null, [], {}, { slug: 's', projectId: 'p1', repoId: 'repo1' },
        { slug: 's', projectId: 'p1', repoId: 'repo1', connectionId: '' },
      ]) {
        expect(() => command.parse(value)).toThrow(ValidationAppException);
      }
    }
  });

  it('US-007: an out-of-bounds patch body is refused before it reaches the service', () => {
    const { registry, repoImports } = build();
    const command = registry.get('vcs.connection.update', VCS_ROUTE_VARIANTS.repoImportUpdate);
    if (!command) throw new Error('Missing repo-import update command');

    for (const settings of [{ syncMode: 'webhook' }, { pollingIntervalMs: 59999 }, { pollingIntervalMs: 86400001 }]) {
      expect(() => command.parse({
        slug: 's', projectId: 'p1', repoId: 'repo1', connectionId: 'ri1', settings,
      })).toThrow(ValidationAppException);
    }
    expect(repoImports.update).not.toHaveBeenCalled();
  });

  it('US-008: registers the per-repo sync variant beside the legacy sync-all, without a redeem', () => {
    const { registry } = build();

    const sync = registry.get('vcs.sync.all', VCS_ROUTE_VARIANTS.repoImportSync);

    expect(VCS_ROUTE_VARIANTS.repoImportSync).toBe('rest:vcs.repo-import.sync');
    expect(sync).toMatchObject({ key: 'vcs.sync.all', variant: 'rest:vcs.repo-import.sync', prepare: expect.any(Function) });
    // The command carries no secret, so an approved request executes it instead of releasing it.
    expect(sync?.redeem).toBeUndefined();
    // The legacy project-scoped sync keeps its own command.
    expect(registry.get('vcs.sync.all', VCS_ROUTE_VARIANTS.syncAll)).toBeDefined();
  });

  it('US-008: the per-repo sync runs with the pinned record, and prepares the deferred import with it', async () => {
    const { registry, manual, apply, loader } = build();
    const command = registry.get('vcs.sync.all', VCS_ROUTE_VARIANTS.repoImportSync);
    if (!command?.prepare) throw new Error('Missing repo-import sync command');

    const input = command.parse({
      slug: 's', projectId: 'p1', repoId: 'repo1', connectionId: 'ri1', body: 'ignored',
    });
    expect(input).toEqual({ slug: 's', projectId: 'p1', repoId: 'repo1', connectionId: 'ri1' });

    const result = await command.execute(input);
    expect(manual.syncAllForRepo).toHaveBeenCalledExactlyOnceWith('s', 'repo1', 'ri1');
    expect(command.toResult?.(result)).toBe(result);

    const mutate = await command.prepare(input);
    expect(manual.prepareSyncAllForRepo).toHaveBeenCalledExactlyOnceWith('s', 'repo1', 'ri1');
    expect(apply).not.toHaveBeenCalled();
    expect(await mutate()).toEqual({ issuesSynced: 1 });
    expect(apply).toHaveBeenCalledOnce();
    expect(loader.forContext).toHaveBeenCalledTimes(3);
  });

  it('US-008: the per-repo sync refuses an input without a pinned record or repo', () => {
    const { registry } = build();
    const command = registry.get('vcs.sync.all', VCS_ROUTE_VARIANTS.repoImportSync);
    if (!command) throw new Error('Missing repo-import sync command');

    for (const value of [
      null, [], {}, { slug: 's', projectId: 'p1' }, { slug: 's', projectId: 'p1', repoId: 'repo1' },
      { slug: 's', projectId: 'p1', repoId: 'repo1', connectionId: '' },
    ]) {
      expect(() => command.parse(value)).toThrow(ValidationAppException);
    }
  });
});
