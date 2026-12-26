import type { ChatThreadKind, ThreadBackend, ThreadMode } from './thread-jobs';

/** What of a thread turn and its thread decides whether the session is given job variables. */
export interface ThreadVariableFacts {
  action: string;
  kind: ChatThreadKind;
  mode: ThreadMode;
  backendKind: ThreadBackend['kind'];
}

/** The facts of a thread session, the scope its variables are read in, and whether the thread is still open. */
export interface ThreadVariableScope extends ThreadVariableFacts {
  /** False once the thread is archived. Its job is cancelled only after that, so it can still hold its lease. */
  active: boolean;
  projectId: string;
  repoId: string | null;
}

/** Only a session that can act on a repository or a project, with koda's own agent, is given variables. */
export const threadTakesVariables = ({ action, kind, mode, backendKind }: ThreadVariableFacts): boolean =>
  action === 'SESSION'
  && (kind === 'REPO' || kind === 'PROJECT')
  && (mode === 'ask' || mode === 'full')
  && backendKind === 'native';
