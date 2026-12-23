import { AppException } from '@nathapp/nestjs-common';

/** The `mocks.*` message prefix a refusal answers with. */
export type MockMessageKey = `mocks.${string}`;

/**
 * A mock refusal, carrying its own HTTP status. The `code` is the status, as `ThreadImageException`
 * does, so the message key is `<prefix>.<status>`; `data` holds what the message and a tool caller need
 * to act on it (the invalid reason, the failing edit index).
 */
export class MockException extends AppException {
  constructor(status: number, prefix: MockMessageKey, data: Record<string, unknown> = {}) {
    super(status, data, prefix, status);
  }
}
