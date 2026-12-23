import { Injectable, Module } from '@nestjs/common';

/** Message statuses that mean a person's or agent's message will never reach the thread's agent. */
export const UNDELIVERED_MESSAGE_STATUSES: readonly string[] = ['discarded', 'errored'];

export type ThreadUndeliveredHook = (threadId: string, messageIds: readonly string[]) => Promise<void>;

/**
 * How another module learns that messages became undelivered, without the thread modules depending on it. A producer
 * calls `run` inside the transaction that discarded or errored them, so a hook's writes commit or roll back with that
 * change; a hook that fails therefore fails it. The live `thread` event the producer publishes after its commit is what
 * refreshes an open page.
 */
@Injectable()
export class ThreadUndeliveredHooks {
  private hooks: readonly ThreadUndeliveredHook[] = [];

  register(hook: ThreadUndeliveredHook): void {
    this.hooks = [...this.hooks, hook];
  }

  async run(threadId: string, messageIds: readonly string[]): Promise<void> {
    if (messageIds.length === 0) return;
    for (const hook of this.hooks) await hook(threadId, messageIds);
  }
}

/** A leaf module, so every producer and consumer of the hooks can import it without a cycle. */
@Module({ providers: [ThreadUndeliveredHooks], exports: [ThreadUndeliveredHooks] })
export class ThreadUndeliveredHooksModule {}
