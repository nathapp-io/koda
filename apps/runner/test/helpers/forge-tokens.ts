import { ForgeTokenFiles } from '../../src/credentials/forge-token-files';

/** The broker's token files for a HostExecutor spec whose credential provider is a stub. */
export const forgeTokensIn = (socketDir: string): ForgeTokenFiles =>
  new ForgeTokenFiles({ socketDir, runnerId: 'r1', uid: process.getuid?.() ?? 0 });
