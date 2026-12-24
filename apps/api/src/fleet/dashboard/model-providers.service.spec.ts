import type { RunnerCapabilities } from '../common/protocol';
import { testFleetConfig } from '../../common/test-helpers/fleet-config';
import { DASH_NOW, dashCaps, secAgo } from '../../common/test-helpers/fleet-dashboard';
import { providerScopeLookupKey } from '../provider-credentials/provider-credential.domain';
import type { ProviderCredentialsService } from '../provider-credentials/provider-credentials.service';
import type { IDashboardRepository, RawRunnerRow } from './domain/dashboard.domain';
import { ModelProvidersService } from './model-providers.service';

/** The one scope the project route reads: the project's chain, with no repo. */
const SCOPE = { projectId: 'p1', repoId: null };

const runner = (over: Partial<RawRunnerRow> = {}): RawRunnerRow => ({
  id: 'r1', name: 'wk-mac', os: 'darwin', arch: 'arm64', labels: [], enabled: true, lastSeenAt: secAgo(10), capacity: 1,
  daemonVersion: '0.4.0', capabilities: dashCaps(), threadCapacity: 2, protocolVersion: 4, ...over,
});

/** Capabilities carrying one available login for `providerId` and nothing else. */
const withLogin = (providerId: string): RunnerCapabilities => dashCaps({
  credentials: [{ providerId, available: true, stored: null, ambient: false }],
  profiles: {},
});

/** The vault's `availableProviders` answer, keyed exactly as the service must look it up. */
const availability = (answer: ReadonlyMap<string, ReadonlySet<string>>) =>
  ({ availableProviders: vi.fn().mockResolvedValue(answer) }) as unknown as ProviderCredentialsService;

const vaultServing = (...providers: string[]) =>
  availability(new Map([[providerScopeLookupKey(SCOPE), new Set(providers)]]));

const serviceWith = (runners: RawRunnerRow[], vault: ProviderCredentialsService) =>
  new ModelProvidersService({ findRunners: vi.fn().mockResolvedValue(runners) } as unknown as IDashboardRepository, testFleetConfig(), vault);

const row = (answer: Awaited<ReturnType<ModelProvidersService['forProject']>>, providerId: string) =>
  answer.providers.find((provider) => provider.providerId === providerId);

describe('ModelProvidersService.forProject', () => {
  it("AC-1: reads the vault's availability for the project's own chain, with no repo", async () => {
    const vault = vaultServing('anthropic');
    const service = serviceWith([], vault);

    await service.forProject('p1', DASH_NOW);

    expect(vault.availableProviders).toHaveBeenCalledExactlyOnceWith([{ projectId: 'p1', repoId: null }]);
  });

  it('AC-2: marks a provider koda holds a key for as kodaKey, and only from this scope\'s answer', async () => {
    // `openai` is filed under another project's scope: reading the wrong key would mark it too.
    const vault = availability(new Map([
      [providerScopeLookupKey(SCOPE), new Set(['anthropic'])],
      [providerScopeLookupKey({ projectId: 'p2', repoId: null }), new Set(['openai'])],
    ]));
    const service = serviceWith([], vault);

    const answer = await service.forProject('p1', DASH_NOW);

    expect(row(answer, 'anthropic')).toEqual({ providerId: 'anthropic', runnerLogin: false, kodaKey: true });
    expect(row(answer, 'openai')).toBeUndefined();
  });

  it('AC-3: a runner last seen longer ago than runnerOfflineSec is not usable', async () => {
    // testFleetConfig's runnerOfflineSec is 90; one second past it is offline.
    const service = serviceWith([runner({ lastSeenAt: secAgo(91), capabilities: withLogin('anthropic') })], vaultServing());

    const answer = await service.forProject('p1', DASH_NOW);

    expect(row(answer, 'anthropic')).toEqual({ providerId: 'anthropic', runnerLogin: false, kodaKey: false });
    expect(answer.vaultRunners).toBe(0);
  });

  it('AC-4: a runner that never reported is not usable', async () => {
    const service = serviceWith([runner({ lastSeenAt: null, capabilities: withLogin('anthropic') })], vaultServing());

    const answer = await service.forProject('p1', DASH_NOW);

    expect(row(answer, 'anthropic')).toEqual({ providerId: 'anthropic', runnerLogin: false, kodaKey: false });
  });

  it('AC-8: answers kodaKey: false for every provider when the vault serves nothing', async () => {
    const service = serviceWith([runner({ capabilities: withLogin('anthropic') })], vaultServing());

    const answer = await service.forProject('p1', DASH_NOW);

    expect(answer.providers.length).toBeGreaterThan(0);
    expect(answer.providers.map(({ kodaKey }) => kodaKey)).toEqual(answer.providers.map(() => false));
  });

  it('extra: a usable runner with an available login keeps runnerLogin true', async () => {
    // The positive half of AC-3/AC-4: an always-offline mapping would satisfy both of them alone.
    const service = serviceWith([runner({ capabilities: withLogin('anthropic') })], vaultServing());

    const answer = await service.forProject('p1', DASH_NOW);

    expect(row(answer, 'anthropic')).toEqual({ providerId: 'anthropic', runnerLogin: true, kodaKey: false });
    expect(answer.modelAvailable).toBe(true);
  });

  it('extra: counts a usable runner with the vault on, and no other', async () => {
    const service = serviceWith([
      runner({ capabilities: dashCaps({ providerVault: true }) }),
      runner({ id: 'r2', lastSeenAt: null, capabilities: dashCaps({ providerVault: true }) }),
    ], vaultServing('anthropic'));

    const answer = await service.forProject('p1', DASH_NOW);

    expect(answer.vaultRunners).toBe(1);
    expect(answer.modelAvailable).toBe(true);
  });
});
