import { mkdir } from 'node:fs/promises';
import {
  AgentSessionError,
  createAgentSession,
  createFileTranscriptStore,
  nativeBackend,
  resumeAgentSession,
  type AgentSession,
  type CreateAgentSessionOptions,
  type CredentialSource,
  type NativeBackendOptions,
  type SessionBackend,
  type TranscriptStore,
} from '@nathapp/nax-agent';
import { acpBackend, type AcpBackendOptions } from '@nathapp/nax-agent-acp/client';
import { createSearchBackend, createSessionWeb, type WebExposure } from '@nathapp/nax-agent/web';
import { buildThreadWeb, selectSearchBackend, type SearchBackendFactory, type ThreadSearchStatus, type ThreadWebPieces } from './web/session-web';
import { buildThreadMcp, type BuiltThreadMcp, type CollectedMcpCatalog, type ThreadMcpAccess, type ThreadMcpInput, type ThreadMcpStatus } from './mcp/session-mcp';
import type { ThreadAssign, ThreadBackend, ThreadFailReason } from '@nathapp/fleet-protocol';
import type { ToolProvider } from '@nathapp/nax-agent';
import type { AcpModelVariantStore } from '../capabilities/acp-model-variant-store';
import { CREDENTIAL_ENV_VARS } from '../credentials/credential-env';
import type { ProcessRecorder } from '../daemon/owned-processes';
import type { ProviderOAuthKeyAnswer } from '../credentials/provider-key-cache';
import { errorMessage } from '../errors';
import { helperCommand } from '../self-command';
import { threadTranscriptDir } from './thread-paths';
import { moveThreadRecord, ThreadRecordsError, THREAD_RECORDS_REASON } from './thread-records';
import type { NativeModelSet } from './native-models';
import type { ThreadWorktreeLease } from './thread-worktree-owners';

type AcpThreadBackend = Extract<ThreadBackend, { kind: 'acp' }>;

interface AgentSessionFactory {
  createAgentSession: typeof createAgentSession;
  /** Optional seam for session web wiring; production uses nax-agent's public web factories. */
  createSessionWeb?: typeof createSessionWeb;
  createSearchBackend?: SearchBackendFactory;
  resumeAgentSession: typeof resumeAgentSession;
  nativeBackend: typeof nativeBackend;
  /** thread-agents-modes US-003: the ACP backend factory. Absent in a spec: production's factory is used. */
  acpBackend?: typeof acpBackend;
  createFileTranscriptStore: typeof createFileTranscriptStore;
  /** thread-mcp US-014: the session's MCP build. Absent: production's `buildThreadMcp`. */
  buildThreadMcp?: typeof buildThreadMcp;
}

export interface ThreadSessionFactoryOptions {
  homeDir: string;
  naxHome: string;
  nativeModels: () => Promise<NativeModelSet>;
  /** The runner's files no command of an `ask` or `full` session may read, listed afresh at each open. */
  privatePaths: () => Promise<readonly string[]>;
  agent?: AgentSessionFactory;
  /**
   * US-011: this runner's own argv, prepended to the `provider-cred` exec helper a native session is opened with.
   * Optional so an existing construction keeps working: it defaults to `helperCommand()`.
   */
  selfCommand?: readonly string[];
  /**
   * #518: the daemon's process ledger. An ACP agent is launched by the ACP client (not nax-agent's runtime), so its
   * process reaches the ledger through the backend's `onProcess` hooks. Absent: the ACP options carry no hooks.
   */
  processes?: ProcessRecorder;
  /**
   * cursor-reasoning-efforts US-006: the (bare name, effort) to exact-id table the last Cursor probe recorded. Absent
   * (a runner that never probes ACP agents): every pair is forwarded unchanged, exactly as before.
   */
  acpModelVariants?: AcpModelVariantStore;
}

/**
 * US-011: what a native session needs from the runner's provider-key vault. `socket` is the job epoch's provider-key
 * socket, and `granted` answers whether koda resolves a key for a provider for this thread's scope (the broker's own
 * lookup — the same one the socket answers — so the decision and the hand-out can never disagree).
 */
export interface ThreadProviderKeys {
  readonly socket: string;
  granted(providerId: string): Promise<boolean>;
  /** Resolves the current key only when a search is performed; never retain key bytes at session open. */
  key?(providerId: string): Promise<string | undefined>;
  /** OAuth-only keys: a refused access token is renewed by fingerprint, not by the static socket lookup. */
  oauthKey?(providerId: string, opts: { refused: boolean }): Promise<ProviderOAuthKeyAnswer>;
}

export interface ThreadWebInput {
  remoteHosts: readonly string[];
  snapshot?: import('@nathapp/nax-agent/web').WebExposureRestore;
}

/**
 * thread-mcp US-014: what a session keeps of its MCP build — the status a person reads, and the disposal of
 * the pool that backs the providers. The pool lives as long as the session: a caller that ends the session
 * closes this, and the factory closes it itself when the open that built it fails.
 */
export interface SessionMcpComposer extends ThreadMcpAccess {
  model: string;
  workdir: string;
}

export interface SessionMcp {
  readonly status: ThreadMcpStatus;
  readonly catalog?: readonly CollectedMcpCatalog[];
  readonly composer?: SessionMcpComposer;
  close(): Promise<void>;
}

export interface OpenThreadSessionOptions {
  jobId: string;
  thread: ThreadAssign;
  worktree: string;
  tools: CreateAgentSessionOptions['tools'];
  approvalTimeoutSec: number;
  /** Ends transcript access after finalization or a halt. */
  transcriptSignal?: AbortSignal;
  worktreeLease?: ThreadWorktreeLease;
  /**
   * US-011: the job's provider keys, when this runner serves any. Absent (a runner without a vault, or a job whose
   * socket could not be served) keeps today's backend options: nax's process-wide store — the machine's own
   * credentials — serves the session.
   */
  providerKeys?: ThreadProviderKeys;
  web?: ThreadWebInput;
  /**
   * thread-mcp US-014: the project's MCP servers for this session. A native session builds them beside the web
   * tools it already had; an ACP session ignores this, because its agent reads its own MCP configuration.
   */
  mcp?: ThreadMcpInput;
  /**
   * The thread's variables, asked for by the caller for this open. Secret: they reach the commands of a native
   * `ask` or `full` session and nothing else, and no other session, agent or server is given them.
   */
  commandEnv?: Readonly<Record<string, string>>;
}

export type OpenThreadSessionResult =
  | {
    ok: true;
    session: AgentSession;
    resumed: boolean;
    /** The native model chosen locally when the assignment requested Auto. */
    resolvedModel?: string;
    web?: { exposure: WebExposure; search: ThreadSearchStatus };
    mcp?: SessionMcp;
  }
  | { ok: false; reason: ThreadFailReason | typeof THREAD_RECORDS_REASON };

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const EFFORT_RE = /^[a-z]{1,16}$/;
const MIN_APPROVAL_TIMEOUT_MS = 30_000;
const MAX_APPROVAL_TIMEOUT_MS = 3_600_000;
/** US-011, design §5.4: nax's schema maximum, so a thread's provider lookup gets the same bound a fleet job's does. */
const PROVIDER_CRED_TIMEOUT_MS = 60_000;

/**
 * The agent-session error code behind `error`, whatever prototype it carries. `instanceof` alone
 * misses an `AgentSessionError` built from a second copy of nax-agent (a compiled bundle or a
 * duplicated install), so the code — the contract — is read structurally as well.
 */
export function agentSessionCode(error: unknown): string | undefined {
  if (error instanceof AgentSessionError) return error.code;
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function failureReason(error: unknown): ThreadFailReason | typeof THREAD_RECORDS_REASON {
  if (error instanceof ThreadRecordsError) return THREAD_RECORDS_REASON;
  const code = agentSessionCode(error);
  if (code === 'AGENT_SESSION_AUTH_REQUIRED') return 'agent_not_logged_in';
  if (code === 'AGENT_SESSION_BACKEND_UNAVAILABLE') return 'backend_unavailable';
  return 'session_error';
}

/** nax-agent takes an integer in [30000, 3600000]; a non-finite request falls back to the floor. */
function approvalTimeoutMsFor(approvalTimeoutSec: number): number {
  const requested = Math.round(approvalTimeoutSec * 1000);
  if (!Number.isFinite(requested)) return MIN_APPROVAL_TIMEOUT_MS;
  return Math.min(MAX_APPROVAL_TIMEOUT_MS, Math.max(MIN_APPROVAL_TIMEOUT_MS, requested));
}

/**
 * The environment of an acting session's commands: the forge and identity variables the runner itself inherited are
 * removed, and the thread's own are set. nax-agent refuses both options for a `read` session, so it gets neither.
 */
function commandEnvironment(commandEnv: OpenThreadSessionOptions['commandEnv']): Pick<NativeBackendOptions, 'commandEnv' | 'stripEnvVars'> {
  return {
    stripEnvVars: [...CREDENTIAL_ENV_VARS],
    ...(commandEnv === undefined || Object.keys(commandEnv).length === 0 ? {} : { commandEnv }),
  };
}

/**
 * The sandbox of an acting session, without read access to `denyRead`: the web tools' one where the thread has them,
 * so its network rules stay. nax-agent fills its defaults into what is not set here.
 */
function actingSandbox(web: NativeBackendOptions['sandbox'], denyRead: readonly string[]): NonNullable<NativeBackendOptions['sandbox']> {
  return { ...web, filesystem: { ...web?.filesystem, denyRead: [...(web?.filesystem?.denyRead ?? []), ...denyRead] } };
}

/**
 * thread-agents-modes US-003: the ACP backend's own options, exactly as `nax chat` opens an agent — unsandboxed on the
 * runner host, with the runner's environment — plus the model and effort the caller resolved for this open.
 *
 * cursor-reasoning-efforts US-006: `resolved` is the pair the variant store answered with, not the thread's own. An
 * exact id already names its reasoning level, so it carries no `effort`; an unlisted pair forwards both as before.
 */
function acpBackendOptions(backend: AcpThreadBackend, processes: ProcessRecorder | undefined, resolved: { model?: string; effort?: string }): AcpBackendOptions {
  return {
    agent: backend.agent,
    allowUnsandboxed: true,
    inheritEnv: true,
    ...(resolved.model === undefined ? {} : { model: resolved.model }),
    ...(resolved.effort === undefined ? {} : { effort: resolved.effort }),
    // #518: the ACP client launches every agent process (a reconnect's too) detached, so each leads its own group.
    ...(processes === undefined ? {} : {
      onProcess: {
        spawned: (pid: number) => { processes.spawned(pid, { group: true, source: 'acp' }); },
        exited: (pid: number) => { processes.exited(pid); },
      },
    }),
  };
}

export class ThreadSessionFactory {
  private readonly agent: AgentSessionFactory;
  private readonly acp: typeof acpBackend;
  /** thread-mcp US-014: the session's MCP build, production's unless a spec injected one. */
  private readonly buildMcp: typeof buildThreadMcp;
  /** US-011: the argv the exec helper runs the runner again with. */
  private readonly self: readonly string[];
  private readonly transcriptTails = new Map<string, Promise<void>>();

  constructor(private readonly options: ThreadSessionFactoryOptions) {
    this.agent = options.agent ?? {
      createAgentSession,
      resumeAgentSession,
      nativeBackend,
      createFileTranscriptStore,
    };
    // The ACP factory is the one dependency from another package (nax-agent-acp), so a spec that injects the
    // nax-agent functions alone still opens an `acp` thread through production's factory.
    this.acp = this.agent.acpBackend ?? acpBackend;
    this.buildMcp = this.agent.buildThreadMcp ?? buildThreadMcp;
    this.self = options.selfCommand ?? helperCommand();
  }

  async open(input: OpenThreadSessionOptions): Promise<OpenThreadSessionResult> {
    // The pool a build made, held outside the guard so a failure after it closes what no session will own.
    let built: BuiltThreadMcp | undefined;
    // The whole body is guarded: `thread` and `backend` arrive over the wire, so a malformed assign
    // and a rejecting `nativeModels()` must resolve to a failure reason, not escape as a rejection.
    try {
      const { thread } = input;
      // thread-agents-modes US-003: an ACP thread opens through the ACP factory. Its model is the agent's, not a
      // native id, so `nativeModels()` has nothing to say about it and is never consulted. Its MCP servers are the
      // agent's own configuration (thread-mcp US-014), so no pool is built for it either.
      if (thread.backend.kind === 'acp') {
        if (!SESSION_ID_RE.test(thread.threadId)) return { ok: false, reason: 'session_error' };
        // cursor-reasoning-efforts US-006: a Cursor id carries its settings, so a bare name that matches several ids
        // cannot be opened by nax-agent-acp. The probe's table answers which exact id this pair is; a keyed model with
        // no resolvable effort is refused here rather than guessed, and anything else (another agent, a singleton
        // name, a runner with no table yet) is forwarded unchanged, leaving nax-agent-acp's own refusal in place.
        const variants = this.options.acpModelVariants;
        const resolution = variants?.resolve(thread.backend.agent, thread.backend.model, thread.backend.effort);
        if (resolution?.kind === 'refused') return { ok: false, reason: 'model_unknown' };
        const resolved = resolution?.kind === 'exact'
          ? { model: resolution.id }
          : {
            ...(thread.backend.model === undefined ? {} : { model: thread.backend.model }),
            ...(thread.backend.effort === undefined ? {} : { effort: thread.backend.effort }),
          };
        return await this.start(input, this.acp(acpBackendOptions(thread.backend, this.options.processes, resolved)));
      }

      const models = await this.options.nativeModels();
      const model = thread.backend.model ?? models.defaultModel;
      if (model === null || model === undefined || !models.models.includes(model)) {
        return { ok: false, reason: 'model_unknown' };
      }
      const effort: unknown = thread.backend.effort;
      if (effort !== undefined && (typeof effort !== 'string' || !EFFORT_RE.test(effort))) {
        return { ok: false, reason: 'model_unknown' };
      }
      if (!SESSION_ID_RE.test(thread.threadId)) return { ok: false, reason: 'session_error' };

      // US-011: the provider lookup comes after every existing validation, so an unknown model, an invalid effort
      // or an unusable thread id fails exactly as before and never waits on the vault.
      const credentials = await this.credentialSource(model, input.providerKeys);
      // Search selection follows model credential resolution: a namespaced model and the search backend can
      // independently query grants, while a key is only requested later by nax-agent for an actual search.
      const selectedSearch = input.web === undefined ? undefined : await selectSearchBackend(
        thread.web,
        input.providerKeys,
        this.agent.createSearchBackend ?? createSearchBackend,
      );
      const web = input.web === undefined || selectedSearch === undefined ? undefined : buildThreadWeb(
        input.web,
        selectedSearch,
        thread.web,
        this.agent.createSessionWeb ?? createSessionWeb,
      );
      // US-014: the MCP servers are built before the session, so the tool list a session opens with is the one
      // the prewarm froze. A build that throws degrades to no MCP and leaves its warning; it never fails the open.
      built = await this.startMcp(input);
      // The web tools and the MCP tools are one list, web first. With MCP and no `thread.web` the list holds the
      // MCP providers alone; an exposure-only open has no web tools to list, and so no list at all.
      const toolProviders: readonly ToolProvider[] = [
        ...(web !== undefined && thread.web !== undefined ? [web.provider] : []),
        ...(built?.providers ?? []),
      ];
      const acting = thread.mode === 'ask' || thread.mode === 'full';
      const sandbox = acting ? actingSandbox(web?.sandbox, await this.options.privatePaths()) : web?.sandbox;
      const backendOptions = {
        ...(acting ? { allowUnsandboxed: true } : {}),
        // thread-agents-modes (branch fix B2): nax-agent resolves `bashApproval` to `gated` whatever the profile, so
        // `full` — the no-prompts mode — has to ask for `raw` explicitly or every Bash call would wait for a decision.
        // `ask` keeps gated, which its profile requires (a non-gated mode would run Bash without asking).
        ...(thread.mode === 'full' ? { bashApproval: 'raw' as const } : {}),
        ...(acting ? commandEnvironment(input.commandEnv) : {}),
        model: effort === undefined ? model : `${model}[${effort}]`,
        ...(models.catalogOverrides === undefined || models.catalogOverrides.length === 0 ? {} : { catalogOverrides: models.catalogOverrides }),
        carryHistoryAcrossModels: true,
        todo: true,
        hostPorts: {
          protectedPaths: {
            gitExcludePathspecs: [],
            gitIgnorePatterns: [],
            credentialDir: this.options.naxHome,
          },
          ...(web === undefined ? {} : { webExposure: web.guard }),
        },
        ...(sandbox === undefined ? {} : { sandbox }),
        ...(toolProviders.length === 0 ? {} : { toolProviders }),
        ...(credentials === undefined ? {} : { credentials }),
      } satisfies NativeBackendOptions;
      return await this.start(input, this.agent.nativeBackend(backendOptions), web, built, model);
    } catch (error) {
      // Whatever ended this open — a refused backend, a tool-name collision between providers, a resume that
      // failed — the pool the build made belongs to no session, so it is released before the answer. A close
      // that fails has nowhere to report: the open's own failure is the answer a person can act on.
      if (built !== undefined) await built.close().catch(() => undefined);
      return { ok: false, reason: failureReason(error) };
    }
  }

  /**
   * thread-mcp US-014: one session's MCP pool and providers, or nothing at all.
   *
   * A build that throws — an invalid provider id, an address the fetch refuses, a lock that cannot be read — must
   * never cost the thread its session: the thread runs without MCP and one lifecycle warning says why.
   */
  private async startMcp(input: OpenThreadSessionOptions): Promise<BuiltThreadMcp | undefined> {
    const mcp = input.mcp;
    if (mcp === undefined) return undefined;
    try {
      // The workdir is the session's own root, which is the key the pool connects against and the root a
      // provider is asked about — the caller never has to know it.
      return await this.buildMcp({ ...mcp, workdir: input.worktree });
    } catch (error) {
      mcp.warn(`MCP: could not start MCP servers: ${errorMessage(error)}`);
      return undefined;
    }
  }

  /**
   * US-011, design §5.5: the per-session credential source for a native session. The provider is the validated model
   * id's text before the first `/` — the same prefix nax's own model ids carry — and a model id with no prefix names no
   * provider, so it gets no koda key. A grant makes the session read its keys from the job's socket through the
   * `provider-cred` exec helper; without one the session opens without `credentials` and nax's process-wide store (the
   * machine's own) serves it, which is exactly how a runner with no vault behaves.
   *
   * A lookup that throws is treated as no grant: a thread must still open on the machine's own credentials rather than
   * fail because the vault hiccuped. A model switch inside one open session is deliberately not re-resolved — the
   * per-session source has no file fallback, so the next session open resolves it again.
   */
  private async credentialSource(model: string, providerKeys: ThreadProviderKeys | undefined): Promise<CredentialSource | undefined> {
    if (providerKeys === undefined) return undefined;
    const separator = model.indexOf('/');
    if (separator <= 0) return undefined;
    let granted = false;
    try {
      granted = await providerKeys.granted(model.slice(0, separator));
    } catch {
      return undefined;
    }
    if (!granted) return undefined;
    return {
      kind: 'exec',
      command: [...this.self, 'provider-cred', '--socket', providerKeys.socket],
      timeoutMs: PROVIDER_CRED_TIMEOUT_MS,
    };
  }

  /** Pending filesystem calls still own their paths during a daemon handover. */
  pendingTranscripts(): Promise<void> | undefined {
    if (this.transcriptTails.size === 0) return undefined;
    return Promise.all(this.transcriptTails.values()).then(() => undefined);
  }

  private transcriptStore(threadId: string, signal?: AbortSignal): TranscriptStore {
    const store = this.agent.createFileTranscriptStore(threadTranscriptDir(this.options.homeDir, threadId));
    // A timed-out adapter may finish a save or markTurn after its run has closed. Only this
    // thread's next store call waits for an admitted operation; other threads proceed independently.
    const access = <T>(operation: () => Promise<T>): Promise<T> => {
      if (signal?.aborted) return Promise.reject(signal.reason);
      const previous = this.transcriptTails.get(threadId) ?? Promise.resolve();
      const result = previous.then(() => {
        signal?.throwIfAborted();
        return operation();
      });
      const release = () => {
        if (this.transcriptTails.get(threadId) === done) this.transcriptTails.delete(threadId);
      };
      const done = result.then(release, release);
      this.transcriptTails.set(threadId, done);
      return result;
    };
    return {
      load: (id) => access(() => store.load(id)),
      save: (id, doc) => access(() => store.save(id, doc)),
      markTurn: (id, marker) => access(() => store.markTurn(id, marker)),
      retainFailed: (id) => access(() => store.retainFailed(id)),
      delete: (id) => access(() => store.delete(id)),
    };
  }

  /**
   * The session itself, on a backend the caller built: one set of options for native and ACP alike, then the
   * resume/create fallback. Errors escape to `open`, which maps the agent-session codes to a failure reason.
   */
  private async start(
    input: OpenThreadSessionOptions,
    backend: SessionBackend,
    web?: ThreadWebPieces,
    built?: BuiltThreadMcp,
    nativeModel?: string,
  ): Promise<OpenThreadSessionResult> {
    const { thread } = input;
    // The owner's alone from the start: nax-agent's store makes what is missing with the default mode. A folder that
    // cannot be made is left to the store, whose failure the session reports.
    await moveThreadRecord(this.options.homeDir, thread.threadId);
    await mkdir(threadTranscriptDir(this.options.homeDir, thread.threadId), { recursive: true, mode: 0o700 }).catch(() => undefined);
    const extra = {
      ...(thread.backend.model === undefined && nativeModel !== undefined ? { resolvedModel: nativeModel } : {}),
      ...(web === undefined ? {} : { web: { exposure: web.exposure, search: web.searchStatus } }),
      // The pool outlives this call by design: the caller closes it when it ends the session, and an open that
      // succeeds here hands it over rather than keeping a second owner.
      ...(built === undefined ? {} : {
        mcp: {
          status: built.status,
          ...(built.catalog === undefined ? {} : { catalog: built.catalog }),
          ...(built.composer === undefined || nativeModel === undefined ? {} : { composer: { ...built.composer, model: nativeModel, workdir: input.worktree } }),
          close: () => built.close(),
        },
      }),
    };
    const sessionOptions: CreateAgentSessionOptions = {
      backend: input.worktreeLease?.backend(backend, input.transcriptSignal) ?? backend,
      profile: thread.mode ?? 'read',
      workdir: input.worktree,
      instructions: thread.instructions,
      tools: input.tools,
      transcriptStore: this.transcriptStore(thread.threadId, input.transcriptSignal),
      approvalTimeoutMs: approvalTimeoutMsFor(input.approvalTimeoutSec),
      turnTimeoutSeconds: 900,
      // koda answers a thread ask with text only (`readAnswer` in thread-job-run.ts), never structured
      // `answers`, so nax-agent leaves `askChoices` off the ask port: ACP asks a choice form one field at a
      // time, native asks the rendered form once.
      choiceAnswers: 'text',
      metadata: { threadId: thread.threadId, jobId: input.jobId },
    };

    if (thread.resume) {
      try {
        const session = await this.agent.resumeAgentSession(thread.threadId, sessionOptions);
        return { ok: true, session, resumed: true, ...extra };
      } catch (error) {
        if (agentSessionCode(error) !== 'AGENT_SESSION_NOT_FOUND') throw error;
        const session = await this.agent.createAgentSession({ ...sessionOptions, sessionId: thread.threadId });
        return { ok: true, session, resumed: false, ...extra };
      }
    }

    try {
      const session = await this.agent.createAgentSession({ ...sessionOptions, sessionId: thread.threadId });
      return { ok: true, session, resumed: false, ...extra };
    } catch (error) {
      if (agentSessionCode(error) !== 'AGENT_SESSION_EXISTS') throw error;
      const session = await this.agent.resumeAgentSession(thread.threadId, sessionOptions);
      return { ok: true, session, resumed: true, ...extra };
    }
  }
}
