import { Command } from 'commander';
import {
  fleetJobsControllerGet,
  projectMissionsControllerAnswer,
  projectMissionsControllerCreate,
  projectMissionsControllerGet,
  projectMissionsControllerList,
  projectMissionsControllerPause,
  projectMissionsControllerResume,
  projectMissionsControllerStop,
  type CreateMissionDto,
  type FleetJobDto,
  type MissionDetailDto,
  type MissionDto,
  type MissionItemDto,
} from '../generated';
import { unwrap } from '../utils/api';
import { withContext } from '../utils/context';
import { handleApiError } from '../utils/error';
import { finishSuccess, table } from '../utils/output';
import { parsePositiveInt } from '../utils/parse-positive-int';
import { parseUsd } from '../utils/parse-usd';
import { type FleetPage, handleFleetValidation, pageHint, repoNamesOrEmpty, resolveRepo } from './fleet-shared';
import { approvalLines, printMission } from './fleet-mission-view';
import { escapeControls } from './fleet-job-logs';

const collect = (value: string, previous: string[]): string[] => [...previous, value];
const notFound = (id: string): { notFoundMessage: string } => ({ notFoundMessage: `Mission not found: ${id}` });

interface CommonOptions { project?: string; json?: boolean }

const withCommonOptions = (command: Command): Command => command
  .option('--project <slug>', 'Project slug (uses config if not provided)')
  .option('--json', 'Output as JSON');

interface StartOptions extends CommonOptions {
  repo: string; name: string; plan: string; model: string; reviewModel: string; maxCost: number; maxPhases?: number; phaseMinutes?: number; protect: string[];
}

function startBody(repoId: string, o: StartOptions): CreateMissionDto {
  return {
    repoId, name: o.name, planPath: o.plan, model: o.model, reviewModel: o.reviewModel, costCapUsd: o.maxCost,
    ...(o.maxPhases !== undefined ? { maxPhases: o.maxPhases } : {}),
    ...(o.phaseMinutes !== undefined ? { minutesPerPhase: o.phaseMinutes } : {}),
    ...(o.protect.length > 0 ? { protectedPaths: o.protect } : {}),
  };
}

function registerStart(mission: Command): void {
  withCommonOptions(mission
    .command('start')
    .description('Start a mission: build a plan phase after phase on the branch mission/<name>, once a person approves')
    .requiredOption('--repo <repo>', 'Repo id or owner/name (koda fleet repo list); GitHub only')
    .requiredOption('--name <name>', 'Mission name: lower-case letters, digits and -, at most 48; never used before in the repo')
    .requiredOption('--plan <path>', 'Plan file on the default branch')
    .requiredOption('--model <provider/model>', 'Model of the phases (native agents only)')
    .requiredOption('--review-model <provider/model>', 'Model that reviews checkpoints (native agents only)')
    .requiredOption('--max-cost <usd>', 'Cap of the whole mission in USD, at most 1000; checked between phases', parseUsd)
    .option('--max-phases <n>', 'Most phases to run (1-200, default 50)', parsePositiveInt)
    .option('--phase-minutes <n>', 'Time limit of one phase (5-240, default 60)', parsePositiveInt)
    .option('--protect <pattern>', 'A path no phase may change, added to the defaults; repeatable', collect, [] as string[]))
    .action(async (o: StartOptions) => {
      try {
        const { projectSlug: slug } = await withContext({ projectSlug: o.project });
        const repo = await resolveRepo(slug, o.repo);
        if (!repo) return handleFleetValidation(`Unknown repo "${o.repo}" in project ${slug}: koda fleet repo list`);
        const created = unwrap<MissionDto>(await projectMissionsControllerCreate({ path: { slug }, body: startBody(repo.id, o) }));
        if (o.json) {
          console.log(JSON.stringify(created, null, 2));
        } else {
          console.log(`Created mission ${created.id}: ${created.name}, branch ${created.branch}, ${created.state}`);
          for (const line of approvalLines(slug, created.approvalRequestId)) console.log(line);
        }
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err);
      }
    });
}

interface ListOptions extends CommonOptions { page: number; size: number }

function registerList(mission: Command): void {
  withCommonOptions(mission
    .command('list')
    .description("List the project's missions, newest first")
    .option('--page <n>', 'Page number', parsePositiveInt, 1)
    .option('--size <n>', 'Page size (1-100)', parsePositiveInt, 20))
    .action(async (o: ListOptions) => {
      try {
        const { projectSlug: slug } = await withContext({ projectSlug: o.project });
        const page = unwrap<FleetPage<MissionDto>>(await projectMissionsControllerList({ path: { slug }, query: { current: o.page, size: o.size } }));
        if (o.json) {
          console.log(JSON.stringify(page, null, 2));
        } else {
          const repos = await repoNamesOrEmpty(slug);
          table(['ID', 'Name', 'Repo', 'State', 'Reason', 'Cost'], page.records.map((m) => [
            m.id, escapeControls(m.name), repos.get(m.repoId) ?? m.repoId, m.state, escapeControls(m.stopReason ?? '-'),
            `${m.spentUsd}/${m.costCapUsd}`,
          ]));
          const hint = pageHint(page);
          if (hint) console.log(hint);
        }
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err);
      }
    });
}

/** The job of the phase that has no outcome yet, when there is one to ask about. */
async function openPhaseJob(slug: string, detail: MissionDetailDto): Promise<FleetJobDto | null> {
  const open = detail.phases.at(-1);
  if (!open || open.outcome || !open.jobId) return null;
  try {
    return unwrap<FleetJobDto>(await fleetJobsControllerGet({ path: { slug, id: open.jobId } }));
  } catch {
    return null;   // the mission still prints; the view says the job could not be read
  }
}

function registerShow(mission: Command): void {
  withCommonOptions(mission
    .command('show <missionId>')
    .description('Show a mission: state, cost, phases, open questions and what is unverified'))
    .action(async (id: string, o: CommonOptions) => {
      try {
        const { projectSlug: slug } = await withContext({ projectSlug: o.project });
        const detail = unwrap<MissionDetailDto>(await projectMissionsControllerGet({ path: { slug, id } }));
        if (o.json) {
          console.log(JSON.stringify(detail, null, 2));
        } else {
          const repos = await repoNamesOrEmpty(slug);
          printMission(slug, detail, repos.get(detail.repoId) ?? detail.repoId, await openPhaseJob(slug, detail));
        }
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, notFound(id));
      }
    });
}

const STEER = {
  pause: { call: projectMissionsControllerPause, description: 'Start no further phase; a running one finishes' },
  resume: { call: projectMissionsControllerResume, description: 'Go on with a paused mission' },
  stop: { call: projectMissionsControllerStop, description: 'Stop a mission for good and cancel its running job' },
} as const;

function registerSteer(mission: Command, verb: keyof typeof STEER): void {
  withCommonOptions(mission.command(`${verb} <missionId>`).description(STEER[verb].description))
    .action(async (id: string, o: CommonOptions) => {
      try {
        const { projectSlug: slug } = await withContext({ projectSlug: o.project });
        const result = unwrap<MissionDto>(await STEER[verb].call({ path: { slug, id } }));
        if (o.json) console.log(JSON.stringify(result, null, 2));
        else console.log(`Mission ${result.id} is ${result.state}`);
        return finishSuccess();
      } catch (err: unknown) {
        // A refused state is a 409: exit 1 with the API's message.
        handleApiError(err, notFound(id));
      }
    });
}

function registerAnswer(mission: Command): void {
  withCommonOptions(mission
    .command('answer <missionId> <itemId>')
    .description('Answer a question or a needs-a-person item (a person only); the next phase gets it')
    .requiredOption('--text <text>', 'The answer'))
    .action(async (id: string, itemId: string, o: CommonOptions & { text: string }) => {
      try {
        const { projectSlug: slug } = await withContext({ projectSlug: o.project });
        const item = unwrap<MissionItemDto>(await projectMissionsControllerAnswer({ path: { slug, id, itemId }, body: { answer: o.text } }));
        if (o.json) console.log(JSON.stringify(item, null, 2));
        else console.log(`Answered item ${item.id} of mission ${id}; the next phase that starts gets it`);
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, {
          notFoundMessage: `Mission ${id} or its item ${itemId} not found`,
          forbiddenHint: 'Only a person answers: KODA_API_KEY=<token> with a user access token',
        });
      }
    });
}

/** commander keeps an option's value between parses of one Command: clear the previous invocation first. */
function resetSubcommandOptions(subcommand: Command): void {
  for (const option of subcommand.options) subcommand.setOptionValue(option.attributeName(), option.defaultValue);
}

/** `koda fleet mission …`: a plan built phase after phase on a branch (docs/guides/missions.md). */
export function registerFleetMission(fleet: Command): void {
  const mission = fleet.command('mission');
  mission.description('Missions: build a plan phase after phase on a branch');
  mission.hook('preSubcommand', (_mission, subcommand) => resetSubcommandOptions(subcommand));
  registerStart(mission);
  registerList(mission);
  registerShow(mission);
  registerSteer(mission, 'pause');
  registerSteer(mission, 'resume');
  registerSteer(mission, 'stop');
  registerAnswer(mission);
}
