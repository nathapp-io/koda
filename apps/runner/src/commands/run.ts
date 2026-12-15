import { ConfigError, loadRunnerConfig, resolveHome } from '../config/runner-config';
import { probeAcpAgents, type AcpAgentProbe } from '../capabilities/acp-agent-probe';
import { createAcpModelVariantStore } from '../capabilities/acp-model-variant-store';
import { createAcpOfferMemory } from '../capabilities/acp-offer-memory';
import type { DaemonHandle, DaemonOptions } from '../daemon/daemon';
import { setDiagnosticLocalPaths } from '../diagnostics';
import { errorMessage, StartupError } from '../errors';
import { IdentityError, readIdentity } from '../identity/identity-store';
import type { Logger } from '../logger';
import { LAUNCHD_SUPERVISOR, SUPERVISOR_ENV } from '../service/units';

export interface RunDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly log: Logger;
  readonly start: (options: DaemonOptions) => Promise<DaemonHandle>;
  readonly onSignal: (signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP', handler: () => void) => void;
  /**
   * US-004: the probe the offer memory wraps. Production leaves it unset, which probes the real ACP agents; a spec
   * injects a fake so it can watch the remembered offer without starting an agent.
   */
  readonly acpProbe?: AcpAgentProbe;
  /**
   * cursor-reasoning-efforts US-006: the ACP probe `acpProbe` defaults to, so a spec can watch the variant store the
   * daemon's probe is handed without starting an agent. Production leaves it unset: the real `probeAcpAgents`.
   */
  readonly probeAcpAgents?: typeof probeAcpAgents;
}

/** Exit codes: 0 clean stop (also a server stop under launchd, which must not be restarted), 1 not enrolled, bad config, nax missing or too old, or workspace untrusted, 2 stopped by the server (426 or 401). */
export async function runCommand(homeOverride: string | undefined, deps: RunDeps): Promise<number> {
  const home = resolveHome(deps.env, homeOverride);
  let daemon: DaemonHandle;
  try {
    const config = await loadRunnerConfig(home.configPath, deps.env);
    // Diagnostics that leave this machine name these folders by placeholder (see diagnostics.ts).
    setDiagnosticLocalPaths({ runnerHome: home.dir, naxHome: config.naxHome });
    const identity = await readIdentity(home.identityPath);
    if (!identity) throw new ConfigError(`this machine is not enrolled; run "koda-runner enroll" first (looked for ${home.identityPath})`);
    if (new URL(identity.serverUrl).origin !== new URL(config.serverUrl).origin) {
      throw new ConfigError(`identity.json was issued by ${identity.serverUrl} but runner.json points at ${config.serverUrl}`);
    }
    // thread-agents-modes US-002: the production runner is the one caller that advertises its ACP agents.
    // US-004: wrapped in the offer memory, so one failed probe reports the last confirmed offer instead of dropping
    // the agent from `threadBackends.acp` for a whole probe interval.
    // cursor-reasoning-efforts US-006: one variant store per run, so the table the probe records is the one the
    // capability report advertises and the one a session open resolves a Cursor pair against. Not persisted: the first
    // probe after a restart runs before the first report, so the store is filled before any thread can open.
    const acpModelVariants = createAcpModelVariantStore();
    const acpProbe = deps.acpProbe ?? (() => (deps.probeAcpAgents ?? probeAcpAgents)({ variants: acpModelVariants }));
    daemon = await deps.start({
      home, config, identity, log: deps.log, acpProbe: createAcpOfferMemory(acpProbe), acpModelVariants,
    });
  } catch (error) {
    if (error instanceof ConfigError || error instanceof IdentityError || error instanceof StartupError) {
      deps.log.error(error.message);
      return 1;
    }
    deps.log.error('could not start', { error: errorMessage(error) });
    return 1;
  }
  const stopOnSignal = (): void => { void daemon.stop(); };
  deps.onSignal('SIGTERM', stopOnSignal);
  deps.onSignal('SIGINT', stopOnSignal);
  deps.onSignal('SIGHUP', () => { void daemon.reprobe(); });   // D102: systemctl reload, launchctl kill HUP
  const reason = await daemon.stopped;
  await daemon.stop();
  if (reason === 'stopped') return 0;
  deps.log.error(`stopped by the server (${reason.kind}): ${reason.message}`);
  // OPS-1: the launchd plist keeps the runner alive only on a failed exit (KeepAlive/SuccessfulExit=false), so a
  // refusal — which no restart can fix — is reported as success and launchd stops restarting it. systemd gets the
  // same meaning from `RestartPreventExitStatus=2`, so every other supervisor keeps exit 2.
  return deps.env[SUPERVISOR_ENV] === LAUNCHD_SUPERVISOR ? 0 : 2;
}
