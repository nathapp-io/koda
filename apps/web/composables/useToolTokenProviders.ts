import { ref } from 'vue'
import type { Ref } from 'vue'
import { apiPath } from '~/lib/api-path'

const SEARCH_PROVIDERS = ['tavily', 'brave', 'exa']
interface McpServer { serverId: string; tokenHeader?: string | null }

/** Loads MCP providers that need a static token; search providers remain available if the optional read fails. */
export function useToolTokenProviders(slug: () => string): { providers: Ref<string[]>; load(): Promise<void> } {
  const { $api } = useApi()
  const providers = ref([...SEARCH_PROVIDERS])

  async function load(): Promise<void> {
    try {
      const servers = await $api.get<McpServer[]>(apiPath`/projects/${slug()}/mcp-servers`)
      providers.value = [
        ...servers.filter(server => Boolean(server.tokenHeader)).map(server => `mcp-${server.serverId}`),
        ...SEARCH_PROVIDERS,
      ]
    } catch {
      providers.value = [...SEARCH_PROVIDERS]
    }
  }

  return { providers, load }
}
