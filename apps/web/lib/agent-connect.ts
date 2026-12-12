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
      // The bare origin, not `<origin>/api`: the CLI's generated request paths already start with
      // `/api`, and `KODA_API_URL` becomes the client's `baseUrl`, so a `/api` suffix here would
      // send every command to `/api/api/...`.
      `export KODA_API_URL=${base}`,
      `export KODA_API_KEY=${apiKey}`,
    ].join('\n'),
  }
}
