import { Injectable, Module } from '@nestjs/common';

export type CreatedUserMessage = { threadId: string; messageId: string; clientMessageId: string };

export type ThreadMessageCreatedHook = (message: CreatedUserMessage) => Promise<void>;

/**
 * How another module learns that a person's or agent's message was created in a project thread, without the thread
 * modules depending on it. The producer calls `run` inside the transaction that creates the message, on every such
 * send, so a hook's writes commit or roll back with the message and a hook that fails therefore fails the send. A hook
 * must return without a query or a lock for a message that is not its own.
 */
@Injectable()
export class ThreadMessageCreatedHooks {
  private hooks: readonly ThreadMessageCreatedHook[] = [];

  register(hook: ThreadMessageCreatedHook): void {
    this.hooks = [...this.hooks, hook];
  }

  async run(message: CreatedUserMessage): Promise<void> {
    for (const hook of this.hooks) await hook(message);
  }
}

/** A leaf module, so every producer and consumer of the hooks can import it without a cycle. */
@Module({ providers: [ThreadMessageCreatedHooks], exports: [ThreadMessageCreatedHooks] })
export class ThreadMessageCreatedHooksModule {}
