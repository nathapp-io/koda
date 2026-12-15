/** The part of a Node `ServerResponse` this reads: its `close` event and whether the response was fully sent. */
export interface ClosableResponse {
  readonly writableFinished: boolean;
  once(event: 'close', listener: () => void): unknown;
}

/**
 * A signal that aborts when the response closes before it was sent: the client closed the request. A runner does
 * this whenever it wakes its own sync loop (a turn ended, or a command arrived locally), so the long poll held for it
 * must end instead of answering a socket nobody reads. A close after the response was sent is the normal end.
 */
export function responseCloseSignal(res: ClosableResponse): AbortSignal {
  const controller = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) controller.abort();
  });
  return controller.signal;
}
