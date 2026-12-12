/**
 * VCS CLI Commands
 *
 * Note: Output strings are intentionally English-only as per CLI design standards for developer tools.
 * Translated error messages come from API responses and are handled by the error handler.
 * See .claude/rules/cli.md for rationale.
 */
import { Command } from 'commander';
import { finishSuccess, table, error } from '../utils/output';
import { handleApiError } from '../utils/error';
import { unwrap } from '../utils/api';
import { withContext } from '../utils/context';
import { parsePositiveInt } from '../utils/parse-positive-int';
import { VCS_MESSAGES } from './vcs-messages';
import {
  vcsControllerGetConnection,
  vcsControllerDeleteConnection,
  vcsControllerRotateWebhookSecret,
  vcsControllerTestConnection,
  vcsControllerSyncAll,
  vcsControllerSyncIssue,
  vcsControllerSyncPr,
} from '../generated';

/**
 * Format a connection for display
 */
function formatConnection(conn: Record<string, unknown>): string[][] {
  const rows: string[][] = [];

  if (conn.provider) rows.push(['Provider', String(conn.provider)]);
  if (conn.repoOwner) rows.push(['Repository Owner', String(conn.repoOwner)]);
  if (conn.repoName) rows.push(['Repository Name', String(conn.repoName)]);
  if (conn.syncMode) rows.push(['Sync Mode', String(conn.syncMode)]);
  if (conn.isActive !== undefined) rows.push(['Active', String(conn.isActive)]);
  if (conn.lastSyncedAt)
    rows.push(['Last Synced At', new Date(conn.lastSyncedAt as string).toISOString()]);
  if (conn.createdAt) rows.push(['Created At', new Date(conn.createdAt as string).toISOString()]);

  return rows;
}

interface ConnectionRecord {
  provider?: string;
  repoOwner?: string;
  repoName?: string;
  syncMode?: string;
  isActive?: boolean;
  lastSyncedAt?: string | null;
  createdAt?: string;
  [key: string]: unknown;
}

interface TestConnectionResult {
  ok?: boolean;
  error?: string;
  latencyMs?: number;
}

interface SyncAllResult {
  syncType?: string;
  issuesSynced?: number;
  issuesSkipped?: number;
  tickets?: Array<{ ref: string; title?: string }>;
}

interface SyncIssueResult {
  syncType?: string;
  issuesSynced?: number;
  issuesSkipped?: number;
  tickets?: Array<{ ref: string; title?: string }>;
}

interface SyncPrResult {
  updated: number;
}

export function vcsCommand(program: Command): void {
  const vcs = program.command('vcs');

  vcs
    .command('status')
    .option('--project <slug>', 'Project slug (uses config if not provided)')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        const response = await vcsControllerGetConnection({ path: { slug: ctx.projectSlug }});
        const data = unwrap<ConnectionRecord>(response);

        if (options.json) {
          console.log(JSON.stringify(data, null, 2));
        } else {
          const rows = formatConnection(data);
          console.log(VCS_MESSAGES.STATUS_HEADER(ctx.projectSlug));
          table(['Field', 'Value'], rows);
        }

        return finishSuccess();
      } catch (err: unknown) {
        const apiErr = err as { response?: { status?: number } };

        // Handle 404 specially for status command
        if (apiErr.response?.status === 404) {
          error(VCS_MESSAGES.NO_CONNECTION);
          process.exit(1);
          return;
        }

        handleApiError(err);
      }
    });

  vcs
    .command('disconnect')
    .option('--project <slug>', 'Project slug (uses config if not provided)')
    .action(async (options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        await vcsControllerDeleteConnection({ path: { slug: ctx.projectSlug }});

        console.log(VCS_MESSAGES.DISCONNECTED(ctx.projectSlug));

        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err);
      }
    });

  vcs
    .command('test')
    .option('--project <slug>', 'Project slug (uses config if not provided)')
    .action(async (options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        const response = await vcsControllerTestConnection({
  path: { slug: ctx.projectSlug }
  });

        // CLI-01: unwrap envelope so ok/error are always populated from the
        // real API payload (previously `result.ok` was always undefined).
        const result = unwrap<TestConnectionResult>(response);

        if (result.ok) {
          console.log(VCS_MESSAGES.CONNECTION_OK);
        } else {
          error(result.error || VCS_MESSAGES.CONNECTION_TEST_FAILED);
          process.exit(1);
          return;
        }

        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err);
      }
    });

  vcs
    .command('rotate-secret')
    .description('Rotate the webhook secret (project ADMIN or global ADMIN); prints the new secret once')
    .option('--project <slug>', 'Project slug (uses config if not provided)')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        const response = await vcsControllerRotateWebhookSecret({ path: { slug: ctx.projectSlug } });
        const data = unwrap<{ webhookSecret: string }>(response);

        if (options.json) {
          console.log(JSON.stringify(data, null, 2));
        } else {
          console.log(VCS_MESSAGES.WEBHOOK_SECRET_ROTATED(ctx.projectSlug, data.webhookSecret));
        }

        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err);
      }
    });

  vcs
    .command('sync')
    .option('--project <slug>', 'Project slug (uses config if not provided)')
    .action(async (options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        const response = await vcsControllerSyncAll({
  path: { slug: ctx.projectSlug }
  });

        // CLI-01: unwrap envelope so issuesSynced/issuesSkipped are populated
        // (previously `result.issuesSynced` was always undefined).
        const result = unwrap<SyncAllResult>(response);

        console.log(
          `Sync complete: created ${result.issuesSynced ?? 0}, skipped ${result.issuesSkipped ?? 0}`
        );

        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err);
      }
    });

  vcs
    .command('import')
    .argument('<issueNumber>', 'Issue number to import', parsePositiveInt)
    .option('--project <slug>', 'Project slug (uses config if not provided)')
    .action(async (issueNumber: number, options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        const response = await vcsControllerSyncIssue({
  path: { slug: ctx.projectSlug, issueNumber: String(issueNumber) }
  });

        // CLI-01: unwrap envelope so result.tickets is populated.
        const result = unwrap<SyncIssueResult>(response);

        const firstTicket = result.tickets?.[0];
        console.log(
          VCS_MESSAGES.ISSUE_IMPORTED(firstTicket?.ref || `${ctx.projectSlug}-${issueNumber}`),
        );

        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err);
      }
    });

  vcs
    .command('sync-pr')
    .description('Sync PR status for all active pull requests')
    .option('--project <slug>', 'Project slug (uses config if not provided)')
    .action(async (options) => {
      try {
        const ctx = await withContext({ projectSlug: options.project });

        const response = await vcsControllerSyncPr({
  path: { slug: ctx.projectSlug }
  });

        // CLI-01: unwrap envelope so result.updated is populated.
        const result = unwrap<SyncPrResult>(response);

        console.log(`PR sync complete: ${result.updated} PR(s) updated`);

        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err);
      }
    });
}
