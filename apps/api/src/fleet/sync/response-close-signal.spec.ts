import { EventEmitter } from 'node:events';
import { responseCloseSignal } from './response-close-signal';

/** The two members of a ServerResponse the helper reads. */
class FakeResponse extends EventEmitter {
  writableFinished = false;
}

describe('responseCloseSignal', () => {
  it('aborts when the response closes before it finished (the runner closed the request)', () => {
    const res = new FakeResponse();
    const signal = responseCloseSignal(res);
    expect(signal.aborted).toBe(false);
    res.emit('close');
    expect(signal.aborted).toBe(true);
  });

  it('does not abort when the response closes after it was sent', () => {
    const res = new FakeResponse();
    const signal = responseCloseSignal(res);
    res.writableFinished = true;
    res.emit('close');
    expect(signal.aborted).toBe(false);
  });

  it('drops its listener once the response closed', () => {
    const res = new FakeResponse();
    responseCloseSignal(res);
    res.emit('close');
    expect(res.listenerCount('close')).toBe(0);
  });
});
