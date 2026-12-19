/** Runtime mirror of packages/fleet-protocol/src/threads.ts (fleet S5a); thread-jobs.spec.ts pins them equal. */
import type { ChatThreadKind, ThreadAgent, ThreadCommandType, ThreadWebSearchBackend } from '@nathapp/fleet-protocol';

export type {
  ThreadMcpCatalogResource, ThreadMcpCatalogPromptArgument, ThreadMcpCatalogPrompt, ThreadMcpCatalogLine, ThreadAcpModelEfforts,
  ThreadInputExpandedMention, ThreadInputExpandedLine,
  AcpProbeError, AcpProbeErrorCode, ChatThreadKind, ProjectRepoAssign, ProjectRepoUnavailable,
  ThreadAction, ThreadAcpOffer, ThreadAgent, ThreadAnswerPayload, ThreadAssign, ThreadBackend, ThreadBackends, ThreadCommandType,
  ThreadMode, ThreadImageRef, ThreadInputPayload, ThreadPublishedPr, ThreadPrError, ThreadPublishPayload, ThreadSkill, ThreadSkillSource, ThreadSteerPayload, ThreadWebAssign, ThreadWebSearchBackend,
} from '@nathapp/fleet-protocol';

export const THREAD_JOB_KIND = 'THREAD' as const;

/** Mirror of the package's CHAT_THREAD_KINDS (fleet S5b); thread-jobs.spec.ts pins them equal. */
export const CHAT_THREAD_KINDS: readonly ChatThreadKind[] = ['REPO', 'PROJECT', 'WORKSPACE'];

export const THREAD_STREAM = 'thread' as const;
export const THREAD_STREAM_LIMITS = { lineMaxBytes: 65_536, streamMaxBytes: 209_715_200 } as const;

/** Mirror of the package's THREAD_MCP_CATALOG_LIMITS; protocol.spec.ts pins runtime parity. */
export const THREAD_MCP_CATALOG_LIMITS = {
  lineMaxBytes: 60_000,
  maxServers: 50,
  maxResources: 200,
  maxPrompts: 100,
  maxArguments: 16,
  nameMaxChars: 128,
  uriMaxChars: 1024,
  descriptionMaxChars: 300,
} as const;

/** Mirror of the package's THREAD_INPUT_EXPANDED_LIMITS. */
export const THREAD_INPUT_EXPANDED_LIMITS = { maxMentions: 50, refMaxChars: 1200, noteMaxChars: 300 } as const;

/** Runtime mirror of the package's THREAD_PR_LIMITS; thread-jobs.spec.ts pins them equal. */
export const THREAD_PR_LIMITS = { maxBodyChars: 4000, maxUrlChars: 512, maxDetailChars: 500, maxNumber: 2_147_483_647 } as const;

export function isThreadKind(command: string): command is typeof THREAD_JOB_KIND {
  return command === THREAD_JOB_KIND;
}

/** Mirror of the package's THREAD_COMMAND_TYPES (fleet S5a); thread-jobs.spec.ts pins them equal. thread-steer appends
 *  `THREAD_STEER` after the five older commands, so their order never moves. */
export const THREAD_COMMAND_TYPES: readonly ThreadCommandType[] = ['THREAD_INPUT', 'THREAD_ANSWER', 'THREAD_STOP_TURN', 'THREAD_CLOSE', 'THREAD_PUBLISH', 'THREAD_STEER'];

export const THREAD_LIMITS = { messageMaxBytes: 32_768, maxNativeModels: 32, maxNativeCatalogModels: 256, maxAcpAgents: 8, maxArchivedThreadIds: 100, maxWorktrees: 100 } as const;

/** Mirror of the package's THREAD_IMAGE_LIMITS; the API runtime image does not ship workspace values. */
export const THREAD_IMAGE_LIMITS = {
  maxImages: 10,
  maxImageBytes: 3_932_160,
  maxMessageBytes: 15_728_640,
  maxUnattachedPerUser: 20,
  mimeTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
} as const;

/** Mirror of the package's PROJECT_CODE_LIMITS (fleet S5b); thread-jobs.spec.ts pins them equal. */
export const PROJECT_CODE_LIMITS = { maxRepos: 10, maxUnavailable: 50 } as const;

/** Mirror of the package's THREAD_WEB_SEARCH_BACKENDS; thread-jobs.spec.ts pins them equal. */
export const THREAD_WEB_SEARCH_BACKENDS: readonly ThreadWebSearchBackend[] = ['tavily', 'brave', 'exa', 'searxng'];

/** A native model id: starts alphanumeric, then letters, digits and `._:/@-`, at most 128 characters. */
export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;

/** Mirror of the package's ACP_MODEL_ID_RE (thread-agents-modes); thread-jobs.spec.ts pins them equal. */
export const ACP_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@=,[\]-]{0,127}$/;
/** Mirror of the package's ACP_EFFORT_RE; thread-jobs.spec.ts pins them equal. */
export const ACP_EFFORT_RE = /^[a-z0-9_-]{1,32}$/;
/** Mirror of the package's ACP_OFFER_LIMITS; thread-jobs.spec.ts pins them equal. */
export const ACP_OFFER_LIMITS = { maxEfforts: 8 } as const;
/** Mirror of ACP_PROBE_ERROR_CODES; thread-jobs.spec.ts pins it to the package. */
export const ACP_PROBE_ERROR_CODES = ['timeout', 'unavailable', 'error'] as const;
/** Mirror of ACP_PROBE_TIME_RE; thread-jobs.spec.ts pins it to the package. */
export const ACP_PROBE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** The ACP agents the API admits, mirroring the package's `ThreadAgent` union (thread-agents-modes US-001). */
export const THREAD_AGENTS: readonly ThreadAgent[] = ['claude', 'codex', 'cursor'];
