import { Inject, Injectable } from '@nestjs/common';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import { isRunnerOnline } from '../common/runner-online';
import { providerScopeLookupKey } from '../provider-credentials/provider-credential.domain';
import { ProviderCredentialsService } from '../provider-credentials/provider-credentials.service';
import { readCapabilities } from './dashboard-view';
import { DASHBOARD_REPOSITORY, IDashboardRepository } from './domain/dashboard.domain';
import { buildModelProviders, ModelProviders } from './model-providers';

type ModelProvidersConfig = Pick<IFleetConfig, 'runnerOfflineSec'>;

/**
 * Fleet S3 model access: one read of every runner and one read of the vault, for the project's own
 * scope chain (its GLOBAL and PROJECT keys — a REPO key belongs to a repo, not the project tab).
 *
 * The projection itself is pure (`buildModelProviders`); this service only maps the runner rows the
 * credential board maps, with the same online rule, so the two pages can never disagree about which
 * runner is usable.
 */
@Injectable()
export class ModelProvidersService {
  constructor(
    @Inject(DASHBOARD_REPOSITORY) private readonly repo: IDashboardRepository,
    @Inject(FLEET_CFG) private readonly cfg: ModelProvidersConfig,
    /** The vault's public availability read; the repository stays inside `ProviderCredentialsModule`. */
    private readonly credentials: ProviderCredentialsService,
  ) {}

  async forProject(projectId: string, now: Date): Promise<ModelProviders> {
    // The project's chain without a repo: `resolve` would answer the same set for a project-scoped job.
    const scope = { projectId, repoId: null };
    const [runners, available] = await Promise.all([
      this.repo.findRunners(),
      this.credentials.availableProviders([scope]),
    ]);
    return buildModelProviders(
      runners.map((r) => ({
        id: r.id, name: r.name, enabled: r.enabled,
        online: r.lastSeenAt !== null && isRunnerOnline(r.lastSeenAt, now, this.cfg.runnerOfflineSec),
        lastSeenAt: r.lastSeenAt,
        capabilities: readCapabilities(r.capabilities),
      })),
      available.get(providerScopeLookupKey(scope)) ?? new Set<string>(),
    );
  }
}
