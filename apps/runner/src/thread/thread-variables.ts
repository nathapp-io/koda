import type { ThreadAssign } from '@nathapp/fleet-protocol';
import { CANCELLED_REASON, type CredentialProvider } from '../credentials/broker';
import type { JobRow } from '../journal/types';

/** What a thread session opens with. `variables` is secret: for the session only, never logged, stored or kept. */
export type ThreadVariables =
  | { readonly ok: true; readonly variables: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly cancelled: boolean; readonly reason: string };

const NONE: ThreadVariables = { ok: true, variables: {} };

/** Only a session of a repository or project thread that may act, on the native backend, gets variables. */
function takesVariables({ action, kind = 'REPO', mode = 'read', backend }: ThreadAssign): boolean {
  return action === 'SESSION'
    && (kind === 'REPO' || kind === 'PROJECT')
    && (mode === 'ask' || mode === 'full')
    && backend.kind === 'native';
}

/**
 * The variables of a thread session, asked for afresh on every call: all of them, or the reason there are none to
 * open with. An API too old to serve threads answers `not_eligible`, which means the thread has no variables.
 */
export async function threadVariablesFor(
  row: JobRow,
  thread: ThreadAssign,
  credentials: Pick<CredentialProvider, 'jobVariables'>,
  isCancelled: () => boolean,
): Promise<ThreadVariables> {
  if (!takesVariables(thread)) return NONE;
  const answer = await credentials.jobVariables?.(row, isCancelled);
  if (answer === undefined) return NONE;
  if (answer.ok) return { ok: true, variables: answer.variables };
  if (answer.code === 'not_eligible') return NONE;
  return { ok: false, cancelled: answer.reason === CANCELLED_REASON, reason: answer.reason };
}
