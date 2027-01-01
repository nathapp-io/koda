import { ValidationAppException } from '@nathapp/nestjs-common';
import { REDACTED_SECRET } from '../../approvals/route/redact-secret';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import type { ActorPrincipalLoader } from '../../auth/principal/actor-principal.loader';
import type { FleetReposService } from './fleet-repos.service';
import type { FleetReviewSettingsService } from './fleet-review-settings.service';
import { FleetRepoRouteCommands, FLEET_REPO_ROUTE_VARIANTS } from './fleet-repo-route.commands';

describe('FleetRepoRouteCommands', () => {
  const body = { projectSlug: 'web', provider: 'github', owner: 'acme', name: 'app' };
  /** The auto-review route's `{ id, patch }` frozen input (US-003). */
  const patch = { enabled: true };
  /** The fix-checks route's `{ id, patch }` frozen input (US-001). */
  const fixPatch = { trustDetectedChecks: true };
  /** The fix-unprotected route's `{ id, patch }` frozen input. */
  const unprotectedPatch = { allowUnprotected: true };
  /** The mission-merge route's `{ id, patch }` frozen input (missions merge US-002). */
  const missionMergePatch = { enabled: true };
  /** The ci-rerun route's `{ id, patch }` frozen input (operator-ci-rerun US-002). */
  const ciRerunPatch = { enabled: true };
  /** The release-watch route's `{ id, patch }` frozen input (operator-release-watch US-003). */
  const releaseWatchPatch = { enabled: true, days: 14 };
  /** The comment-commands route's `{ id, patch }` frozen input (US-002). */
  const commentCommandsPatch = { enabled: true };
  /** The rule-override set route's `{ id, body }` frozen input (US-007). */
  const ruleBody = { rules: [{ path: 'api.md', content: 'answer with the summary' }], rulesMode: 'merge' };
  /** The GitLab credential rotation route's `{ id, patch }` frozen input (US-005). */
  const credentialsPatch = { writeToken: 'glpat-write' };
  /** The instance review-settings route's `{ settings }` frozen input (US-002). */
  const settingsPatch = { trigger: 'instant' as const, intervalMinutes: 30 };
  /** The webhook secret route's answer (US-006): the one place the plaintext secret exists. */
  const secretResult = { url: 'https://hooks.example/api/fleet/webhooks/gitlab/r1', secret: 's'.repeat(43) };
  function build() {
    const registry = new ApprovalCommandRegistry();
    const result = { id: 'r1', repoId: 'r1', reachable: true };
    const repos = {
      create: vi.fn().mockResolvedValue(result),
      remove: vi.fn(),
      check: vi.fn().mockResolvedValue(result),
      configureAutoReview: vi.fn().mockResolvedValue(result),
      configureFixChecks: vi.fn().mockResolvedValue(result),
      configureFixUnprotected: vi.fn().mockResolvedValue(result),
      // missions merge US-002: the per-repo mission-merge switch.
      configureMissionMerge: vi.fn().mockResolvedValue(result),
      // operator-ci-rerun US-002: the per-repo automatic CI rerun switch.
      configureCiRerun: vi.fn().mockResolvedValue(result),
      // operator-release-watch US-003: the per-repo release-watch switch and its days.
      configureReleaseWatch: vi.fn().mockResolvedValue(result),
      // B5: the switch's permission probe, outside the approval transaction.
      prepareCiRerun: vi.fn().mockResolvedValue(async () => result),
      // US-002: the per-repo comment-command switch.
      configureCommentCommands: vi.fn().mockResolvedValue(result),
      setRuleOverride: vi.fn().mockResolvedValue(result),
      clearRuleOverride: vi.fn().mockResolvedValue(result),
      rotateGitlabCredentials: vi.fn().mockResolvedValue(result),
      prepareRotateGitlabCredentials: vi.fn().mockResolvedValue(async () => result),
      // US-006: the webhook secret the redeemable route answers.
      regenerateGitlabWebhookSecret: vi.fn().mockResolvedValue(secretResult),
    };
    const settings = { update: vi.fn().mockResolvedValue(result) };
    const loader = { forContext: vi.fn().mockResolvedValue({ id: 'a1' }) };
    new FleetRepoRouteCommands(
      registry, repos as unknown as FleetReposService, loader as unknown as ActorPrincipalLoader,
      settings as unknown as FleetReviewSettingsService,
    ).onModuleInit();
    return { registry, repos, settings, loader, result };
  }

  /**
   * One row per registered route: the variant it freezes, the key it asks under, the raw input it
   * accepts (with the property a body must not smuggle through) and the input it must parse to.
   */
  const cases = [
    { action: 'create', key: 'fleet.repo.create', variant: 'rest:fleet-repos.create', raw: { ...body, extra: 1 }, parsed: body },
    { action: 'delete', key: 'fleet.repo.delete', variant: 'rest:fleet-repos.delete', raw: { id: 'r1' }, parsed: { id: 'r1' } },
    { action: 'check', key: 'fleet.repo.check', variant: 'rest:fleet-repos.check', raw: { id: 'r1' }, parsed: { id: 'r1' } },
    {
      action: 'autoReview', key: 'fleet.repo.review.configure', variant: 'rest:fleet-repos.auto-review',
      raw: { id: 'r1', patch: { ...patch, extra: 1 } }, parsed: { id: 'r1', patch },
    },
    {
      action: 'fixChecks', key: 'fleet.repo.review.configure', variant: 'rest:fleet-repos.fix-checks',
      raw: { id: 'r1', patch: { ...fixPatch, extra: 1 } }, parsed: { id: 'r1', patch: fixPatch },
    },
    {
      action: 'fixUnprotected', key: 'fleet.repo.fix.unprotected', variant: 'rest:fleet-repos.fix-unprotected',
      raw: { id: 'r1', patch: { ...unprotectedPatch, extra: 1 } }, parsed: { id: 'r1', patch: unprotectedPatch },
    },
    // missions merge US-002: the per-repo mission-merge switch, under its own critical key.
    {
      action: 'missionMerge', key: 'fleet.repo.mission.merge', variant: 'rest:fleet-repos.mission-merge',
      raw: { id: 'r1', patch: { ...missionMergePatch, extra: 1 } }, parsed: { id: 'r1', patch: missionMergePatch },
    },
    // operator-ci-rerun US-002: the per-repo automatic CI rerun switch, under its own critical key.
    {
      action: 'ciRerun', key: 'fleet.repo.ci.rerun', variant: 'rest:fleet-repos.ci-rerun',
      raw: { id: 'r1', patch: { ...ciRerunPatch, extra: 1 } }, parsed: { id: 'r1', patch: ciRerunPatch },
    },
    // operator-release-watch US-003: the per-repo release-watch switch and the days it waits.
    {
      action: 'releaseWatch', key: 'fleet.repo.release.watch', variant: 'rest:fleet-repos.release-watch',
      raw: { id: 'r1', patch: { ...releaseWatchPatch, extra: 1 } }, parsed: { id: 'r1', patch: releaseWatchPatch },
    },
    // US-002: the per-repo comment-command switch, its own variant of the review key.
    {
      action: 'commentCommands', key: 'fleet.repo.review.configure', variant: 'rest:fleet-repos.comment-commands',
      raw: { id: 'r1', patch: { ...commentCommandsPatch, extra: 1 } }, parsed: { id: 'r1', patch: commentCommandsPatch },
    },
    {
      action: 'ruleOverrideSet', key: 'fleet.repo.rules.configure', variant: 'rest:fleet-repos.rule-override.set',
      raw: { id: 'r1', body: ruleBody }, parsed: { id: 'r1', body: ruleBody },
    },
    {
      action: 'ruleOverrideClear', key: 'fleet.repo.rules.configure', variant: 'rest:fleet-repos.rule-override.clear',
      raw: { id: 'r1' }, parsed: { id: 'r1' },
    },
    {
      action: 'gitlabCredentials', key: 'fleet.repo.credentials.update', variant: 'rest:fleet-repos.gitlab-credentials',
      raw: { id: 'r1', patch: { ...credentialsPatch, extra: 1 } }, parsed: { id: 'r1', patch: credentialsPatch },
    },
    {
      action: 'reviewSettings', key: 'fleet.repo.review.configure', variant: 'rest:fleet-repos.review-settings',
      raw: { settings: { ...settingsPatch, extra: 1 } }, parsed: { settings: settingsPatch },
    },
    // US-006: the webhook secret has no body — the frozen input is the repo id, and the answer is the
    // one the redemption produces rather than one the request stored.
    {
      action: 'gitlabWebhookSecret', key: 'fleet.repo.credentials.update', variant: 'rest:fleet-repos.gitlab-webhook-secret',
      raw: { id: 'r1' }, parsed: { id: 'r1' },
    },
  ] as const;
  /** Inputs every variant must refuse: no object, no id, an empty id, a non-string id. */
  const invalidFor = (action: string) => [
    null, [], {}, { id: '' }, { id: 7 },
    ...(action === 'autoReview' ? [{ id: 'r1' }, { id: 'r1', patch: { enabled: 'yes' } }] : []),
    ...(action === 'fixChecks' ? [{ id: 'r1' }, { id: 'r1', patch: { trustDetectedChecks: 'yes' } }] : []),
    ...(action === 'fixUnprotected' ? [{ id: 'r1' }, { id: 'r1', patch: { allowUnprotected: 'yes' } }] : []),
    ...(action === 'missionMerge' ? [{ id: 'r1' }, { id: 'r1', patch: { enabled: 'yes' } }] : []),
    ...(action === 'ciRerun' ? [{ id: 'r1' }, { id: 'r1', patch: { enabled: 'yes' } }] : []),
    ...(action === 'releaseWatch'
      ? [{ id: 'r1' }, { id: 'r1', patch: { enabled: 'yes' } }, { id: 'r1', patch: { enabled: true, days: 0 } },
        { id: 'r1', patch: { enabled: true, days: 1.5 } }]
      : []),
    ...(action === 'commentCommands' ? [{ id: 'r1' }, { id: 'r1', patch: { enabled: 'yes' } }] : []),
    ...(action === 'ruleOverrideSet' ? [{ id: 'r1' }, { id: 'r1', body: { rules: 'nope' } }] : []),
    ...(action === 'gitlabCredentials' ? [{ id: 'r1', patch: { writeToken: 5 } }, { id: 'r1', patch: { confirmBotAccount: 'yes' } }] : []),
    ...(action === 'reviewSettings'
      ? [{ settings: { trigger: 'sometimes' } }, { settings: { intervalMinutes: 0 } }, { settings: { intervalMinutes: '30' } }]
      : []),
  ];

  it('AC-12: registers the fifteen matching variants', () => {
    const { registry } = build();
    expect(Object.values(FLEET_REPO_ROUTE_VARIANTS)).toHaveLength(15);
    for (const { action, key, variant } of cases) {
      expect(registry.get(key, FLEET_REPO_ROUTE_VARIANTS[action])).toMatchObject({ key, variant });
    }
  });

  /**
   * US-004 AC-14: the GitLab create carries the two tokens, so the command redacts them: neither
   * the approval request row nor the hash a redemption compares against ever holds a token.
   */
  it('AC-14: the create command redacts the two tokens and leaves every other field unchanged', () => {
    const { registry } = build();
    const command = registry.get('fleet.repo.create', FLEET_REPO_ROUTE_VARIANTS.create);
    const input = {
      projectSlug: 'web', provider: 'gitlab', owner: 'acme', name: 'app',
      host: 'https://gitlab.example.com', readToken: 'glpat-read', writeToken: 'glpat-write', confirmBotAccount: true,
    };
    expect(command?.redeem?.redact?.(input)).toEqual({
      ...input, readToken: REDACTED_SECRET, writeToken: REDACTED_SECRET,
    });
  });

  it('AC-14: a body without a token has nothing to redact', () => {
    const { registry } = build();
    const command = registry.get('fleet.repo.create', FLEET_REPO_ROUTE_VARIANTS.create);
    const input = { projectSlug: 'web', provider: 'gitlab', owner: 'acme', name: 'app' };
    expect(command?.redeem?.redact?.(input)).toEqual(input);
  });

  /**
   * US-004: the engine's redeem mode is command-wide, and a redeem command never runs when its
   * request is approved — it waits for the requester to redeem it. The create body carries a token
   * only when it names a GitLab repo, so the command redeems only when its redaction removed one:
   * a GitHub body keeps the ordinary flow, and an approved request registers the repo as before.
   */
  it('US-004: the create command redeems only when its redaction removed a token', () => {
    const { registry } = build();
    const command = registry.get('fleet.repo.create', FLEET_REPO_ROUTE_VARIANTS.create);
    expect(command?.redeem?.onlyWhenRedacted).toBe(true);
  });

  /**
   * US-005 AC-10: the rotation carries a token, so its command redacts it: neither the approval
   * request row nor the hash a redemption compares against ever holds a token. A token the body
   * does not carry stays absent — the redaction adds no key for it.
   */
  it('AC-10: the rotation command redacts every token it carries and leaves an absent token absent', () => {
    const { registry } = build();
    const command = registry.get('fleet.repo.credentials.update', FLEET_REPO_ROUTE_VARIANTS.gitlabCredentials);

    expect(command?.redeem?.redact?.({ id: 'r1', patch: { writeToken: 'glpat-write', readToken: 'glpat-read' } }))
      .toStrictEqual({ id: 'r1', patch: { writeToken: REDACTED_SECRET, readToken: REDACTED_SECRET } });

    const writeOnly = command?.redeem?.redact?.({ id: 'r1', patch: { writeToken: 'glpat-write' } });
    expect(writeOnly).toStrictEqual({ id: 'r1', patch: { writeToken: REDACTED_SECRET } });
    expect(Object.keys((writeOnly as { patch: Record<string, unknown> }).patch)).toEqual(['writeToken']);
  });

  it('AC-6: the rotation verifies in prepare and writes in the returned callback', async () => {
    const { registry, repos, result } = build();
    const command = registry.get('fleet.repo.credentials.update', FLEET_REPO_ROUTE_VARIANTS.gitlabCredentials);

    const mutate = await command?.prepare?.({ id: 'r1', patch: credentialsPatch });

    expect(repos.prepareRotateGitlabCredentials).toHaveBeenCalledExactlyOnceWith('r1', credentialsPatch);
    expect(repos.rotateGitlabCredentials).not.toHaveBeenCalled();
    await expect(mutate?.()).resolves.toBe(result);
  });

  /** B5: the CI rerun switch probes the App in prepare and writes in the returned callback. */
  it('B5: the CI rerun switch verifies in prepare and writes in the returned callback', async () => {
    const { registry, repos, result } = build();
    const command = registry.get('fleet.repo.ci.rerun', FLEET_REPO_ROUTE_VARIANTS.ciRerun);

    const mutate = await command?.prepare?.({ id: 'r1', patch: ciRerunPatch });

    expect(repos.prepareCiRerun).toHaveBeenCalledExactlyOnceWith({ id: 'a1' }, 'r1', ciRerunPatch);
    expect(repos.configureCiRerun).not.toHaveBeenCalled();
    await expect(mutate?.()).resolves.toBe(result);
  });

  /**
   * US-006: the webhook secret route has no secret in its request, so it declares an empty `redeem`
   * and no `toResult`. An approval therefore only releases the request: approving runs nothing, the
   * requester's redemption produces the secret, and the stored request keeps a null result.
   */
  it('US-006: the webhook secret command redeems with no redaction and projects no result', () => {
    const { registry } = build();
    const command = registry.get('fleet.repo.credentials.update', FLEET_REPO_ROUTE_VARIANTS.gitlabWebhookSecret);

    expect(command?.redeem).toEqual({});
    expect(command?.redeem?.redact).toBeUndefined();
    expect(command?.toResult).toBeUndefined();
  });

  it('AC-10: the rotation command keeps the fields that are not tokens', () => {
    const { registry } = build();
    const command = registry.get('fleet.repo.credentials.update', FLEET_REPO_ROUTE_VARIANTS.gitlabCredentials);

    expect(command?.redeem?.redact?.({ id: 'r1', patch: { writeToken: 'glpat-write', confirmBotAccount: true } }))
      .toStrictEqual({ id: 'r1', patch: { writeToken: REDACTED_SECRET, confirmBotAccount: true } });
  });

  for (const { action, key, raw, parsed } of cases) {
    it(`${action}: parses, reloads actor, executes and projects the service result`, async () => {
      const { registry, repos, settings, loader, result } = build();
      const command = registry.get(key, FLEET_REPO_ROUTE_VARIANTS[action]);
      if (!command) throw new Error('Missing route command');
      expect(command.parse(raw)).toEqual(parsed);
      expect(command.parse(parsed)).toEqual(parsed);
      const out = await command.execute(parsed);
      expect(loader.forContext).toHaveBeenCalledOnce();
      if (action === 'create') expect(repos.create).toHaveBeenCalledExactlyOnceWith('a1', body);
      if (action === 'check') expect(repos.check).toHaveBeenCalledExactlyOnceWith('r1');
      if (action === 'autoReview') expect(repos.configureAutoReview).toHaveBeenCalledExactlyOnceWith({ id: 'a1' }, 'r1', patch);
      if (action === 'fixChecks') expect(repos.configureFixChecks).toHaveBeenCalledExactlyOnceWith({ id: 'a1' }, 'r1', fixPatch);
      if (action === 'fixUnprotected') expect(repos.configureFixUnprotected).toHaveBeenCalledExactlyOnceWith({ id: 'a1' }, 'r1', unprotectedPatch);
      if (action === 'missionMerge') expect(repos.configureMissionMerge).toHaveBeenCalledExactlyOnceWith({ id: 'a1' }, 'r1', missionMergePatch);
      if (action === 'ciRerun') expect(repos.configureCiRerun).toHaveBeenCalledExactlyOnceWith({ id: 'a1' }, 'r1', ciRerunPatch);
      if (action === 'releaseWatch') expect(repos.configureReleaseWatch).toHaveBeenCalledExactlyOnceWith({ id: 'a1' }, 'r1', releaseWatchPatch);
      if (action === 'commentCommands') expect(repos.configureCommentCommands).toHaveBeenCalledExactlyOnceWith({ id: 'a1' }, 'r1', commentCommandsPatch);
      if (action === 'ruleOverrideSet') expect(repos.setRuleOverride).toHaveBeenCalledExactlyOnceWith({ id: 'a1' }, 'r1', ruleBody);
      if (action === 'ruleOverrideClear') expect(repos.clearRuleOverride).toHaveBeenCalledExactlyOnceWith({ id: 'a1' }, 'r1');
      if (action === 'gitlabCredentials') expect(repos.rotateGitlabCredentials).toHaveBeenCalledExactlyOnceWith('r1', credentialsPatch);
      if (action === 'reviewSettings') expect(settings.update).toHaveBeenCalledExactlyOnceWith({ id: 'a1' }, settingsPatch);
      if (action === 'gitlabWebhookSecret') expect(repos.regenerateGitlabWebhookSecret).toHaveBeenCalledExactlyOnceWith('r1');
      if (action === 'delete') {
        expect(repos.remove).toHaveBeenCalledExactlyOnceWith('a1', 'r1');
        expect(out).toBeNull();
        expect(command.toResult).toBeUndefined();
      } else if (action === 'gitlabWebhookSecret') {
        // The redemption's answer is the command's own result: the request stored none of it.
        expect(out).toBe(secretResult);
        expect(command.toResult).toBeUndefined();
      } else {
        expect(out).toBe(result);
        expect(command.toResult?.(out)).toBe(result);
      }
      for (const invalid of invalidFor(action)) expect(() => command.parse(invalid)).toThrow(ValidationAppException);
    });
  }
});
