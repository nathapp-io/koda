import { THREAD_WEB_SEARCH_BACKENDS } from '../common/thread-jobs';
import type { BoardRunner } from './credential-board';

export interface ModelProviderRow { providerId: string; runnerLogin: boolean; kodaKey: boolean }
export interface ModelProviders { providers: ModelProviderRow[]; vaultRunners: number; modelAvailable: boolean }

const byCodeUnit = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const threadWebSearchBackends: ReadonlySet<string> = new Set(THREAD_WEB_SEARCH_BACKENDS);

export function isToolProvider(providerId: string): boolean {
  return providerId.startsWith('mcp-') || threadWebSearchBackends.has(providerId);
}

export function buildModelProviders(
  runners: readonly BoardRunner[],
  kodaProviders: ReadonlySet<string>,
): ModelProviders {
  const readable = runners.filter((runner) => runner.capabilities !== null);
  const providerIds = [...new Set([
    ...readable.flatMap(({ capabilities }) => {
      if (!capabilities) return [];
      return [
        ...capabilities.credentials.map(({ providerId }) => providerId),
        ...Object.values(capabilities.profiles).flatMap(({ providers }) => providers),
      ];
    }),
    ...kodaProviders,
  ])].filter((providerId) => !isToolProvider(providerId)).sort(byCodeUnit);
  const usable = runners.filter((runner) => runner.enabled && runner.online && runner.capabilities !== null);
  const vaultRunners = usable.filter(({ capabilities }) => capabilities.providerVault === true).length;
  const providers = providerIds.map((providerId) => ({
    providerId,
    runnerLogin: usable.some(({ capabilities }) => capabilities.credentials.some((credential) =>
      credential.providerId === providerId && credential.available === true)),
    kodaKey: kodaProviders.has(providerId),
  }));
  return {
    providers,
    vaultRunners,
    modelAvailable: providers.some(({ runnerLogin, kodaKey }) => runnerLogin || (kodaKey && vaultRunners > 0)),
  };
}
