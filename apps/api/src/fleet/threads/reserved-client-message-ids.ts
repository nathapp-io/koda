import { ValidationAppException } from '@nathapp/nestjs-common';

/**
 * What every client message id of a mock send starts with. The thread accepts `[A-Za-z0-9_-]{1,64}` only.
 * Creating a message under one marks mock comments as delivered, so no public caller may choose it.
 */
export const MOCK_SEND_ID_PREFIX = 'mock-send-';

/**
 * For the PUBLIC message routes only, before their gate: koda's own sends and the replay of a held one use the
 * reserved ids, so this must not move into the shared send, the DTO or the registered commands.
 */
export function assertClientMessageIdNotReserved(clientMessageId: unknown): void {
  if (typeof clientMessageId === 'string' && clientMessageId.startsWith(MOCK_SEND_ID_PREFIX)) {
    throw new ValidationAppException({ reason: 'clientMessageId' }, 'threads.input');
  }
}
