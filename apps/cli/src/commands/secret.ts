import { Command } from 'commander';
import {
  fleetCiTargetsControllerSync,
  fleetSecretsControllerList,
  projectCiTargetsControllerSync,
  projectSecretsControllerList,
  type CiSyncQueuedDto,
  type SecretDto,
} from '../generated';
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

/** The counts the API answers, in the web app's order; states with no copy are left out. */
function ciLabel({ ciTargets }: SecretDto): string {
  if (!ciTargets) return 'unknown';
  const states = ['failed', 'pending', 'synced', 'off', 'removing'] as const;
  const parts = states.filter((state) => ciTargets[state] > 0).map((state) => `${ciTargets[state]} ${state}`);
  return parts.join(', ') || '-';
}

function deliveryLabel({ deliveries, maskHosts }: SecretDto): string {
  const parts = [
    ...(deliveries.includes('JOB_VARIABLE') ? ['job variable'] : []),
    ...(deliveries.includes('MASKED_VARIABLE') ? [`masked (${maskHosts.join(', ')})`] : []),
    ...(deliveries.includes('CI_SECRET') ? ['CI secret'] : []),
  ];
  return parts.join(', ') || '-';
}

function secretRow(secret: SecretDto): string[] {
  return [
    secret.name,
    secret.level,
    deliveryLabel(secret),
    scopeLabel(secret),
    String(secret.version),
    secret.disabled ? 'disabled' : 'enabled',
    ciLabel(secret),
  ];
}

function errorOptions(project: string | undefined, err: unknown): Parameters<typeof handleApiError>[1] {
  return project === undefined ? { forbiddenHint: SECRET_ADMIN_TOKEN_HINT } : { notFoundMessage: getStatusAndMessage(err).message };
}

interface SyncOptions {
  project?: string;
  repo?: string;
  projectOnly?: boolean;
  json?: boolean;
}

/** The one secret of that exact name; a name can exist for the project and for each of its repos. */
function secretNamed(rows: readonly SecretDto[], name: string, options: SyncOptions): SecretDto {
  const matches = rows.filter((row) => row.name === name && inChosenScope(row, options));
  const [match] = matches;
  if (match === undefined) return handleApiError({ status: 404 }, { notFoundMessage: notFoundText(name, options) });
  if (matches.length > 1) return handleFleetValidation(ambiguousText(name, matches));
  return match;
}

function inChosenScope(secret: SecretDto, { repo, projectOnly }: SyncOptions): boolean {
  if (projectOnly) return secret.scope === 'PROJECT';
  return repo === undefined || (secret.scope === 'REPO' && secret.repoId === repo);
}

function notFoundText(name: string, { project, repo, projectOnly }: SyncOptions): string {
  if (projectOnly) return `Project ${project} has no secret of its own named ${name}`;
  if (repo !== undefined) return `No secret of repo ${repo} is named ${name}`;
  return `${project === undefined ? 'No global secret' : `No secret of project ${project}`} is named ${name}`;
}

/** Names only the flags that can settle it for the scopes found. */
function ambiguousText(name: string, matches: readonly SecretDto[]): string {
  const flags = [
    ...(matches.some((row) => row.scope === 'PROJECT') ? ["--project-only for the project's own"] : []),
    ...(matches.some((row) => row.scope === 'REPO') ? ["--repo <repoId> for a repo's"] : []),
  ];
  return `${name} exists at more than one scope: ${matches.map(scopeLabel).join(', ')}. Pass ${flags.join(', or ')}.`;
}

async function requestSync(id: string, project: string | undefined): Promise<CiSyncQueuedDto> {
  const answer = project === undefined
    ? await fleetCiTargetsControllerSync({ path: { id } })
    : await projectCiTargetsControllerSync({ path: { slug: project, id } });
  return unwrap<CiSyncQueuedDto>(answer);
}

function queuedText(name: string, queued: number, project: string | undefined): string {
  if (queued === 0) return `Nothing queued: ${name} has no CI targets.`;
  const list = project === undefined ? 'koda secret list' : `koda secret list --project ${project}`;
  return `Queued ${queued} ${queued === 1 ? 'copy' : 'copies'} of ${name}. The result shows later in \`${list}\` or the web app.`;
}

function syncFailure(project: string | undefined, err: unknown): never {
  const { status, message } = getStatusAndMessage(err);
  // The API's envelope carries 429 as its `ret`, the rate limiter as its status.
  if (status === 429 || (err as { ret?: unknown } | null)?.ret === 429) {
    return handleApiError({ status: 429, message: 'Too many sync requests. Wait half a minute, then try again.' });
  }
  const forbiddenHint = project === undefined
    ? 'Requires a global-admin user access token: KODA_API_KEY=<token> koda secret sync'
    : 'Requires project.secret.update in this project';
  return handleApiError(err, { forbiddenHint, notFoundMessage: message });
}

function assertSyncOptions({ project, repo, projectOnly }: SyncOptions): void {
  if (project?.trim() === '') handleFleetValidation('--project needs a project slug');
  if (repo?.trim() === '') handleFleetValidation('--repo needs a repo id');
  if (repo !== undefined && project === undefined) handleFleetValidation('--repo needs --project');
  if (projectOnly && project === undefined) handleFleetValidation('--project-only needs --project');
  if (projectOnly && repo !== undefined) handleFleetValidation('--project-only cannot be combined with --repo');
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
        else table(['NAME', 'LEVEL', 'DELIVERY', 'SCOPE', 'VERSION', 'STATE', 'CI'], rows.map(secretRow));
        if (cut) warn(`List cut after ${MAX_PAGES} pages; more secrets exist.`);
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, errorOptions(options.project, err));
      }
    });
  secret
    .command('sync <name>')
    .description('Write every CI copy of a stored secret again (global, or with --project that project\'s). No value is shown.')
    .option('--project <slug>', "Sync this project's secret instead of a global one")
    .option('--repo <repoId>', "With --project, sync that repo's secret of the name")
    .option('--project-only', "With --project, sync the project's own secret of the name, not a repo's")
    .option('--json', 'Output as JSON')
    .action(async (name: string, options: SyncOptions) => {
      assertSyncOptions(options);
      let listed: Awaited<ReturnType<typeof listFor>>;
      try {
        listed = await listFor(options.project);
      } catch (err: unknown) {
        handleApiError(err, errorOptions(options.project, err));
      }
      if (listed.cut) warn(`List cut after ${MAX_PAGES} pages; more secrets exist.`);
      // Outside any try: a name that is unknown or ambiguous reports itself and stops here.
      const found = secretNamed(listed.rows, name, options);
      try {
        const result = await requestSync(found.id, options.project);
        console.log(options.json ? JSON.stringify(result, null, 2) : queuedText(name, result.queued, options.project));
        return finishSuccess();
      } catch (err: unknown) {
        syncFailure(options.project, err);
      }
    });
}
