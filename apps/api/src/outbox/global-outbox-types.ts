import { FLEET_BUDGET_INCIDENT, FLEET_HEALTH_ALERT, FLEET_OPERATOR_ACTION } from '../notifications/fleet/fleet-notification-events';
import { APPROVAL_REQUEST_CHANGED } from '../approvals/approval-request-events';
import { REMINDER_DUE } from '../reminders/reminder-due.event';

/**
 * Fleet S4a D512: outbox types that may have no project (a global budget policy, a fleet health alert).
 * Every other type still requires metadata.projectId.
 *
 * US-008: `reminder_due` is a user's own reminder; its notification belongs to no project.
 * operator-actions US-010: a restart of a runner belongs to no project either.
 */
export const GLOBAL_OUTBOX_TYPES: ReadonlySet<string> = new Set([
  FLEET_BUDGET_INCIDENT, FLEET_HEALTH_ALERT, APPROVAL_REQUEST_CHANGED, REMINDER_DUE, FLEET_OPERATOR_ACTION,
]);
