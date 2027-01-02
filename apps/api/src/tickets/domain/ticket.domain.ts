import type { WorkFacts } from '../ticket-work';
import type { TicketStatus, TicketType, Priority } from '../../common/enums';
import type { IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';

export const TICKET_REPOSITORY = Symbol('TICKET_REPOSITORY');

export interface TicketProject {
  id: string;
  slug: string;
  key: string;
  gitRemoteUrl: string | null;
  autoIndexOnClose: boolean;
  deletedAt: Date | null;
}

export interface TicketLabel {
  label: {
    id: string;
    projectId: string;
    name: string;
    color: string | null;
  };
}

export interface TicketLink {
  id: string;
  ticketId: string;
  url: string;
  provider: string | null;
  externalRef: string | null;
  linkType: string | null;
  source?: string;
  jobId?: string | null;
  prNumber: number | null;
  prState: string | null;
  prUpdatedAt: Date | null;
  createdAt: Date;
}

export interface TicketAssignee {
  kind: 'user' | 'agent';
  id: string;
  name: string;
}

/** S5b US-005: a ticket named by id and by its human ref (`KEY-N`), for callers that resolve many at once. */
export interface TicketRefRecord {
  id: string;
  ref: string;
}

export interface TicketDomain {
  id: string;
  projectId: string;
  number: number;
  type: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  assignedToUserId: string | null;
  assignedToAgentId: string | null;
  createdByUserId: string | null;
  createdByAgentId: string | null;
  gitRefVersion: string | null;
  gitRefFile: string | null;
  gitRefLine: number | null;
  /** M11: `owner/repo#N` for a ticket imported from a VCS issue; null for every other ticket. */
  externalVcsId?: string | null;
  /**
   * B3: the repository identity the issue was imported from (`provider:host/owner/name`), so the classic
   * auto-PR resolves exactly that repository's record even when another one shares its owner and name.
   * Null for a ticket no repository imported, and for rows imported before the identity existed.
   */
  externalVcsRepo?: string | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  labels?: TicketLabel[];
  links?: TicketLink[];
  /** M26: resolved name-only assignee; null when unassigned; undefined when not loaded. */
  assignee?: TicketAssignee | null;
}

export interface TicketListFilters {
  projectId: string;
  status?: TicketStatus;
  type?: TicketType;
  priority?: Priority;
  assignedToUserId?: string;
  assignedToAgentId?: string;
  unassigned?: boolean;
  /** S5b US-003 1b-R3: case-insensitive substring match on the title, used by the koda tool search and the REST `search` query. */
  titleContains?: string;
  /** `number` (the default) is oldest first. `open_first` is for a board: open tickets, then finished ones, each newest first. */
  order?: TicketOrder;
}

/** What the work on an open ticket does now (`summarizeWork`). */
export interface TicketWork {
  kind: 'questions' | 'running' | 'waiting' | 'failed';
  /** The step or command that runs or failed; for `waiting`, the state of the flow. */
  step: string | null;
  /** How many questions wait for an answer. */
  count: number | null;
  at: Date;
  jobId: string | null;
  flowId: string | null;
}

export const TICKET_ORDERS = ['number', 'open_first'] as const;
export type TicketOrder = (typeof TICKET_ORDERS)[number];

export interface CreateTicketData {
  projectId: string;
  number: number;
  type: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  createdByUserId: string | null;
  createdByAgentId: string | null;
}

export interface UpdateTicketData {
  title?: string;
  description?: string;
  priority?: string;
  type?: TicketType;
  status?: string;
}

export interface AssignTicketData {
  assignedToUserId: string | null;
  assignedToAgentId: string | null;
}

export interface ITicketRepository {
  findProjectBySlug(slug: string): Promise<TicketProject | null>;
  findLatestStatusChangeActor(
    ticketId: string,
    toStatus: TicketStatus,
  ): Promise<{ type: 'USER' | 'AGENT'; id: string } | null>;
  findLastTicketInProject(projectId: string): Promise<{ number: number } | null>;
  createTicket(data: CreateTicketData): Promise<TicketDomain>;
  /** The active job or live flow that works on the ticket, or null. */
  findLiveWork(ticketId: string): Promise<{ kind: 'job' | 'flow'; id: string } | null>;
  /** The work facts of up to one page of tickets, in two queries. A ticket without any has no entry. */
  findWorkFacts(ticketIds: readonly string[], read: { jobs: boolean; flows: boolean }): Promise<Map<string, Pick<WorkFacts, 'job' | 'flow'>>>;
  findTicketPage(filters: TicketListFilters, page: IPageOption): Promise<IPageResult<TicketDomain>>;
  findTicketByProjectAndNumber(projectId: string, number: number): Promise<TicketDomain | null>;
  findTicketById(id: string): Promise<TicketDomain | null>;
  updateTicket(id: string, data: UpdateTicketData): Promise<TicketDomain | null>;
  assignTicket(id: string, data: AssignTicketData): Promise<TicketDomain | null>;
  softDeleteTicket(id: string): Promise<TicketDomain | null>;
  findTicketByRefRaw(projectSlug: string, ref: string): Promise<TicketDomain | null>;
  /**
   * H5: resolve a ticket ref (KEY-N or CUID) strictly within one project.
   * KEY-N prefix must equal projectKey; CUIDs are looked up with a projectId
   * constraint; soft-deleted tickets are excluded unless includeDeleted.
   */
  findTicketScoped(
    projectId: string,
    projectKey: string,
    ref: string,
    opts?: { includeDeleted?: boolean },
  ): Promise<TicketDomain | null>;
  /**
   * M3: conditional status write. Updates the ticket to `to` only when its
   * current status is still `from`; returns the fresh row, or null when no
   * row matched (stale read — another writer transitioned the ticket).
   */
  updateTicketStatusIf(id: string, from: string, to: string): Promise<TicketDomain | null>;
  /**
   * S4c US-004: the assignee's account state, not just its existence — a
   * disabled account can never be assigned a ticket.
   */
  findUserById(id: string): Promise<{ id: string; disabled: boolean } | null>;
  /**
   * S4c US-004: the agent's id plus its lifecycle status; an OFFLINE agent
   * cannot be assigned a ticket.
   */
  findAgentById(id: string): Promise<{ id: string; status: string } | null>;
  /**
   * S4c US-004: whether the agent may be assigned a ticket in the project.
   * Assignment requires a source in both scoping modes.
   *
   * Permissions P1b US-003: the source is the agent's access sources — its
   * `AgentProject` roster row unioned with its PROJECT-scope bindings — not the
   * roster row alone.
   */
  isAgentOnProjectRoster(projectId: string, agentId: string): Promise<boolean>;
  /**
   * S4c US-004: serializes ticket assignment against roster removal for one
   * project — an agent-binding removal takes the same lock
   * (`MembershipService.removeBinding`). Call only inside `txManager.run`: the
   * advisory lock is released at COMMIT/ROLLBACK.
   */
  lockProjectAgents(projectId: string): Promise<void>;
  /**
   * S5b US-005: the ref (`KEY-N`) of every named ticket that lives in `projectId` and is not
   * soft-deleted, in one read. An id of another project, of a deleted ticket or of no ticket at
   * all is simply absent from the answer — never resolved to a foreign ref.
   */
  findTicketRefs(projectId: string, ids: string[]): Promise<TicketRefRecord[]>;
  /**
   * Fleet C9 follow-up (#231): true when the ticket is already owned by fleet
   * work — a fleet-sourced `pr` link exists, or a non-terminal FleetJobTicket is
   * linked. The classic VERIFIED auto-PR yields to fleet so one ticket never
   * ends up with two open PRs.
   */
  hasFleetOwnership(ticketId: string): Promise<boolean>;
  /**
   * Permissions P1 US-006: true when the ticket already carries a pull-request link from any
   * source — `vcs`, `fleet` or one a human added. The classic VERIFIED auto-PR asks before
   * creating, so a retried or stale-approved transition cannot open a second PR for the same work.
   */
  hasPrLink(ticketId: string): Promise<boolean>;
}
