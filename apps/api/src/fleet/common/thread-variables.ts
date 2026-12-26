import type { ChatThreadKind, ThreadBackend, ThreadMode } from './thread-jobs';

/** What of a thread turn and its thread decides whether the session is given job variables. */
export interface ThreadVariableFacts {
  action: string;
  kind: ChatThreadKind;
  mode: ThreadMode;
  backendKind: ThreadBackend['kind'];
}

/** Only a session that can act on a repository or a project, with koda's own agent, is given variables. */
export const threadTakesVariables = ({ action, kind, mode, backendKind }: ThreadVariableFacts): boolean =>
  action === 'SESSION'
  && (kind === 'REPO' || kind === 'PROJECT')
  && (mode === 'ask' || mode === 'full')
  && backendKind === 'native';
