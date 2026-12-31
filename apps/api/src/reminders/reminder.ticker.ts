import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { OutboxService } from '@nathapp/nestjs-outbox';
import { runAsSystemWriter } from '../action-context/action-context';
import { AuditRecorder } from '../audit/audit-recorder.service';
import { FLEET_CFG, IFleetConfig } from '../config/fleet.config';
import { NotificationWriter } from '../notifications/notification-writer';
import { SystemWriter } from '../permissions/system-writer.decorator';
import {
  REMINDER_REPOSITORY,
  reminderSourceId,
  type IReminderRepository,
  type ReminderRecord,
} from './domain/reminder.domain';
import { nextOccurrence, type ReminderSchedule } from './reminder-dates';
import { REMINDER_DUE, type ReminderDuePayload } from './reminder-due.event';

const TICK_INTERVAL_MS = 60_000;
/** The most reminders one run makes due (spec §When a reminder is due). */
export const REMINDER_DUE_BATCH = 100;
const AUDIT_KEY = 'system.reminder.due';
const AUDIT_RESOURCE_TYPE = 'reminder';
/** A text shorter than this cannot be masked out of a message without mangling it: the message is withheld. */
const MASK_MIN_LENGTH = 3;
const MASK = '[reminder]';
/** Stands in for an error message that could hold a short reminder's text. */
const WITHHELD = '[message withheld]';

type ReminderTickerConfig = Pick<IFleetConfig, 'sweepEnabled'>;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The error to log, with the reminder's text masked: no log line holds a reminder's text (spec
 * §Failure handling), so an error that repeats it is logged without it. A text too short to cut out of
 * the message safely (`MASK_MIN_LENGTH`) withholds the whole error, kind included: masking the message
 * instead would mangle it and still leave the text readable, and the kind is the mutable `name` of an
 * Error, so it can carry the text too (`ab` as both the text and the name).
 */
function withoutText(error: unknown, text: string): string {
  const message = messageOf(error);
  const trimmed = text.trim();
  if (trimmed.length === 0) return message;
  if (trimmed.length >= MASK_MIN_LENGTH) return message.split(trimmed).join(MASK);
  return WITHHELD;
}

const scheduleOf = (row: ReminderRecord): ReminderSchedule =>
  ({ date: row.date, time: row.time, timezone: row.timezone, repeat: row.repeat });

/**
 * US-008: every 60 s, in process (one API instance), makes due the reminders whose `nextAt` has come.
 * Wired like `OperatorTicker`. Each reminder becomes due in a transaction of its own: the guarded write
 * takes `dueAt` from the `nextAt` that was read, so a reminder another tick moved is left alone, and one
 * that fails rolls back alone — the others still run. After a time in which koda was down a repeated
 * reminder is due once, not once for each missed date.
 */
@Injectable()
@SystemWriter('system.reminder.due')
export class ReminderTicker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReminderTicker.name);
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(
    @Inject(REMINDER_REPOSITORY) private readonly repo: IReminderRepository,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    @Inject(FLEET_CFG) private readonly config: ReminderTickerConfig,
    private readonly notifications: NotificationWriter,
    private readonly outbox: OutboxService,
    private readonly audit: AuditRecorder,
  ) {}

  onModuleInit(): void {
    if (!this.config.sweepEnabled) return;
    this.timer = setInterval(() => {
      this.poll().catch((error: unknown) => this.logger.error(`Reminder tick failed: ${messageOf(error)}`));
    }, TICK_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One tick of the timer. Answers at once while an earlier poll still runs. */
  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await this.run(new Date());
    } finally {
      this.polling = false;
    }
  }

  /** One run as the `reminder` system component (the permission key names the actor); answers how many became due. */
  run(now = new Date()): Promise<number> {
    return runAsSystemWriter(this, () => this.makeDue(now));
  }

  private async makeDue(now: Date): Promise<number> {
    // Compared against the `now` the run was given, never against the clock: the tests drive this.
    const rows = await this.repo.dueBefore(now, REMINDER_DUE_BATCH);
    let due = 0;
    for (const row of rows) {
      try {
        if (await this.dueOne(row, now)) due += 1;
      } catch (error) {
        // This reminder's transaction rolled back on its own: the reminders after it still run.
        this.logger.error(`Reminder ${row.id} could not become due: ${withoutText(error, row.text)}`);
      }
    }
    return due;
  }

  /** One reminder in a transaction of its own. False when the row no longer had the `nextAt` that was read. */
  private dueOne(row: ReminderRecord, now: Date): Promise<boolean> {
    const nextAt = row.nextAt;
    if (nextAt === null) return Promise.resolve(false);
    // Worked out before the transaction opens: a schedule that cannot be computed must not hold a lock.
    const next = nextOccurrence(scheduleOf(row), now);
    return this.txManager.run(async () => {
      if (!(await this.repo.markDue(row.id, nextAt, nextAt, next))) return false;
      // The reminder was due already and was not acknowledged: the message of the earlier date is stale.
      if (row.dueAt !== null) {
        await this.notifications.resolve('reminder', [reminderSourceId(row.id, row.dueAt)], now);
      }
      const payload: ReminderDuePayload = { reminderId: row.id, dueAt: nextAt.toISOString() };
      await this.outbox.record({
        type: REMINDER_DUE,
        payload,
        metadata: { eventId: reminderSourceId(row.id, nextAt) },
      });
      await this.audit.record({
        key: AUDIT_KEY,
        resourceType: AUDIT_RESOURCE_TYPE,
        resourceId: row.id,
        projectId: null,
        summary: 'due',
      });
      return true;
    });
  }
}
