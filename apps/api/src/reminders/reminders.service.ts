import { Inject, Injectable } from '@nestjs/common';
import { ForbiddenAppException, NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { AuditRecorder } from '../audit/audit-recorder.service';
import type { UserPrincipal } from '../auth/principal/koda-principal.types';
import { toPageResult } from '../common/dto/koda-page.query';
import { ConflictAppException } from '../common/exceptions/conflict-app.exception';
import { canonicalTimezone } from '../fleet/schedules/cron-schedule';
import { NotificationWriter } from '../notifications/notification-writer';
import { ProjectAccessService } from '../projects/project-access.service';
import {
  REMINDER_REPOSITORY, REMINDERS_MAX_OPEN, reminderSourceId,
  type IReminderRepository, type ReminderPatch, type ReminderRecord,
} from './domain/reminder.domain';
import type { CreateReminderDto, ReminderDto, ReminderListQuery, ReminderPageDto, UpdateReminderDto } from './dto/reminder.dto';
import { nextOccurrence, type ReminderSchedule } from './reminder-dates';

const FIELDS = ['date', 'projectId', 'repeat', 'text', 'time', 'timezone'] as const;
const SCHEDULE_FIELDS = ['date', 'time', 'timezone', 'repeat'] as const;

/** Only pure schedule parsing runs here: invalid input never reaches a write or a log. */
function scheduled(schedule: ReminderSchedule, now: Date): { timezone: string; nextAt: Date } {
  let timezone: string;
  let nextAt: Date | null;
  try {
    timezone = canonicalTimezone(schedule.timezone);
    nextAt = nextOccurrence({ ...schedule, timezone }, now);
  } catch {
    throw new ValidationAppException({}, 'reminders.schedule');
  }
  if (nextAt === null) throw new ValidationAppException({}, 'reminders.noOccurrence');
  return { timezone, nextAt };
}

@Injectable()
export class RemindersService {
  constructor(
    @Inject(REMINDER_REPOSITORY) private readonly repo: IReminderRepository,
    @Inject(TRANSACTION_MANAGER) private readonly tx: ITransactionManager,
    private readonly projects: ProjectAccessService,
    private readonly notifications: NotificationWriter,
    private readonly audit: AuditRecorder,
  ) {}

  async list(principal: UserPrincipal, query: ReminderListQuery): Promise<ReminderPageDto> {
    const page = await this.repo.page(principal.id, query.state, query);
    // Most reminders of a user name the same few projects: each is looked up once per page, not once per row.
    const projects = new Map<string, Promise<ReminderDto['project']>>();
    const projectOf = (projectId: string): Promise<ReminderDto['project']> => {
      const known = projects.get(projectId) ?? this.visibleProject(principal, projectId);
      projects.set(projectId, known);
      return known;
    };
    const records = await Promise.all(page.records.map(async (row) =>
      this.toDto(row, row.projectId === null ? null : await projectOf(row.projectId))));
    return { ...toPageResult(page), records };
  }

  async create(principal: UserPrincipal, input: CreateReminderDto, now = new Date()): Promise<ReminderDto> {
    const schedule: ReminderSchedule = {
      date: input.date, time: input.time ?? '09:00', timezone: input.timezone, repeat: input.repeat ?? 'none',
    };
    const computed = scheduled(schedule, now);
    const projectId = input.projectId ?? null;
    if (projectId !== null) await this.assertProject(principal, projectId);
    const row = await this.tx.run(async () => {
      await this.repo.lockUser(principal.id);
      await this.assertCapacity(principal.id);
      const created = await this.repo.create({ userId: principal.id, projectId,
        text: input.text.trim(), ...schedule, ...computed });
      await this.record(created.id, 'created');
      return created;
    });
    return this.view(principal, row);
  }

  async update(principal: UserPrincipal, id: string, input: UpdateReminderDto, now = new Date()): Promise<ReminderDto> {
    const row = await this.tx.run(async () => {
      // Quota lock precedes the row lock on every reopen/create, avoiding a cross-request deadlock.
      await this.repo.lockUser(principal.id);
      const existing = await this.repo.lock(principal.id, id);
      if (existing === null) throw new NotFoundAppException({}, 'reminders');
      const patch: ReminderPatch = {};
      if (input.text !== undefined && input.text.trim() !== existing.text) patch.text = input.text.trim();
      if (input.projectId !== undefined && input.projectId !== existing.projectId) {
        if (input.projectId !== null) await this.assertProject(principal, input.projectId);
        patch.projectId = input.projectId;
      }
      for (const field of SCHEDULE_FIELDS) {
        if (input[field] !== undefined && input[field] !== existing[field]) {
          // Narrow the two string unions together, without broadening ReminderPatch's public contract.
          Object.assign(patch, { [field]: input[field] });
        }
      }
      const fields = FIELDS.filter((field) => patch[field] !== undefined);
      const scheduleChanged = SCHEDULE_FIELDS.some((field) => patch[field] !== undefined);
      if (scheduleChanged) {
        const computed = scheduled({ ...existing, ...patch }, now);
        if (existing.doneAt !== null) await this.assertCapacity(principal.id);
        Object.assign(patch, computed, { dueAt: null, doneAt: null });
        await this.resolve(existing, now);
      }
      if (fields.length === 0) return existing;
      const updated = await this.repo.update(principal.id, id, patch);
      if (updated === null) throw new NotFoundAppException({}, 'reminders');
      await this.record(id, `fields: ${fields.join(', ')}`);
      return updated;
    });
    return this.view(principal, row);
  }

  async acknowledge(principal: UserPrincipal, id: string, now = new Date()): Promise<ReminderDto> {
    // Read before the guarded write: if a ticker advances dueAt while we wait, acknowledge must refuse
    // rather than silently acknowledging a later occurrence the caller never saw.
    const existing = await this.repo.find(principal.id, id);
    if (existing === null) throw new NotFoundAppException({}, 'reminders');
    const dueAt = existing.dueAt;
    if (dueAt === null) throw new ConflictAppException({}, 'reminders.notDue');
    const row = await this.tx.run(async () => {
      const doneAt = existing.nextAt === null ? now : null;
      if (!(await this.repo.acknowledge(id, dueAt, doneAt))) throw new ConflictAppException({}, 'reminders.notDue');
      await this.resolve(existing, now);
      await this.record(id, 'acknowledged');
      const updated = await this.repo.find(principal.id, id);
      if (updated === null) throw new NotFoundAppException({}, 'reminders');
      return updated;
    });
    return this.view(principal, row);
  }

  async remove(principal: UserPrincipal, id: string, now = new Date()): Promise<void> {
    await this.tx.run(async () => {
      const existing = await this.repo.lock(principal.id, id);
      if (existing === null) throw new NotFoundAppException({}, 'reminders');
      await this.resolve(existing, now);
      if (!(await this.repo.delete(principal.id, id))) throw new NotFoundAppException({}, 'reminders');
      await this.record(id, 'deleted');
    });
  }

  private async assertCapacity(userId: string): Promise<void> {
    if (await this.repo.countOpen(userId) >= REMINDERS_MAX_OPEN) throw new ConflictAppException({}, 'reminders.limit');
  }

  private async assertProject(principal: UserPrincipal, projectId: string): Promise<void> {
    if (await this.projects.findSlugById(projectId) === null) throw new ForbiddenAppException({}, 'reminders.project');
    await this.projects.assertProjectMembership(projectId, principal);
  }

  private async view(principal: UserPrincipal, row: ReminderRecord): Promise<ReminderDto> {
    return this.toDto(row, row.projectId === null ? null : await this.visibleProject(principal, row.projectId));
  }

  /** The project as the user may see it; null when it is gone or the user can no longer read it. */
  private async visibleProject(principal: UserPrincipal, projectId: string): Promise<ReminderDto['project']> {
    const slug = await this.projects.findSlugById(projectId);
    if (slug === null) return null;
    try {
      await this.projects.assertProjectMembership(projectId, principal);
      return { id: projectId, slug };
    } catch (error) {
      // Only a permission refusal hides the project; a database failure is not a refusal.
      if (error instanceof ForbiddenAppException) return null;
      throw error;
    }
  }

  private toDto(row: ReminderRecord, project: ReminderDto['project']): ReminderDto {
    return { id: row.id, text: row.text, date: row.date, time: row.time, timezone: row.timezone,
      repeat: row.repeat, project, nextAt: row.nextAt?.toISOString() ?? null,
      dueAt: row.dueAt?.toISOString() ?? null, doneAt: row.doneAt?.toISOString() ?? null };
  }

  private async resolve(row: ReminderRecord, now: Date): Promise<void> {
    if (row.dueAt !== null) await this.notifications.resolve('reminder', [reminderSourceId(row.id, row.dueAt)], now);
  }

  private record(id: string, summary: string): Promise<void> {
    return this.audit.record({ key: 'reminder.manage', resourceType: 'reminder', resourceId: id, projectId: null, summary });
  }
}
