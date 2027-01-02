import { Command } from 'commander';
import {
  ticketsControllerCreate,
  ticketsControllerFindAll,
  ticketsControllerFindByRef,
  ticketsControllerUpdate,
  ticketsControllerSoftDelete,
  ticketsControllerAssign,
  ticketsControllerVerify,
  ticketsControllerStart,
  ticketsControllerStop,
  ticketsControllerFix,
  ticketsControllerVerifyFix,
  ticketsControllerClose,
  ticketsControllerReject,
  ticketFleetJobsControllerList,
  ticketLinksControllerCreate,
  ticketLinksControllerFindAll,
  ticketLinksControllerRemove,
  labelsControllerAssignLabelFromHttp,
  labelsControllerRemoveLabelFromHttp,
  agentsControllerFindBySlug,
} from '../generated';
import type { AssignTicketDto, TicketFleetJobDto } from '../generated';
import { finishSuccess, table } from '../utils/output';
import { unwrap } from '../utils/api';
import { handleApiError } from '../utils/error';
import { requireForce } from '../utils/force';
import { withContext } from '../utils/context';
import { parsePositiveInt } from '../utils/parse-positive-int';
import { registerTicketWatch } from './ticket-watch';

type TicketRow = {
  ref?: string;
  number?: number;
  type: string;
  priority?: string;
  status: string;
  assignee?: { kind?: 'user' | 'agent'; id?: string; name?: string } | null;
  title: string;
};

interface TicketPage {
  records: TicketRow[];
  total: number;
  current: number;
  size: number;
  hasNext: boolean;
  hasPrev: boolean;
}

type TicketDetail = TicketRow & {
  id: string;
  description?: string;
  createdAt: string;
  updatedAt?: string;
  comments?: Array<{ author?: { name?: string }; type: string; body: string }>;
  links?: TicketLink[];
};

type TicketLink = {
  id: string;
  url: string;
  provider: string;
  externalRef: string;
  prState?: string | null;
  prNumber?: number | null;
  prUpdatedAt?: string | null;
  linkType?: string;
  title?: string | null;
};

const FAILED_STATES = new Set(['FAILED', 'ESCALATED', 'CRASHED']);

/**
 * Render a supplied-but-invalid ticket field for a validation message. An empty
 * string or a non-string JSON value (`false`, `0`) would otherwise print as
 * nothing, so show its JSON form and let the message name what was rejected.
 */
function describeSuppliedValue(value: unknown): string {
  if (typeof value === 'string' && value !== '') return value;
  return JSON.stringify(value) ?? String(value);
}

/**
 * Fleet C9 §5: the ticket's fleet jobs. A courtesy section: any failure (an older API without the
 * endpoint, a network error) shows the ticket without it rather than failing `ticket show`.
 */
async function fleetJobsOf(slug: string, ref: string): Promise<TicketFleetJobDto[]> {
  try {
    return unwrap<TicketFleetJobDto[]>(await ticketFleetJobsControllerList({ path: { slug, ref } })) ?? [];
  } catch {
    return [];
  }
}

function printFleetRuns(jobs: readonly TicketFleetJobDto[]): void {
  if (jobs.length === 0) return;
  console.log(`\nFleet runs:`);
  for (const job of jobs) {
    console.log(`  - ${job.command} ${job.feature} ${job.state} ${job.id} $${job.costUsd}`);
    if (job.resultBranch) console.log(`    branch ${job.resultBranch}${job.resultSha ? ` @ ${job.resultSha.slice(0, 7)}` : ''}`);
    if (job.resultPrUrl) console.log(`    PR ${job.resultPrUrl}`);
    const reason = job.escalationReason ?? job.stateReason;
    if (reason && FAILED_STATES.has(job.state)) console.log(`    reason: ${reason}`);
  }
}

export function ticketCommand(program: Command): void {
  const ticket = program.command('ticket');

  ticket.description('Manage tickets');

  ticket
    .command('create')
    .description('Create a new ticket')
    .option('--project <slug>', 'Project slug')
    .option('--type <type>', 'Ticket type (BUG|ENHANCEMENT|TASK|QUESTION)')
    .option('--title <title>', 'Ticket title')
    .option('--desc <description>', 'Ticket description')
    .option('--priority <priority>', 'Priority (LOW|MEDIUM|HIGH|CRITICAL)')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        const effectiveType = options.type ?? ctx.defaults?.type;
        // `unknown` on purpose: a project default is untrusted JSON, so a supplied
        // value is validated even when it is falsy (`''`, `false`, `0`). Only an
        // absent value (undefined/null) leaves the priority unspecified.
        const effectivePriority: unknown = options.priority ?? ctx.defaults?.priority;
        if (!options.title) {
          return handleApiError(new Error('Missing required option: --title is required'), { validationError: true });
        }
        if (!effectiveType) {
          return handleApiError(new Error('Missing required option: --type is required'), { validationError: true });
        }

        const validTypes = ['BUG', 'ENHANCEMENT', 'TASK', 'QUESTION'];
        if (!validTypes.includes(effectiveType)) {
          return handleApiError(new Error(`Invalid type ${effectiveType}. Valid values: ${validTypes.join(', ')}`), { validationError: true });
        }

        const validPriorities = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
        const prioritySupplied = effectivePriority !== undefined && effectivePriority !== null;
        if (prioritySupplied && !validPriorities.includes(effectivePriority as string)) {
          return handleApiError(new Error(`Invalid priority ${describeSuppliedValue(effectivePriority)}. Valid values: ${validPriorities.join(', ')}`), { validationError: true });
        }

        const response = await ticketsControllerCreate({
          body: {
            type: effectiveType as 'BUG' | 'ENHANCEMENT' | 'TASK' | 'QUESTION',
            title: options.title,
            description: options.desc,
            priority: effectivePriority as 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' | undefined,
          },
          path: { slug: ctx.projectSlug },
        });
        const ticketData = unwrap<{ ref?: string; number?: number }>(response);

        if (options.json) {
          console.log(JSON.stringify(ticketData, null, 2));
          return finishSuccess();
        } else {
          console.log(`✓ Ticket created successfully: ${ticketData.ref || `KODA-${ticketData.number}`}`);
          return finishSuccess();
        }
      } catch (err: unknown) {
        handleApiError(err);
      }
    });

  ticket
    .command('list')
    .description('List tickets')
    .option('--project <slug>', 'Project slug')
    .option('--status <status>', 'Filter by status')
    .option('--type <type>', 'Filter by type')
    .option('--priority <priority>', 'Filter by priority')
    .option('--assigned-to <user-id>', 'Filter by user ID or self')
    .option('--unassigned', 'Show only unassigned tickets')
    .option('--page <number>', 'Page number (1-based)', parsePositiveInt, 1)
    .option('--size <number>', 'Tickets per page (1-100)', parsePositiveInt, 20)
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        const response = await ticketsControllerFindAll({
  path: { slug: ctx.projectSlug },
  query: { status: options.status, type: options.type, priority: options.priority, assignedTo: options.assignedTo, unassigned: options.unassigned ? true : undefined, current: options.page, size: options.size }
  });
        const page = unwrap<TicketPage>(response);
        const items = page.records ?? [];

        if (options.json) {
          console.log(JSON.stringify(items, null, 2));
        } else {
          const rows = items.map((t) => [
            String(t.ref ?? `KODA-${t.number}`),
            String(t.type),
            String(t.priority || ''),
            String(t.status),
            String(t.assignee?.name || '—'),
            String(t.title),
          ]);
          table(['#', 'Type', 'Priority', 'Status', 'Assignee', 'Title'], rows);
          if (page.hasNext) {
            console.log(`\nShowing page ${page.current} (${items.length} of ${page.total}). More: --page ${page.current + 1}`);
          }
        }

        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err);
      }
    });

  ticket
    .command('mine')
    .description('List tickets assigned to me')
    .option('--project <slug>', 'Filter by project')
    .option('--status <status>', 'Filter by status')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        const items: TicketRow[] = [];
        for (let current = 1; ; current += 1) {
          const page = unwrap<TicketPage>(await ticketsControllerFindAll({
            path: { slug: ctx.projectSlug },
            query: { status: options.status, assignedTo: 'self', current },
          }));
          items.push(...page.records);
          if (!page.hasNext) break;
        }

        if (options.json) {
          console.log(JSON.stringify(items, null, 2));
        } else {
          const rows = items.map((t) => [
            String(t.ref ?? `KODA-${t.number}`),
            String(t.type),
            String(t.priority || ''),
            String(t.status),
            String(t.assignee?.name || '—'),
            String(t.title),
          ]);
          table(['#', 'Type', 'Priority', 'Status', 'Assignee', 'Title'], rows);
        }

        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err);
      }
    });

  ticket
    .command('show <ref>')
    .description('Show ticket details')
    .option('--project <slug>', 'Project slug')
    .option('--json', 'Output as JSON')
    .action(async (ref: string, options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        const response = await ticketsControllerFindByRef({ path: { slug: ctx.projectSlug, ref }});
        const ticketData = unwrap<TicketDetail>(response);
        const fleetJobs = await fleetJobsOf(ctx.projectSlug, ref);

        if (options.json) {
          console.log(JSON.stringify({ ...ticketData, fleetJobs }, null, 2));
        } else {
          console.log(`\n${'Ticket Details'}:`);
          console.log(`ID: ${ticketData.id}`);
          console.log(`Reference: ${ticketData.ref ?? `KODA-${ticketData.number}`}`);
          console.log(`Type: ${ticketData.type}`);
          console.log(`Title: ${ticketData.title}`);
          if (ticketData.description) {
            console.log(`Description: ${ticketData.description}`);
          }
          console.log(`Status: ${ticketData.status}`);
          console.log(`Priority: ${ticketData.priority || 'N/A'}`);
          console.log(`Assignee: ${ticketData.assignee?.name || 'Unassigned'}`);
          console.log(`Created: ${ticketData.createdAt}`);
          console.log(`Updated: ${ticketData.updatedAt}`);

          if (ticketData.comments && ticketData.comments.length > 0) {
            console.log(`\nComments:`);
            for (const comment of ticketData.comments) {
              const author = comment.author?.name || 'Unknown';
              console.log(`  - ${author} (${comment.type}): ${comment.body}`);
            }
          }

          if (ticketData.links && ticketData.links.length > 0) {
            // Group links by linkType
            const branches = ticketData.links.filter(l => l.linkType === 'branch');
            const commits = ticketData.links.filter(l => l.linkType === 'commit');
            const pullRequests = ticketData.links.filter(l => l.linkType === 'pr' || (!l.linkType && l.prNumber));

            if (branches.length > 0) {
              console.log(`\nBranches:`);
              for (const link of branches) {
                console.log(`  - ${link.externalRef || link.url}`);
              }
            }

            if (commits.length > 0) {
              console.log(`\nCommits:`);
              for (const link of commits) {
                const sha = link.url.split('/').pop()?.slice(0, 7) || link.url;
                const summary = link.title || link.externalRef || link.url;
                console.log(`  - ${sha} - ${summary}`);
              }
            }

            if (pullRequests.length > 0) {
              console.log(`\nPull Requests:`);
              for (const link of pullRequests) {
                let linkStr = `  - ${link.url} (${link.provider})`;
                if (link.externalRef) {
                  linkStr += ` [${link.externalRef}]`;
                }
                if (link.prState) {
                  linkStr += ` [${link.prState}]`;
                }
                console.log(linkStr);
              }
            }
          }

          printFleetRuns(fleetJobs);
        }

        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, { notFoundMessage: `Ticket not found: ${ref}` });
      }
    });

  ticket
    .command('verify <ref>')
    .description('Verify a ticket (CREATED → VERIFIED)')
    .option('--project <slug>', 'Project slug')
    .option('--comment <text>', 'Verification comment')
    .option('--json', 'Output as JSON')
    .action(async (ref: string, options) => {
      try {
        if (!options.comment) {
          handleApiError(new Error('Comment is required'), { validationError: true });
        }

        const ctx = await withContext({ projectSlug: options.project });

        await ticketsControllerVerify({
  body: { body: options.comment },
  path: { slug: ctx.projectSlug, ref }
  });
        console.log(`✓ Ticket verified successfully`);
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, { notFoundMessage: `Ticket not found: ${ref}` });
      }
    });

  ticket
    .command('assign <ref>')
    .description('Assign a ticket to an agent (--to/--agent) or user (--user), or unassign with --unassign')
    .option('--project <slug>', 'Project slug')
    .option('--to <agent-slug>', 'Assign to agent by slug')
    .option('--agent <agent-slug>', 'Deprecated alias for --to')
    .option('--user <user-id>', 'Assign to user by ID (CUID)')
    .option('--unassign', 'Remove the current assignee')
    .option('--json', 'Output as JSON')
    .action(async (ref: string, options) => {
      try {
        const requestedTarget = options.to ?? options.agent;

        if (requestedTarget && options.user) {
          handleApiError(new Error('Specify only one of --to/--agent or --user'), { validationError: true });
        }
        if (options.unassign && (requestedTarget || options.user)) {
          handleApiError(new Error('--unassign cannot be combined with --to/--agent/--user'), { validationError: true });
        }

        const ctx = await withContext({ projectSlug: options.project });

        // BUG-10: resolve the agent slug to its ID so the runtime API
        // (which only accepts agentId/userId) actually assigns the target.
        const requestBody: AssignTicketDto = {};
        if (requestedTarget) {
          const agent = unwrap<{ id: string }>(
            await agentsControllerFindBySlug({ path: { slug: requestedTarget }}),
          );
          requestBody.agentId = agent.id;
        } else if (options.user) {
          requestBody.userId = options.user;
        }

        const response = await ticketsControllerAssign({
  body: requestBody,
  path: { slug: ctx.projectSlug, ref }
  });
        const ticketData = unwrap<TicketRow>(response);

        if (options.json) {
          console.log(JSON.stringify(ticketData, null, 2));
        } else if (requestedTarget) {
          console.log(`✓ Ticket assigned to agent '${requestedTarget}'`);
        } else if (options.user) {
          console.log(`✓ Ticket assigned to user '${options.user}'`);
        } else {
          console.log(`✓ Ticket unassigned`);
        }

        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, { notFoundMessage: `Agent or ticket not found` });
      }
    });

  ticket
    .command('start <ref>')
    .description('Start a ticket (CREATED or VERIFIED → IN_PROGRESS)')
    .option('--project <slug>', 'Project slug')
    .option('--json', 'Output as JSON')
    .action(async (ref: string, options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        await ticketsControllerStart({ path: { slug: ctx.projectSlug, ref }});
        console.log(`✓ Ticket started successfully`);
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, { notFoundMessage: `Ticket not found: ${ref}` });
      }
    });

  ticket
    .command('stop <ref>')
    .description('Stop work on a ticket (IN_PROGRESS → VERIFIED); refused while a job or a flow still works on it')
    .option('--project <slug>', 'Project slug')
    .option('--comment <text>', 'Why the work stops (optional)')
    .option('--json', 'Output as JSON')
    .action(async (ref: string, options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        await ticketsControllerStop({
          body: { ...(options.comment ? { body: options.comment } : {}) },
          path: { slug: ctx.projectSlug, ref },
        });
        console.log(`✓ Work on the ticket stopped`);
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, { notFoundMessage: `Ticket not found: ${ref}` });
      }
    });

  ticket
    .command('fix <ref>')
    .description('Submit a fix for a ticket (IN_PROGRESS → VERIFY_FIX)')
    .option('--project <slug>', 'Project slug')
    .option('--comment <text>', 'Fix report comment')
    .option('--git-ref <ref>', 'Git reference (e.g. branch or commit)')
    .option('--json', 'Output as JSON')
    .action(async (ref: string, options) => {
      try {
        if (!options.comment) {
          handleApiError(new Error('Comment is required'), { validationError: true });
        }

        const ctx = await withContext({ projectSlug: options.project });

        await ticketsControllerFix({
  body: { body: options.comment },
  path: { slug: ctx.projectSlug, ref }
  });
        console.log(`✓ Fix submitted successfully`);
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, { notFoundMessage: `Ticket not found: ${ref}` });
      }
    });

  ticket
    .command('verify-fix <ref>')
    .description('Verify a fix (VERIFY_FIX → CLOSED or → IN_PROGRESS)')
    .option('--project <slug>', 'Project slug')
    .option('--comment <text>', 'Review comment')
    .option('--pass', 'Mark fix as passing (closes ticket)')
    .option('--fail', 'Mark fix as failing (returns to IN_PROGRESS)')
    .option('--json', 'Output as JSON')
    .action(async (ref: string, options) => {
      try {
        if (!options.comment) {
          handleApiError(new Error('Comment is required'), { validationError: true });
        }

        if (!options.pass && !options.fail) {
          handleApiError(new Error('Specify exactly one of --pass or --fail'), { validationError: true });
        }

        if (options.pass && options.fail) {
          handleApiError(new Error('Specify only one of --pass or --fail'), { validationError: true });
        }

        const ctx = await withContext({ projectSlug: options.project });

        await ticketsControllerVerifyFix({
          body: { body: options.comment },
          path: { slug: ctx.projectSlug, ref },
          query: { approve: Boolean(options.pass) },
        });

        console.log(options.pass
          ? `✓ Fix verified and ticket closed successfully`
          : `✓ Fix verification submitted successfully`);
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, { notFoundMessage: `Ticket not found: ${ref}` });
      }
    });

  ticket
    .command('close <ref>')
    .description('Close a ticket (project or global ADMIN only; the reason is recorded as a comment)')
    .option('--project <slug>', 'Project slug')
    .option('--reason <text>', 'Why the ticket is being closed (required)')
    .option('--json', 'Output as JSON')
    .action(async (ref: string, options) => {
      try {
        if (!options.reason || !String(options.reason).trim()) {
          handleApiError(new Error('--reason is required'), { validationError: true });
        }
        const ctx = await withContext({ projectSlug: options.project });

        await ticketsControllerClose({ body: { body: options.reason }, path: { slug: ctx.projectSlug, ref } });
        console.log(`✓ Ticket closed successfully`);
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, { notFoundMessage: `Ticket not found: ${ref}` });
      }
    });

  ticket
    .command('reject <ref>')
    .description('Reject a ticket')
    .option('--project <slug>', 'Project slug')
    .option('--comment <text>', 'Rejection reason')
    .option('--json', 'Output as JSON')
    .action(async (ref: string, options) => {
      try {
        if (!options.comment) {
          handleApiError(new Error('Comment is required'), { validationError: true });
        }

        const ctx = await withContext({ projectSlug: options.project });

        await ticketsControllerReject({
  body: { body: options.comment },
  path: { slug: ctx.projectSlug, ref }
  });
        console.log(`✓ Ticket rejected successfully`);
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, { notFoundMessage: `Ticket not found: ${ref}` });
      }
    });

  ticket
    .command('update <ref>')
    .description('Update a ticket')
    .option('--project <slug>', 'Project slug')
    .option('--title <title>', 'New title')
    .option('--desc <description>', 'New description')
    .option('--priority <priority>', 'New priority (LOW|MEDIUM|HIGH|CRITICAL)')
    .option('--json', 'Output as JSON')
    .action(async (ref: string, options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        const requestBody: { title?: string; description?: string; priority?: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' } = {};
        if (options.title) requestBody.title = options.title;
        if (options.desc) requestBody.description = options.desc;
        if (options.priority) requestBody.priority = options.priority;

        const response = await ticketsControllerUpdate({ body: requestBody, path: { slug: ctx.projectSlug, ref }});
        const ticketData = unwrap<TicketRow>(response);

        if (options.json) {
          console.log(JSON.stringify(ticketData, null, 2));
        } else {
          console.log(`✓ Ticket updated successfully`);
        }

        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, { notFoundMessage: `Ticket not found: ${ref}` });
      }
    });

  ticket
    .command('delete <ref>')
    .description('Delete a ticket')
    .option('--project <slug>', 'Project slug')
    .option('--force', 'Confirm deletion')
    .action(async (ref: string, options) => {
      if (!requireForce(options.force)) return;

      try {
        const ctx = await withContext({ projectSlug: options.project });

        await ticketsControllerSoftDelete({ path: { slug: ctx.projectSlug, ref }});

        console.log(`✓ Ticket deleted successfully`);
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, { notFoundMessage: `Ticket not found: ${ref}` });
      }
    });

  ticket
    .command('link <ref>')
    .description('Link an external URL to a ticket')
    .option('--project <slug>', 'Project slug')
    .requiredOption('--url <url>', 'External URL to link')
    .option('--json', 'Output as JSON')
    .action(async (ref: string, options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        const response = await ticketLinksControllerCreate({
  body: { url: options.url },
  path: { slug: ctx.projectSlug, ref }
  });
        const linkData = unwrap<TicketLink>(response);

        if (options.json) {
          console.log(JSON.stringify(linkData, null, 2));
        } else {
          console.log(`provider: ${linkData.provider}`);
          console.log(`externalRef: ${linkData.externalRef}`);
        }

        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err);
      }
    });

  ticket
    .command('unlink <ref>')
    .description('Remove an external URL link from a ticket')
    .option('--project <slug>', 'Project slug')
    .requiredOption('--url <url>', 'External URL to unlink')
    .action(async (ref: string, options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        const listResponse = await ticketLinksControllerFindAll({ path: { slug: ctx.projectSlug, ref }});
        const links = unwrap<TicketLink[]>(listResponse);
        const match = links.find((l) => l.url === options.url);

        if (!match) {
          console.log(`No link found for ${options.url}`);
          process.exit(1);
        }

        await ticketLinksControllerRemove({ path: { slug: ctx.projectSlug, ref, linkId: match.id }});
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err);
      }
    });

  const ticketLabel = ticket.command('label').description('Manage labels on a ticket');

  ticketLabel
    .command('add <ref>')
    .description('Attach a label to a ticket')
    .option('--project <slug>', 'Project slug')
    .requiredOption('--label <id>', 'Label ID')
    .action(async (ref: string, options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        await labelsControllerAssignLabelFromHttp({
  body: { labelId: options.label },
  path: { slug: ctx.projectSlug, ref }
  });

        console.log(`✓ Label attached to ticket ${ref}`);
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, { notFoundMessage: `Ticket or label not found` });
      }
    });

  ticketLabel
    .command('remove <ref>')
    .description('Detach a label from a ticket')
    .option('--project <slug>', 'Project slug')
    .requiredOption('--label <id>', 'Label ID')
    .option('--json', 'Output as JSON')
    .action(async (ref: string, options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        await labelsControllerRemoveLabelFromHttp({
  path: { slug: ctx.projectSlug, ref, labelId: options.label }
  });
        console.log(`✓ Label detached from ticket ${ref}`);
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, { notFoundMessage: `Ticket or label not found` });
      }
    });

  registerTicketWatch(ticket);
}
