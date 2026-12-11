import type { VcsManualSync } from './vcs-manual-sync.service';
import { ValidationAppException } from '@nathapp/nestjs-common';
import { ApprovalCommandRegistry } from '../approvals/approval-command.registry';
import type { ActorPrincipalLoader } from '../auth/principal/actor-principal.loader';
import type { IVcsConfig } from '../config/vcs.config';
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
      create: vi.fn().mockResolvedValue({ id: 'c1', repoName: 'r', webhookSecret: secret }),
      update: vi.fn().mockResolvedValue({ id: 'c1', syncMode: 'polling' }),
      rotateWebhookSecret: vi.fn().mockResolvedValue({ webhookSecret: secret }),
    };
    const repoImports = {
      create: vi.fn().mockResolvedValue({ id: 'ri1', fleetRepoId: 'repo1' }),
      update: vi.fn().mockResolvedValue({ id: 'ri1', fleetRepoId: 'repo1', syncMode: 'off' }),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const config: IVcsConfig = { encryptionKey: 'k1', defaultPollingIntervalMs: 300000, githubApiUrl: '', gitlabApiUrl: '' };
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
      config,
      manual as unknown as VcsManualSync,
      repoImports as unknown as VcsRepoImportService,
    ).onModuleInit();
    const command = registry.get('vcs.connection.test', VCS_ROUTE_VARIANTS.test);
    if (!command) throw new Error('Missing test command');
    return { registry, service, repoImports, config, loader, command, manual, apply, secret };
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
  it('AC-8: registers the create redeem command and redacts its token', () => {
    const { registry } = build();
    const command = registry.get('vcs.connection.create', VCS_ROUTE_VARIANTS.create);
    if (command?.redeem?.redact === undefined) throw new Error('Missing create redeem command');
    expect(VCS_ROUTE_VARIANTS.create).toBe('rest:vcs.create');
    expect(command.key).toBe('vcs.connection.create');
    const connection = { provider: 'github', repoOwner: 'o', repoName: 'r', token: 't' };
    expect(command.redeem.redact({ slug: 's', projectId: 'p1', connection })).toEqual({
      slug: 's', projectId: 'p1', connection: { ...connection, token: '<redacted>' },
    });
  });
  it('AC-8: the create command runs the service with the runtime key and drops the webhook secret', async () => {
    const { registry, service, config, secret } = build();
    const command = registry.get('vcs.connection.create', VCS_ROUTE_VARIANTS.create);
    if (!command) throw new Error('Missing create command');
    const input = command.parse({
      slug: 's', projectId: 'p1',
      connection: { provider: 'github', repoOwner: 'o', repoName: 'r', token: 't' },
    });
    expect(input).toEqual({ slug: 's', projectId: 'p1', connection: { provider: 'github', repoOwner: 'o', repoName: 'r', token: 't' } });
    const output = await command.execute(input);
    expect(service.create).toHaveBeenCalledExactlyOnceWith('p1', 'k1', input.connection);
    expect(output).toEqual({ id: 'c1', repoName: 'r', webhookSecret: secret });
    expect(command.toResult?.(output)).toEqual({ id: 'c1', repoName: 'r' });
    config.encryptionKey = 'k2';
    await command.execute(input);
    expect(service.create).toHaveBeenLastCalledWith('p1', 'k2', input.connection);
  });
  it('AC-9: the create command refuses a missing encryption key without calling the service', async () => {
    const { registry, service, config } = build();
    const command = registry.get('vcs.connection.create', VCS_ROUTE_VARIANTS.create);
    if (!command) throw new Error('Missing create command');
    const input = command.parse({
      slug: 's', projectId: 'p1',
      connection: { provider: 'github', repoOwner: 'o', repoName: 'r', token: 't' },
    });
    config.encryptionKey = null;
    await expect(command.execute(input)).rejects.toMatchObject({ prefix: 'vcs' });
    await expect(command.execute(input)).rejects.toThrow(ValidationAppException);
    expect(service.create).not.toHaveBeenCalled();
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
    // The connection's credential, and any key it needs, is the resolver's business: without a configured
    // key the command still reaches the service, which answers the record's own refusal.
    const { command, config, service } = build();
    const input = command.parse({ projectId: 'p1' });
    config.encryptionKey = null;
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

  it('US-003 AC-12: registers the update and rotate redeem commands', () => {
    const { registry } = build();

    const update = registry.get('vcs.connection.update', VCS_ROUTE_VARIANTS.update);
    const rotate = registry.get('vcs.webhook-secret.rotate', VCS_ROUTE_VARIANTS.rotateWebhookSecret);

    expect(VCS_ROUTE_VARIANTS.update).toBe('rest:vcs.update');
    expect(VCS_ROUTE_VARIANTS.rotateWebhookSecret).toBe('rest:vcs.rotate-webhook-secret');
    expect(update).toMatchObject({ key: 'vcs.connection.update', variant: 'rest:vcs.update', redeem: expect.any(Object) });
    expect(rotate).toMatchObject({ key: 'vcs.webhook-secret.rotate', variant: 'rest:vcs.rotate-webhook-secret', redeem: expect.any(Object) });
  });

  it('US-003 AC-12: the update redaction keeps a token-less patch as it is, without adding a key', () => {
    const { registry } = build();
    const command = registry.get('vcs.connection.update', VCS_ROUTE_VARIANTS.update);
    if (command?.redeem?.redact === undefined) throw new Error('Missing update redeem command');

    const parsed = command.parse({ slug: 's', projectId: 'p1', connectionId: 'c1', patch: { syncMode: 'off' } });
    const stored = command.redeem.redact(parsed) as { patch: Record<string, unknown> };

    expect(stored).toEqual({ slug: 's', projectId: 'p1', connectionId: 'c1', patch: { syncMode: 'off' } });
    expect(Object.hasOwn(stored.patch, 'token')).toBe(false);
  });

  it('US-003: the update redaction replaces a sent token and the command runs with the connection id', async () => {
    const { registry, service, config } = build();
    const command = registry.get('vcs.connection.update', VCS_ROUTE_VARIANTS.update);
    if (command?.redeem?.redact === undefined) throw new Error('Missing update redeem command');

    const input = command.parse({
      slug: 's', projectId: 'p1', connectionId: 'c1', patch: { token: 'tok-new', syncMode: 'polling' },
    });
    expect(input).toEqual({ slug: 's', projectId: 'p1', connectionId: 'c1', patch: { token: 'tok-new', syncMode: 'polling' } });
    expect(command.redeem.redact(input)).toEqual({
      slug: 's', projectId: 'p1', connectionId: 'c1', patch: { token: '<redacted>', syncMode: 'polling' },
    });

    const output = await command.execute(input);
    expect(service.update).toHaveBeenCalledExactlyOnceWith('p1', 'k1', input.patch, 'c1');
    expect(output).toEqual({ id: 'c1', syncMode: 'polling' });
    config.encryptionKey = 'k2';
    await command.execute(input);
    expect(service.update).toHaveBeenLastCalledWith('p1', 'k2', input.patch, 'c1');
  });

  it('US-003 AC-14: the update result drops the generated webhook secret, the call keeps it', async () => {
    const { registry, service, secret } = build();
    const command = registry.get('vcs.connection.update', VCS_ROUTE_VARIANTS.update);
    if (!command) throw new Error('Missing update command');
    service.update.mockResolvedValue({ id: 'c1', syncMode: 'webhook', webhookSecret: secret });

    const output = await command.execute(command.parse({ slug: 's', projectId: 'p1', connectionId: 'c1', patch: {} }));

    expect(output).toEqual({ id: 'c1', syncMode: 'webhook', webhookSecret: secret });
    expect(command.toResult?.(output)).toEqual({ id: 'c1', syncMode: 'webhook' });
  });

  it('US-003: the update command refuses a missing encryption key without calling the service', async () => {
    const { registry, service, config } = build();
    const command = registry.get('vcs.connection.update', VCS_ROUTE_VARIANTS.update);
    if (!command) throw new Error('Missing update command');
    const input = command.parse({ slug: 's', projectId: 'p1', connectionId: 'c1', patch: {} });
    config.encryptionKey = null;

    await expect(command.execute(input)).rejects.toMatchObject({ prefix: 'vcs' });
    expect(service.update).not.toHaveBeenCalled();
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

  it('US-006: registers the per-repo create variant beside the legacy create, without a redeem', () => {
    const { registry } = build();

    const command = registry.get('vcs.connection.create', VCS_ROUTE_VARIANTS.repoImportCreate);

    expect(VCS_ROUTE_VARIANTS.repoImportCreate).toBe('rest:vcs.repo-import.create');
    expect(command).toMatchObject({ key: 'vcs.connection.create', variant: 'rest:vcs.repo-import.create' });
    expect(command?.redeem).toBeUndefined();
    // The legacy create keeps its own command, so a per-repo request never runs the token write.
    expect(registry.get('vcs.connection.create', VCS_ROUTE_VARIANTS.create)).toBeDefined();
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
    expect(repoImports.create).toHaveBeenCalledExactlyOnceWith('p1', 'repo1', input.settings);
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

  it('US-007: registers the per-repo update and delete variants beside the legacy ones, without a redeem', () => {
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
    // The legacy commands stay registered.
    expect(registry.get('vcs.connection.update', VCS_ROUTE_VARIANTS.update)).toBeDefined();
    expect(registry.get('vcs.connection.delete', VCS_ROUTE_VARIANTS.delete)).toBeDefined();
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
    expect(repoImports.update).toHaveBeenCalledExactlyOnceWith('p1', 'repo1', input.settings, 'ri1');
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
