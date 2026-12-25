import { Command } from 'commander';
import { fleetSecretsControllerList, projectSecretsControllerList, type SecretDto } from '../generated';
import { unwrap } from '../utils/api';
import { withContext } from '../utils/context';
import { getStatusAndMessage, handleApiError } from '../utils/error';
import { finishSuccess, table, warn } from '../utils/output';
import { handleFleetValidation, SECRET_ADMIN_TOKEN_HINT, type FleetPage } from './fleet-shared';

const PAGE_SIZE = 100;
const MAX_PAGES = 50;

/** Every page up to MAX_PAGES; `cut` says that the API holds more. */
async function allSecrets(fetchPage: (query: { size: number; current?: number }) => Promise<unknown>): Promise<{ rows: SecretDto[]; cut: boolean }> {
  let rows: SecretDto[] = [];
  for (let current = 1; current <= MAX_PAGES; current += 1) {
    const page = unwrap<FleetPage<SecretDto>>(await fetchPage({ size: PAGE_SIZE, ...(current > 1 ? { current } : {}) }));
    rows = [...rows, ...page.records];
    if (!page.hasNext) return { rows, cut: false };
  }
  return { rows, cut: true };
}

/** `--project` selects that project's secrets; without it the global ones, never the configured project's. */
async function listFor(project: string | undefined): Promise<{ rows: SecretDto[]; cut: boolean }> {
  if (project === undefined) {
    await withContext({}, { requireProject: false });
    return allSecrets((query) => fleetSecretsControllerList({ query }));
  }
  const { projectSlug: slug } = await withContext({ projectSlug: project });
  return allSecrets((query) => projectSecretsControllerList({ path: { slug }, query }));
}

function scopeLabel(secret: SecretDto): string {
  return secret.scope === 'REPO' ? `repo:${secret.repoId}` : secret.scope.toLowerCase();
}

function secretRow(secret: SecretDto): string[] {
  return [
    secret.name,
    secret.level,
    secret.deliveries.includes('JOB_VARIABLE') ? 'job variable' : '-',
    scopeLabel(secret),
    String(secret.version),
    secret.disabled ? 'disabled' : 'enabled',
  ];
}

function errorOptions(project: string | undefined, err: unknown): Parameters<typeof handleApiError>[1] {
  return project === undefined ? { forbiddenHint: SECRET_ADMIN_TOKEN_HINT } : { notFoundMessage: getStatusAndMessage(err).message };
}

export function secretCommand(program: Command): void {
  const secret = program.command('secret').description('Stored secrets (metadata only)');
  secret
    .command('list')
    .description("List global secrets, or with --project that project's (without --project always global). Values are never shown; create and change secrets in the web app.")
    .option('--project <slug>', "List this project's secrets instead of the global ones")
    .option('--json', 'Output as JSON')
    .action(async (options: { project?: string; json?: boolean }) => {
      // An unset shell variable must not be read as "no project" or as the configured one.
      if (options.project?.trim() === '') handleFleetValidation('--project needs a project slug');
      try {
        const { rows, cut } = await listFor(options.project);
        if (options.json) console.log(JSON.stringify(rows, null, 2));
        else table(['NAME', 'LEVEL', 'DELIVERY', 'SCOPE', 'VERSION', 'STATE'], rows.map(secretRow));
        if (cut) warn(`List cut after ${MAX_PAGES} pages; more secrets exist.`);
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, errorOptions(options.project, err));
      }
    });
}
