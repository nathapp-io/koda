import { describe, expect, test } from '@jest/globals'
import { join } from 'path'

const helperPath = join(__dirname, '../..', 'lib', 'agent-connect.ts')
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
      'export KODA_API_URL=https://koda.example.com/api',
      'export KODA_API_KEY=k1',
    ].join('\n'))
  })
})
