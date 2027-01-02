import { Logger } from '@nestjs/common';
import { currentContext } from '../../action-context/action-context';
import { currentBookkeepingReason } from '../../action-context/audit-coverage';
import { ActorUnavailableError } from '../../auth/principal/actor-principal.loader';
import { FanOutPublisher } from '../../outbox/fan-out-publisher';
import { FLEET_FLOW_QUESTIONS, FLEET_FLOW_STOPPED, type FleetFlowQuestionsPayload, type FleetFlowStoppedPayload } from '../../notifications/fleet/fleet-notification-events';
import { formatQuestionsComment } from './flow-calls';
// Load lazily so each criterion reports its own failure while the subscriber is not yet implemented.
let FleetFlowStopTicketSubscriber: typeof import('./fleet-flow-stop-ticket.subscriber').FleetFlowStopTicketSubscriber;
beforeEach(async () => { ({ FleetFlowStopTicketSubscriber } = await import('./fleet-flow-stop-ticket.subscriber')); });

const payload: FleetFlowStoppedPayload = {
  flowId: 'f1', projectId: 'p1', feature: 'checkout', stopReason: 'review_ambiguous',
  detail: 'Which currency?', approverId: 'u2', creatorType: 'AGENT', creatorId: 'a1',
};
const questionsPayload: FleetFlowQuestionsPayload = {
  flowId: 'f1', projectId: 'p1', feature: 'checkout', step: 'SPEC_REVIEW', jobId: 'j1',
  questions: [{ id: '2', question: 'Which currency?' }], approverId: 'u2', creatorType: 'AGENT', creatorId: 'a1',
};
const creator = { actorType: 'agent', id: 'a1' };
const approver = { actorType: 'user', id: 'u2' };

function fixture() {
  let inTransaction = false;
  const order: string[] = [];
  const flow = { id: 'f1', repoId: 'r1', branch: 'feat/checkout', ticketId: null as string | null, features: [{ id: 'ff1', feature: 'checkout', tickets: [] as Array<Record<string, unknown>> }] };
  const locked = () => { expect(inTransaction).toBe(true); };
  const flows = {
    findOpenStopTicket: vi.fn(async (): Promise<{ id: string; ref: string } | null> => null),
    lockById: vi.fn(async () => { locked(); order.push('lock'); return flow; }) };
  const steps = {
    latestRunJobId: vi.fn(async (): Promise<string | null> => null),
    addFeatureTicket: vi.fn(async () => { locked(); }),
    projectSlug: vi.fn(async () => { locked(); return 'shop'; }),
    setTicket: vi.fn(async (_id: string, ticketId: string) => {
      locked(); order.push('link');
      expect(currentBookkeepingReason()).toBe('fleet.flow-bookkeeping');
      flow.ticketId = ticketId;
      return true;
    }),
  };
  const actors = { load: vi.fn().mockResolvedValue(creator) };
  const tickets = { create: vi.fn(async () => { locked(); order.push('create'); return { id: 't1', ref: 'SHOP-1' }; }) };
  const effects = {
    openTicketOfRun: vi.fn(async (): Promise<string | null> => null),
    adoptForRun: vi.fn(async () => { locked(); order.push('adopt'); }),
    commentOnFlowTicket: vi.fn(async () => { locked(); order.push('comment'); }) };
  const tx = { run: vi.fn(async (fn: () => Promise<void>) => {
    expect(currentContext()).toMatchObject({ actor: { type: 'SYSTEM', id: 'flow' }, onBehalfOf: { type: 'AGENT', id: 'a1' }, origin: 'system' });
    inTransaction = true;
    try { await fn(); } finally { inTransaction = false; order.push('commit'); }
  }) };
  const registry = new FanOutPublisher({ recordLastError: vi.fn() });
  const register = vi.spyOn(registry, 'register');
  const subscriber = new FleetFlowStopTicketSubscriber(registry, flows as never, steps as never, actors as never, tickets as never, effects as never, tx as never);
  subscriber.onModuleInit();
  const handle = (p: unknown = payload) => registry.getHandlers(FLEET_FLOW_STOPPED)[0](p);
  const handleQuestions = (p: unknown = questionsPayload) => registry.getHandlers(FLEET_FLOW_QUESTIONS)[0](p);
  return { flows, flow, steps, actors, tickets, effects, tx, registry, register, subscriber, handle, handleQuestions, order };
}

describe('FleetFlowStopTicketSubscriber', () => {
  it('AC-1: registers the fleet_flow_stopped handler in onModuleInit', () => {
    const f = fixture();
    expect(f.register).toHaveBeenCalledWith('fleet_flow_stopped', expect.any(Function));
    expect(f.registry.getHandlers(FLEET_FLOW_STOPPED)).toHaveLength(1);
  });

  it('AC-2: loads the creator and creates the TASK with the project slug and flow branch', async () => {
    const f = fixture();
    await f.handle();
    expect(f.flows.lockById).toHaveBeenCalledWith('f1');
    expect(f.steps.projectSlug).toHaveBeenCalledWith('p1');
    expect(f.actors.load).toHaveBeenCalledExactlyOnceWith({ type: 'AGENT', id: 'a1' });
    expect(f.tickets.create).toHaveBeenCalledExactlyOnceWith('shop', {
      type: 'TASK', title: 'Fleet flow: checkout', description: 'Flow f1 on feat/checkout',
    }, creator);
  });

  it('AC-3: links the new ticket under bookkeeping before commenting and committing', async () => {
    const f = fixture();
    await f.handle();
    expect(f.steps.setTicket).toHaveBeenCalledExactlyOnceWith('f1', 't1');
    expect(f.order).toEqual(['lock', 'create', 'link', 'comment', 'commit']);
  });

  it('AC-4: comments on the created flow ticket with the stop reason and detail', async () => {
    const f = fixture();
    await f.handle();
    expect(f.effects.commentOnFlowTicket).toHaveBeenCalledExactlyOnceWith('t1', 'p1', 'Flow stopped (review_ambiguous): Which currency?');
  });

  it('says when the flow stopped, so an equal stop after a retry is a comment of its own', async () => {
    const f = fixture();
    await f.handle({ ...payload, stopId: 'f1:stopped:j1:2', stoppedAt: '2026-12-25T05:24:01.000Z' });
    expect(f.effects.commentOnFlowTicket).toHaveBeenCalledExactlyOnceWith(
      't1', 'p1', 'Flow stopped (review_ambiguous) at 2026-12-25T05:24:01.000Z: Which currency?');
  });

  it('AC-5: runs the registered handler as system flow on the payload creator’s behalf', async () => {
    const f = fixture();
    f.actors.load.mockImplementation(async () => {
      expect(currentContext()).toMatchObject({ actor: { type: 'SYSTEM', id: 'flow' }, onBehalfOf: { type: 'AGENT', id: 'a1' } });
      return creator;
    });
    await f.handle();
    expect(f.tx.run).toHaveBeenCalledTimes(1);
    expect(currentContext()).toBeUndefined();
  });

  it('AC-6: reuses the existing ticket even if no author is available', async () => {
    const f = fixture();
    f.flow.ticketId = 'existing';
    f.actors.load.mockRejectedValue(new ActorUnavailableError(null));
    await f.handle();
    expect(f.actors.load).not.toHaveBeenCalled();
    expect(f.tickets.create).not.toHaveBeenCalled();
    expect(f.steps.setTicket).not.toHaveBeenCalled();
    expect(f.effects.commentOnFlowTicket).toHaveBeenCalledExactlyOnceWith('existing', 'p1', 'Flow stopped (review_ambiguous): Which currency?');
  });

  it('AC-7: falls back to the approver only when the creator is unavailable', async () => {
    const f = fixture();
    f.actors.load.mockRejectedValueOnce(new ActorUnavailableError({ type: 'AGENT', id: 'a1' })).mockResolvedValueOnce(approver);
    await f.handle();
    expect(f.actors.load.mock.calls).toEqual([[{ type: 'AGENT', id: 'a1' }], [{ type: 'USER', id: 'u2' }]]);
    expect(f.tickets.create).toHaveBeenCalledWith('shop', expect.any(Object), approver);
  });

  it('AC-8: unavailable authors skip ticket writes but do not suppress independent notification fan-out', async () => {
    const f = fixture();
    f.actors.load.mockRejectedValue(new ActorUnavailableError(null));
    const notification = vi.fn();
    f.registry.register(FLEET_FLOW_STOPPED, notification);
    await f.registry.publish({ id: 'e1', type: FLEET_FLOW_STOPPED, payload } as never);
    expect(notification).toHaveBeenCalledExactlyOnceWith(payload);
    expect(f.tickets.create).not.toHaveBeenCalled();
    expect(f.effects.commentOnFlowTicket).not.toHaveBeenCalled();
  });

  it('AC-9: a missing flow creates and comments on nothing', async () => {
    const f = fixture();
    f.flows.lockById.mockResolvedValue(null as never);
    await f.handle();
    expect(f.steps.projectSlug).not.toHaveBeenCalled();
    expect(f.tickets.create).not.toHaveBeenCalled();
    expect(f.effects.commentOnFlowTicket).not.toHaveBeenCalled();
  });

  it('AC-10: a missing or deleted project creates no ticket or comment', async () => {
    const f = fixture();
    f.steps.projectSlug.mockResolvedValue(null as never);
    await f.handle();
    expect(f.actors.load).not.toHaveBeenCalled();
    expect(f.tickets.create).not.toHaveBeenCalled();
    expect(f.effects.commentOnFlowTicket).not.toHaveBeenCalled();
  });

  it('AC-11: malformed payloads never enter the transaction or create tickets', async () => {
    const f = fixture();
    for (const bad of [null, {}, { ...payload, creatorType: 'RUNNER' }, { ...payload, flowId: '' }]) await f.handle(bad);
    expect(f.tx.run).not.toHaveBeenCalled();
    expect(f.tickets.create).not.toHaveBeenCalled();
    expect(f.effects.commentOnFlowTicket).not.toHaveBeenCalled();
  });

  it('AC-14: logs a warning for a malformed fleet_flow_stopped payload', async () => {
    const f = fixture();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();
    await f.handle({});
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/fleet_flow_stopped.*malformed/));
  });

  it('AC-15: logs before returning when neither author is available', async () => {
    const f = fixture();
    f.actors.load.mockRejectedValue(new ActorUnavailableError(null));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();
    await f.handle();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/f1.*(author|unavailable)/));
    expect(f.tickets.create).not.toHaveBeenCalled();
    expect(f.effects.commentOnFlowTicket).not.toHaveBeenCalled();
  });

  it('skips without an approver after creator unavailability', async () => {
    const f = fixture();
    f.actors.load.mockRejectedValue(new ActorUnavailableError(null));
    await f.handle({ ...payload, approverId: null });
    expect(f.actors.load).toHaveBeenCalledTimes(1);
    expect(f.tickets.create).not.toHaveBeenCalled();
    expect(f.effects.commentOnFlowTicket).not.toHaveBeenCalled();
  });

  it.each(['creator', 'approver', 'create', 'link', 'comment'])('propagates %s database failures for outbox retry', async (stage) => {
    const f = fixture();
    const error = new Error('database unavailable');
    if (stage === 'creator') f.actors.load.mockRejectedValue(error);
    if (stage === 'approver') f.actors.load.mockRejectedValueOnce(new ActorUnavailableError(null)).mockRejectedValueOnce(error);
    if (stage === 'create') f.tickets.create.mockRejectedValue(error);
    if (stage === 'link') f.steps.setTicket.mockRejectedValue(error);
    if (stage === 'comment') f.effects.commentOnFlowTicket.mockRejectedValue(error);
    await expect(f.handle()).rejects.toBe(error);
    if (stage === 'creator' || stage === 'approver') expect(f.tickets.create).not.toHaveBeenCalled();
  });

  it('replays under the same lock, reuses the ticket, and never creates a second one', async () => {
    const f = fixture();
    await f.handle();
    await f.handle();
    expect(f.flows.lockById).toHaveBeenCalledTimes(2);
    expect(f.tickets.create).toHaveBeenCalledTimes(1);
    expect(f.steps.setTicket).toHaveBeenCalledTimes(1);
    expect(f.effects.commentOnFlowTicket).toHaveBeenCalledTimes(2);
  });

  it('AC-1: registers stop before questions handlers', () => {
    const f = fixture();
    expect(f.register.mock.calls.map(([event]) => event)).toEqual([FLEET_FLOW_STOPPED, FLEET_FLOW_QUESTIONS]);
  });

  it('AC-2/3/5: creates and links a creator-authored task, then posts the formatted questions under system context', async () => {
    const f = fixture();
    await f.handleQuestions();
    expect(f.tickets.create).toHaveBeenCalledWith('shop', {
      type: 'TASK', title: 'Fleet flow: checkout', description: 'Flow f1 on feat/checkout',
    }, creator);
    expect(f.steps.setTicket).toHaveBeenCalledWith('f1', 't1');
    expect(f.effects.commentOnFlowTicket).toHaveBeenCalledWith('t1', 'p1', formatQuestionsComment({
      step: 'SPEC_REVIEW', jobId: 'j1', questions: questionsPayload.questions,
      answerPath: '/api/projects/shop/flows/f1/answers',
    }));
    expect(f.tx.run).toHaveBeenCalledTimes(1);
  });

  it('AC-4: reuses an existing ticket for the questions comment', async () => {
    const f = fixture();
    f.flow.ticketId = 'existing';
    await f.handleQuestions();
    expect(f.tickets.create).not.toHaveBeenCalled();
    expect(f.steps.setTicket).not.toHaveBeenCalled();
    expect(f.effects.commentOnFlowTicket).toHaveBeenCalledWith('existing', 'p1', expect.any(String));
  });

  it('AC-6: missing flow or slug writes nothing', async () => {
    const missing = fixture();
    missing.flows.lockById.mockResolvedValue(null as never);
    await missing.handleQuestions();
    const noSlug = fixture();
    noSlug.steps.projectSlug.mockResolvedValue(null as never);
    await noSlug.handleQuestions();
    for (const f of [missing, noSlug]) {
      expect(f.tickets.create).not.toHaveBeenCalled();
      expect(f.steps.setTicket).not.toHaveBeenCalled();
      expect(f.effects.commentOnFlowTicket).not.toHaveBeenCalled();
    }
  });

  it('AC-7/9: falls back to approver; when both authors are unavailable it warns and writes nothing', async () => {
    const fallback = fixture();
    fallback.actors.load.mockRejectedValueOnce(new ActorUnavailableError(null)).mockResolvedValueOnce(approver);
    await fallback.handleQuestions();
    expect(fallback.tickets.create).toHaveBeenCalledWith('shop', expect.any(Object), approver);
    const unavailable = fixture();
    unavailable.actors.load.mockRejectedValue(new ActorUnavailableError(null));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();
    await unavailable.handleQuestions();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/f1.*author unavailable/));
    expect(unavailable.tickets.create).not.toHaveBeenCalled();
    expect(unavailable.effects.commentOnFlowTicket).not.toHaveBeenCalled();
  });

  it('AC-8: malformed questions payload warns and skips all writes', async () => {
    const f = fixture();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();
    await f.handleQuestions({ ...questionsPayload, questions: [] });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/fleet_flow_questions.*malformed/));
    expect(f.tx.run).not.toHaveBeenCalled();
    expect(f.tickets.create).not.toHaveBeenCalled();
    expect(f.effects.commentOnFlowTicket).not.toHaveBeenCalled();
  });

  it('AC-10: preserves the original stopped comment through the first registered handler', async () => {
    const f = fixture();
    f.flow.ticketId = 't1';
    await f.handle();
    expect(f.effects.commentOnFlowTicket).toHaveBeenCalledExactlyOnceWith('t1', 'p1', 'Flow stopped (review_ambiguous): Which currency?');
  });

  describe('#849: one place for the stops of a feature', () => {
    const delivered = (over: Record<string, unknown> = {}) => ({ id: 'd1', ref: 'SHOP-7', title: 'T', status: 'IN_PROGRESS', deleted: false, ...over });
    const stopBody = 'Flow stopped (review_ambiguous): Which currency?';

    it('comments on every open delivered ticket and creates none', async () => {
      const f = fixture();
      f.flow.features[0].tickets = [delivered(), delivered({ id: 'd2' }), delivered({ id: 'd3', status: 'CLOSED' }), delivered({ id: 'd4', deleted: true })];
      await f.handle();
      expect(f.effects.commentOnFlowTicket.mock.calls).toEqual([['d1', 'p1', stopBody], ['d2', 'p1', stopBody]]);
      expect(f.tickets.create).not.toHaveBeenCalled();
      expect(f.steps.setTicket).not.toHaveBeenCalled();
    });

    it('asks the questions of a review on the delivered tickets too', async () => {
      const f = fixture();
      f.flow.features[0].tickets = [delivered()];
      await f.handleQuestions();
      expect(f.effects.commentOnFlowTicket).toHaveBeenCalledExactlyOnceWith('d1', 'p1', expect.stringContaining('Which currency?'));
      expect(f.tickets.create).not.toHaveBeenCalled();
    });

    it('takes the open stop ticket of an earlier flow of the feature', async () => {
      const f = fixture();
      f.flows.findOpenStopTicket.mockResolvedValue({ id: 'old', ref: 'SHOP-3' });
      await f.handle();
      expect(f.flows.findOpenStopTicket).toHaveBeenCalledExactlyOnceWith('r1', 'checkout');
      expect(f.tickets.create).not.toHaveBeenCalled();
      expect(f.steps.setTicket).toHaveBeenCalledExactlyOnceWith('f1', 'old');
      expect(f.steps.addFeatureTicket).toHaveBeenCalledExactlyOnceWith('ff1', 'old');
      expect(f.effects.commentOnFlowTicket).toHaveBeenCalledExactlyOnceWith('old', 'p1', stopBody);
    });

    it('comments on the ticket a ruling already opened for the run', async () => {
      const f = fixture();
      f.steps.latestRunJobId.mockResolvedValue('run-1');
      f.effects.openTicketOfRun.mockResolvedValue('finish');
      await f.handle();
      expect(f.tickets.create).not.toHaveBeenCalled();
      expect(f.steps.setTicket).toHaveBeenCalledExactlyOnceWith('f1', 'finish');
      expect(f.effects.commentOnFlowTicket).toHaveBeenCalledExactlyOnceWith('finish', 'p1', stopBody);
    });

    it('ties a new ticket to the run that exists, so the merge moves it', async () => {
      const f = fixture();
      f.steps.latestRunJobId.mockResolvedValue('run-1');
      await f.handle();
      expect(f.steps.latestRunJobId).toHaveBeenCalledExactlyOnceWith('f1', 'ff1');
      expect(f.effects.adoptForRun).toHaveBeenCalledExactlyOnceWith('run-1', { id: 't1', ref: 'SHOP-1' }, creator);
      expect(f.order).toEqual(['lock', 'create', 'link', 'adopt', 'comment', 'commit']);
    });
  });
});
