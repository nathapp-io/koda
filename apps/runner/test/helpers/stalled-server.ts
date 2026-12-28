/** A server that takes a connection and never answers it: what a stalled git remote looks like. */
export function startStalledServer(): { url: string; stop: () => void } {
  const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => undefined } });
  return { url: `http://127.0.0.1:${server.port}/app.git`, stop: () => { server.stop(true); } };
}

/** The processes that still name `text` on their command line, ended so that a failing test leaves none. */
export function endProcessesNaming(text: string): number[] {
  const listed = Bun.spawnSync(['ps', '-axo', 'pid=,command=']).stdout.toString().split('\n');
  const pids = listed.filter((line) => line.includes(text)).map((line) => Number(line.trim().split(/\s+/)[0]));
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // gone meanwhile
    }
  }
  return pids;
}
