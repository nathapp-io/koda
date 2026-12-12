export interface ConnectSnippets {
  claudeCode: string
  codex: string
  cli: string
}

export function connectSnippets(origin: string, apiKey: string): ConnectSnippets {
  const base = origin.replace(/\/+$/, '')
  return {
    claudeCode: `claude mcp add --transport http koda ${base}/api/mcp --header "Authorization: Bearer ${apiKey}"`,
    codex: [
      '[mcp_servers.koda]',
      `url = "${base}/api/mcp"`,
      'bearer_token_env_var = "KODA_API_KEY"',
    ].join('\n'),
    cli: [
      `export KODA_API_URL=${base}/api`,
      `export KODA_API_KEY=${apiKey}`,
    ].join('\n'),
  }
}
