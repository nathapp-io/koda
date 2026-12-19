import type { FleetJobRecord } from '../jobs/domain/fleet-job.domain';

/**
 * thread-pipeline-awareness US-003: the outbox contract of `fleet_thread_outcome` — the event type the producers
 * (US-004 job ends, US-006 flow advances) enqueue, the payload the subscriber (US-005) reads back, the job note
 * text built at enqueue time and the fixed wake text the subscriber inserts. No Nest imports here, so fleet
 * modules can import it without a module cycle, and nothing here touches the database.
 */
export const FLEET_THREAD_OUTCOME = 'fleet_thread_outcome';

/**
 * US-003 (option C): the message a wake inserts into a thread the job started from — English, agent-facing
 * transcript text like `requestOutcomeNote`, because the model reads it, not a person.
 */
export const THREAD_WAKE_TEXT = 'Koda: work you started has an update. Read the updates above, tell the person what happened and suggest the next step. Do not propose a new job, requeue or flow unless the person asks for it.';

/** Longest `stateReason` a job note carries; the rest is cut with `…`. */
export const JOB_NOTE_REASON_MAX = 300;

/** A-L3: free text as one JSON-quoted line; each run of control or line-separator characters becomes one space. */
export function noteData(text: string): string {
  let oneLine = '';
  let inControlRun = false;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    const isControl = codePoint <= 0x1f
      || (codePoint >= 0x7f && codePoint <= 0x9f)
      || codePoint === 0x2028
      || codePoint === 0x2029;
    if (isControl) {
      if (!inControlRun) oneLine += ' ';
    } else {
      oneLine += character;
    }
    inControlRun = isControl;
  }
  return JSON.stringify(oneLine);
}

export interface ThreadOutcomeRequester {
  type: 'USER' | 'AGENT';
  id: string;
}

/** The event payload: everything the subscriber needs, including the note text built before the enqueue. */
export interface ThreadOutcomePayload {
  eventId: string;
  threadId: string;
  projectId: string;
  note: string;
  wake: boolean;
  requester: ThreadOutcomeRequester;
}

/** The job fields a note reads: this attempt's cost and outcome, never the carried total. */
export type ThreadOutcomeJob = Pick<
  FleetJobRecord,
  'id' | 'command' | 'feature' | 'state' | 'stateReason' | 'costSpentUsd' | 'resultPrUrl' | 'repoId'
>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** An identifier, or the note text: a non-empty string. */
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/**
 * US-003: the note a finished job writes into the thread that started it (English, agent-facing, like
 * `requestOutcomeNote`): the job, its command and feature on the repository, the state with its reason, this
 * attempt's cost and, when it left a pull request, its link. `repo` is the repository the job ran on, or null when
 * the row is gone — the note then names the repo id. Nothing here is free text from a person except the state
 * reason, which is cut to {@link JOB_NOTE_REASON_MAX} characters.
 */
export function jobThreadNote(job: ThreadOutcomeJob, repo: { owner: string; name: string } | null): string {
  const label = repo ? `${repo.owner}/${repo.name}` : job.repoId;
  const reason = job.stateReason === null || job.stateReason.length === 0
    ? ''
    : `, reason ${noteData(cutJobNoteReason(job.stateReason))}`;
  const pr = job.resultPrUrl ? ` PR: ${job.resultPrUrl}` : '';
  return `Job ${job.id} (${job.command} ${job.feature} in ${label}) ended ${job.state}${reason}. Cost $${job.costSpentUsd}.${pr}`;
}

/** The reason a note carries: the first 300 characters and `…` when it does not fit. */
function cutJobNoteReason(reason: string): string {
  return reason.length > JOB_NOTE_REASON_MAX ? `${reason.slice(0, JOB_NOTE_REASON_MAX)}…` : reason;
}

/**
 * US-003: the `fleet_thread_outcome` payload as the subscriber reads it back. A valid object answers its own six
 * fields; a payload missing an identifier, the note or the requester's id is null, as is one whose requester type is
 * neither USER nor AGENT and one whose `wake` is not a boolean — the column is unconstrained JSON, so nothing here
 * is asserted on trust.
 */
export function parseThreadOutcomePayload(raw: unknown): ThreadOutcomePayload | null {
  if (!isObject(raw)) return null;
  const { eventId, threadId, projectId, note, wake, requester } = raw;
  if (!isText(eventId) || !isText(threadId) || !isText(projectId) || !isText(note)) return null;
  if (typeof wake !== 'boolean') return null;
  if (!isObject(requester)) return null;
  const { type, id } = requester;
  if (type !== 'USER' && type !== 'AGENT') return null;
  if (!isText(id)) return null;
  return { eventId, threadId, projectId, note, wake, requester: { type, id } };
}
