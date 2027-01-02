import type { RunnerConfig } from '../config/runner-config';
import { createNaxCli, type NaxCli } from '../nax/nax-cli';
import type { Now } from '../time';
import type { AcpAgentProbe } from './acp-agent-probe';
import type { AcpModelVariantStore } from './acp-model-variant-store';
import { StaticCapabilityProbe, type CapabilityProbe } from './capability-probe';
import { NaxCapabilityProbe, toolWorks } from './nax-probe';
import { listMarkedProcesses } from '../executor/job-processes';

/**
 * D95: a capabilities block in runner.json is the operator's override; without one the runner asks nax.
 * thread-agents-modes US-002: `acpProbe` is the ACP agent probe the daemon was given — a runner whose report comes
 * from runner.json does not probe ACP agents (that block cannot carry `threadBackends` anyway).
 * C10 US-010: `vaultHelper` is how the daemon checks its nax home; an override block cannot carry `providerVault`
 * either, so the static probe never reports it.
 * cursor-reasoning-efforts US-006: `acpModelVariants` is the daemon's one variant store, which the ACP probe writes and
 * the report reads. An override block cannot carry `threadAcpModelEfforts` either, so the static probe never reports it.
 * operator-actions US-008: `supervised` is true when a service manager starts the runner again after it exits. An
 * override block reports what the file says (`restart` included), so the static probe ignores it.
 */
export function createCapabilityProbe(
  config: Pick<RunnerConfig, 'capabilities' | 'naxCommand' | 'naxHome' | 'workspaceRoot'>, now: Now, nax?: NaxCli, acpProbe?: AcpAgentProbe,
  vaultHelper?: () => Promise<boolean>, acpModelVariants?: AcpModelVariantStore, supervised?: boolean,
): CapabilityProbe {
  if (config.capabilities) return new StaticCapabilityProbe(config.capabilities, now);
  return new NaxCapabilityProbe({
    nax: nax ?? createNaxCli(config.naxCommand, config.naxHome), naxHome: config.naxHome, now, toolWorks,
    listsMarkedProcesses: async () => {
      try {
        await listMarkedProcesses(config.workspaceRoot);
        return true;
      } catch {
        return false;
      }
    },
    ...(acpProbe === undefined ? {} : { acpProbe }),
    ...(vaultHelper === undefined ? {} : { vaultHelper }),
    ...(acpModelVariants === undefined ? {} : { acpModelVariants }),
    ...(supervised === undefined ? {} : { supervised }),
  });
}
