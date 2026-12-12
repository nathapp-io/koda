import { describe, expect, test } from '@jest/globals'
import { join } from 'path'

const helperPath = join(__dirname, '../..', 'lib', 'agent-connect.ts')
/** The real CLI: the snippet it advertises must work against its own generated client. */
const cliSrc = join(__dirname, '..', '..', '..', 'cli', 'src')

describe('connectSnippets', () => {
  test('AC-11: Claude Code command is exact and trims trailing origin slash', async () => {
    const { connectSnippets } = await import(helperPath)
    expect(connectSnippets('https://koda.example.com/', 'k1').claudeCode).toBe('claude mcp add --transport http koda https://koda.example.com/api/mcp --header "Authorization: Bearer k1"')
  })

  test('AC-12: Codex configuration is exact', async () => {
    const { connectSnippets } = await import(helperPath)
    expect(connectSnippets('https://koda.example.com', 'k1').codex).toBe([
      '[mcp_servers.koda]',
      'url = "https://koda.example.com/api/mcp"',
      'bearer_token_env_var = "KODA_API_KEY"',
    ].join('\n'))
  })

  test('AC-13: CLI environment exports are exact', async () => {
    const { connectSnippets } = await import(helperPath)
    expect(connectSnippets('https://koda.example.com', 'k1').cli).toBe([
      'export KODA_API_URL=https://koda.example.com',
      'export KODA_API_KEY=k1',
    ].join('\n'))
  })

  /**
   * The snippet's promise is that pasting it connects. The CLI feeds `KODA_API_URL` to the generated
   * client as its `baseUrl`, and those request paths already start with `/api`, so the exported value
   * must be the bare origin — `<origin>/api` would reach the API as `/api/api/agents/me`.
   */
  test('the exported KODA_API_URL resolves through the generated CLI client to /api/agents/me', async () => {
    const { connectSnippets } = await import(helperPath)
    const exported = /^export KODA_API_URL=(.+)$/m.exec(connectSnippets('https://koda.example.com/', 'k1').cli)
    expect(exported?.[1]).toBe('https://koda.example.com')

    const { configureApiClient } = await import(join(cliSrc, 'utils', 'api-client.ts'))
    const { client } = await import(join(cliSrc, 'generated', 'client.gen.ts'))
    const { agentsControllerFindMe } = await import(join(cliSrc, 'generated', 'sdk.gen.ts'))

    const requested: string[] = []
    client.setConfig({
      fetch: async (request: Request): Promise<Response> => {
        requested.push(request.url)
        return new Response(JSON.stringify({ id: 'a1', slug: 'bot' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      },
    })
    configureApiClient(exported?.[1] as string, 'k1')
    await agentsControllerFindMe()

    expect(requested).toEqual(['https://koda.example.com/api/agents/me'])
  })
})
