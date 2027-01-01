import { Logger } from '@nestjs/common';
import { FanOutPublisher } from '../../outbox/fan-out-publisher';
import { noopLastErrors } from '../../../test/helpers/outbox-record';
import { OperatorActionSubscriber } from './operator-action.subscriber';

describe('OperatorActionSubscriber leftover failures', () => {
  const writer = { deliver: vi.fn(async () => 2) };
  const eligibility = { findGlobalAdminIds: vi.fn(async () => ['admin-1', 'admin-2']) };
  const reader = { projectSlug: vi.fn(async () => 'demo') };
  let subscriber: OperatorActionSubscriber;

  beforeEach(() => {
    writer.deliver.mockClear();
    eligibility.findGlobalAdminIds.mockClear();
    reader.projectSlug.mockReset().mockResolvedValue('demo');
    subscriber = new OperatorActionSubscriber(new FanOutPublisher(noopLastErrors), eligibility as never, writer as never, reader as never);
  });

  it('AC-1: sends not_cleaned only to every global admin with the job link', async () => {
    await subscriber.handle({
      actionId: 'action-1', kind: 'stop_leftovers', outcome: 'not_cleaned', subjectId: 'job-1', subjectName: 'feature-x',
      projectId: 'project-1', repo: 'acme/app', requestedById: null, requestedByType: null, runner: 'runner-blue',
    });
    expect(writer.deliver).toHaveBeenCalledWith([
      expect.objectContaining({
        userId: 'admin-1', category: 'FLEET_HEALTH', kind: 'operator_leftovers_not_cleaned',
        title: 'Operator could not stop leftover processes on runner-blue', link: '/demo/fleet/jobs/job-1',
        params: { runner: 'runner-blue', feature: 'feature-x' },
      }),
      expect.objectContaining({ userId: 'admin-2', kind: 'operator_leftovers_not_cleaned' }),
    ]);
  });

  it('AC-2: sends nothing for a cleaned leftover stop', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await subscriber.handle({
      actionId: 'action-1', kind: 'stop_leftovers', outcome: 'cleaned', subjectId: 'job-1', subjectName: 'feature-x',
      projectId: 'project-1', repo: 'acme/app', requestedById: null, requestedByType: null, runner: 'runner-blue',
    });
    expect(writer.deliver).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('AC-6: sends nothing when the project has been deleted', async () => {
    reader.projectSlug.mockResolvedValue(null);
    await subscriber.handle({
      actionId: 'action-1', kind: 'stop_leftovers', outcome: 'not_cleaned', subjectId: 'job-1', subjectName: 'feature-x',
      projectId: 'project-1', repo: 'acme/app', requestedById: null, requestedByType: null, runner: 'runner-blue',
    });
    expect(reader.projectSlug).toHaveBeenCalledWith('project-1');
    expect(writer.deliver).not.toHaveBeenCalled();
    expect(eligibility.findGlobalAdminIds).not.toHaveBeenCalled();
  });
});
