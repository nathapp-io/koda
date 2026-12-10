import { Prisma } from '../../generated/prisma/client';
import {
  cappedSpendUsd, sendRefusal, steersRunningTurn, THREAD_MIN_PROTOCOL_VERSION, THREAD_OPEN_MESSAGE_STATUSES, THREAD_QUEUED_INPUT_LIMIT,
  THREAD_QUEUED_INPUT_STATUSES, type ThreadSendState, type ThreadSteerState,
} from './thread-send-rules';

const open: ThreadSendState = { threadsEnabled: true, status: 'ACTIVE', costUsd: '0', maxCostUsd: '5' };
const withState = (over: Partial<ThreadSendState>): ThreadSendState => ({ ...open, ...over });

describe('thread-steer send statuses (US-002)', () => {
  it('exports the open list as pending and streaming, in that order', () => {
    expect(THREAD_OPEN_MESSAGE_STATUSES).toEqual(['pending', 'streaming']);
  });

  it('exports the queued-input list as steering and waiting, in that order', () => {
    expect(THREAD_QUEUED_INPUT_STATUSES).toEqual(['steering', 'waiting']);
  });

  it('keeps the queue cap at five messages', () => {
    expect(THREAD_QUEUED_INPUT_LIMIT).toBe(5);
  });

  it('never answers inputQueueFull from sendRefusal: it is the detail DTO’s, not a send refusal', () => {
    expect(sendRefusal(withState({ turnInFlight: true }))).not.toBe('inputQueueFull');
    // The same five queued messages the cap counts refuse nothing on their own.
    expect(sendRefusal(withState({ job: { state: 'RUNNING', closeRequested: false } }))).toBeNull();
  });
});

describe('steersRunningTurn', () => {
  const steerable: ThreadSteerState = {
    backendKind: 'native', hasImages: false, openTurn: true,
    job: { state: 'RUNNING', hasRunner: true, closeRequested: false }, runnerSteers: true, hasWaiting: false,
  };
  const withSteer = (over: Partial<ThreadSteerState>): ThreadSteerState => ({ ...steerable, ...over });

  it('steers when every rule holds', () => {
    expect(steersRunningTurn(steerable)).toBe(true);
  });

  it('waits without a pending or streaming message, however else it looks', () => {
    expect(steersRunningTurn(withSteer({ openTurn: false }))).toBe(false);
  });

  it('waits on an ACP backend, which has no steer', () => {
    expect(steersRunningTurn(withSteer({ backendKind: 'acp' }))).toBe(false);
  });

  it('waits when the send carries images', () => {
    expect(steersRunningTurn(withSteer({ hasImages: true }))).toBe(false);
  });

  it('waits unless the turn\'s job is RUNNING with a runner', () => {
    expect(steersRunningTurn(withSteer({ job: { state: 'QUEUED', hasRunner: true, closeRequested: false } }))).toBe(false);
    expect(steersRunningTurn(withSteer({ job: { state: 'RUNNING', hasRunner: false, closeRequested: false } }))).toBe(false);
    expect(steersRunningTurn(withSteer({ job: null }))).toBe(false);
  });

  it('waits when a THREAD_CLOSE is already queued at the job\'s epoch', () => {
    expect(steersRunningTurn(withSteer({ job: { state: 'RUNNING', hasRunner: true, closeRequested: true } }))).toBe(false);
  });

  it('waits when the runner did not advertise threadSteer', () => {
    expect(steersRunningTurn(withSteer({ runnerSteers: false }))).toBe(false);
  });

  it('waits behind a message that is already waiting, so a steer never overtakes it', () => {
    expect(steersRunningTurn(withSteer({ hasWaiting: true }))).toBe(false);
  });
});

describe('sendRefusal', () => {
  it('lets a send through when every check passes', () => {
    expect(sendRefusal(open)).toBeNull();
  });

  it('refuses disabled threads only when the flag is explicitly false', () => {
    expect(sendRefusal(withState({ threadsEnabled: false }))).toBe('disabled');
    expect(sendRefusal({ status: 'ACTIVE', costUsd: '0', maxCostUsd: '5' })).toBeNull();
  });

  it('answers archived before the cost cap (archived wins over costCap)', () => {
    expect(sendRefusal(withState({ status: 'ARCHIVED', costUsd: '5', maxCostUsd: '5' }))).toBe('archived');
  });

  it('refuses at the cost cap, not below it', () => {
    expect(sendRefusal(withState({ costUsd: '5', maxCostUsd: '5' }))).toBe('costCap');
    expect(sendRefusal(withState({ costUsd: '4.9999', maxCostUsd: '5' }))).toBeNull();
  });

  it('counts the estimate of an unpriced agent toward the cap', () => {
    expect(sendRefusal(withState({ costUsd: '0', estimatedCostUsd: '5', maxCostUsd: '5' }))).toBe('costCap');
    expect(sendRefusal(withState({ costUsd: '0', estimatedCostUsd: '4.9999', maxCostUsd: '5' }))).toBeNull();
    expect(sendRefusal(withState({ costUsd: '2', estimatedCostUsd: new Prisma.Decimal('3'), maxCostUsd: '5' }))).toBe('costCap');
  });

  it('treats a missing estimate as nothing spent', () => {
    expect(sendRefusal(withState({ costUsd: '4.9999', estimatedCostUsd: null, maxCostUsd: '5' }))).toBeNull();
  });

  it('compares cost as decimals, not floats', () => {
    expect(sendRefusal(withState({ costUsd: new Prisma.Decimal('0.3'), maxCostUsd: new Prisma.Decimal('0.3') }))).toBe('costCap');
  });

  it('refuses under a paused budget policy', () => {
    expect(sendRefusal(withState({ pausedPolicy: { id: 'policy-1' } }))).toBe('budgetPaused');
  });

  it('refuses an offline pinned runner', () => {
    expect(sendRefusal(withState({ runner: { online: false, protocolVersion: THREAD_MIN_PROTOCOL_VERSION } }))).toBe('runnerOffline');
  });

  it('refuses a runner below the thread protocol version', () => {
    expect(sendRefusal(withState({ runner: { online: true, protocolVersion: THREAD_MIN_PROTOCOL_VERSION - 1 } }))).toBe('runnerOutdated');
  });

  it('refuses while the current job is uploading', () => {
    expect(sendRefusal(withState({ job: { state: 'UPLOADING', closeRequested: false } }))).toBe('closing');
  });

  it('refuses a running job that has a THREAD_CLOSE at its epoch', () => {
    expect(sendRefusal(withState({ job: { state: 'RUNNING', closeRequested: true } }))).toBe('closing');
  });

  it('allows a running job with no close queued', () => {
    expect(sendRefusal(withState({ job: { state: 'RUNNING', closeRequested: false } }))).toBeNull();
  });

  it('refuses while a turn is pending or streaming', () => {
    expect(sendRefusal(withState({ turnInFlight: true }))).toBe('turnRunning');
  });

  it('refuses while the current job is queued or assigned', () => {
    expect(sendRefusal(withState({ job: { state: 'QUEUED', closeRequested: false } }))).toBe('turnRunning');
    expect(sendRefusal(withState({ job: { state: 'ASSIGNED', closeRequested: false } }))).toBe('turnRunning');
  });

  it('checks in the documented order: budget before the runner and job checks', () => {
    expect(sendRefusal(withState({
      pausedPolicy: { id: 'p' }, runner: { online: false, protocolVersion: 1 }, job: { state: 'UPLOADING', closeRequested: false },
    }))).toBe('budgetPaused');
  });
});

describe('cappedSpendUsd', () => {
  it('adds the estimate to the real cost', () => {
    expect(cappedSpendUsd('0.25', '0.1').toString()).toBe('0.35');
  });

  it('is the real cost alone when there is no estimate', () => {
    expect(cappedSpendUsd(new Prisma.Decimal('1.5'), null).toString()).toBe('1.5');
    expect(cappedSpendUsd('1.5', undefined).toString()).toBe('1.5');
  });

  it('adds as decimals, not floats', () => {
    expect(cappedSpendUsd('0.1', '0.2').equals('0.3')).toBe(true);
  });
});
