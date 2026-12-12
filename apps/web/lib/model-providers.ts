import { apiPath } from '~/lib/api-path'

export interface ModelProviderRow { providerId: string; runnerLogin: boolean; kodaKey: boolean }
export interface ModelProviders { providers: ModelProviderRow[]; vaultRunners: number; modelAvailable: boolean }

export function modelProvidersPath(slug: string): string {
  return apiPath`/projects/${slug}/fleet/model-providers`
}
