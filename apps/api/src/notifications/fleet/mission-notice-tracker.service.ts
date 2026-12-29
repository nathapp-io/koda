import { Injectable } from '@nestjs/common';
import { NotificationsRepository } from '../notifications.repository';
import { MissionNoticesRepository } from './mission-notices.repository';

export type TrackedNoticeKind = 'items' | 'paused' | 'budget';
export interface TrackedNotice { id: string; missionId: string; kind: TrackedNoticeKind; itemIds: string[] }
export interface MissionFacts {
  state: 'PENDING' | 'RUNNING' | 'PAUSED' | 'STOPPED' | 'COMPLETED';
  openItemIds: readonly string[];
}

const ended = (state: MissionFacts['state']): boolean => state === 'STOPPED' || state === 'COMPLETED';

/** The table above. An `items` notice without item ids is over only when the mission has ended. */
export function noticeOver(notice: TrackedNotice, facts: MissionFacts): boolean {
  if (notice.kind === 'paused') return facts.state !== 'PAUSED';
  if (ended(facts.state)) return true;
  if (notice.kind === 'budget') return false;
  // `items`: over once every item it announced has an answer; announced items are what the notice names.
  if (notice.itemIds.length === 0) return false;
  const open = new Set(facts.openItemIds);
  return !notice.itemIds.some((id) => open.has(id));
}

/**
 * missions-attention US-003: the notices of a mission that ask something of a person and clear when that is over.
 * Fleet modules use it through `MissionNoticeStoreModule` without importing the notifications module.
 */
@Injectable()
export class MissionNoticeTracker {
  constructor(
    private readonly repo: MissionNoticesRepository,
    private readonly notifications: NotificationsRepository,
  ) {}

  /** Keeps a row for the notice; an id that already has one changes nothing. Runs in the caller's transaction. */
  open(notice: TrackedNotice): Promise<void> {
    return this.repo.open(notice);
  }

  /**
   * Closes the open rows of the mission that `noticeOver` calls over, then resolves their notifications, and answers
   * how many rows it closed. It opens no transaction: the caller runs it in the one that changes the mission.
   */
  async closeOver(missionId: string, facts: MissionFacts, now: Date): Promise<number> {
    const open = await this.repo.findOpen(missionId);
    const overIds = open.filter((notice) => noticeOver(notice, facts)).map((notice) => notice.id);
    if (overIds.length === 0) return 0;
    // The row is closed before its notifications are resolved: a delivery that waits for the row finds it closed.
    const closedIds = await this.repo.close(overIds, now);
    if (closedIds.length === 0) return 0;
    await this.notifications.resolveBySource('fleet_mission', closedIds, now);
    return closedIds.length;
  }

  /** Waits for an in-flight close (`FOR SHARE`); false for an id without a row, which is a notice that never clears. */
  isClosed(noticeId: string): Promise<boolean> {
    return this.repo.isClosed(noticeId);
  }
}
