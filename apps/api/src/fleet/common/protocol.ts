export type {
  AbandonPayload,
  ApprovalAnswerPayload,
  ApprovalOption,
  ApprovalRequestEventPayload,
  AssignPayload,
  BashMode,
  CallerRuling,
  CommandAck,
  CommandAckResult,
  ConfigEditMode,
  ConfigEditPayload,
  ConfigFileEdit,
  ConfigJobKind,
  ConfigJobOutcome,
  ConfigJobResult,
  DoneWorktree,
  FleetCommandOut,
  FleetCommandTypeName,
  FleetJobKindName,
  FleetJobStateName,
  GitIdentity,
  GitToken,
  GitTokenError,
  JobVariable,
  JobVariableError,
  JobVariableErrorReason,
  JobVariableGrant,
  JobVariableRequest,
  MaskedValue,
  MaskedValueError,
  MaskedValueErrorReason,
  MaskedValueRequest,
  MaskedVariable,
  EnrollRequest,
  EnrollResponse,
  InteractionCheck,
  JobAck,
  JobLeftovers,
  JobReport,
  LifecycleEventPayload,
  LogEventPayload,
  NaxPathGroup,
  NaxProtocol,
  ProfileNeeds,
  ProviderKeyError,
  ProviderKeyErrorReason,
  ProviderKeyGrant,
  ProviderKeyRequest,
  ReadoptPayload,
  RemovedWorktree,
  RuleOverrideAssign,
  RunnerArch,
  RunnerCapabilities,
  RunnerCredential,
  RunnerDiskUsage,
  RunnerEvent,
  RunnerEventType,
  RunnerExecutor,
  RunnerHousekeepingReport,
  RunnerIdentity,
  RunnerOs,
  SnapshotEventPayload,
  StateEventPayload,
  SyncRequest,
  SyncResponse,
  TokenRequest,
  WorktreeRemovalReason,
} from '@nathapp/fleet-protocol';

/**
 * Protocol versions this API accepts. Kept local (not imported from the package at
 * runtime) because the production image does not ship workspace packages; the spec
 * pins it to FLEET_PROTOCOL_VERSION.
 * v3 (S2a): the runner streams logs over PUT .../logs/:stream instead of log events.
 * v4 (S5a): thread jobs and their commands. The package stays at 3 until the runner ships (B3).
 */
export const SUPPORTED_FLEET_PROTOCOL_VERSIONS: readonly number[] = Object.freeze([1, 2, 3, 4]);

export function isSupportedProtocolVersion(value: unknown): value is number {
  return typeof value === 'number' && SUPPORTED_FLEET_PROTOCOL_VERSIONS.includes(value);
}

// Keep the persisted v4 acknowledgement readable across runner/API upgrades.
export const CANCEL_CUTOFF_DETAIL = 'cancel cutoff passed' satisfies typeof import('@nathapp/fleet-protocol').CANCEL_CUTOFF_DETAIL;

/** Mirror of the package's APPROVAL_TEXT_MAX_BYTES (protocol.spec pins them equal). */
export const APPROVAL_TEXT_MAX_BYTES = 12_288;
/** S1.5 §1.6, A3. */
export const DEFAULT_APPROVAL_TIMEOUT_SEC = 600;
export const MIN_APPROVAL_TIMEOUT_SEC = 30;
export const MAX_APPROVAL_TIMEOUT_SEC = 3600;
