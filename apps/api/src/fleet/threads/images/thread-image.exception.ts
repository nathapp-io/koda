import { AppException } from '@nathapp/nestjs-common';

/** The `threads.*` message prefix an image refusal answers with; its `threads.json` entry carries the status. */
export type ThreadImageMessageKey = `threads.${string}`;

/**
 * thread-images US-004: an image upload refusal, carrying its own HTTP status and its `threads.*` key.
 *
 * `AppException` builds the message key from the prefix and the code (`<prefix>.<status>`), the shape
 * `threads.json` already uses per status, so each refusal names one entry: 413 `threads.imageTooLarge`,
 * 415 `threads.imageType`, 429 `threads.imageQuota`. The `code` is the status, as `FleetBundleException`
 * does, which lets the status travel to the client beside the message.
 */
export class ThreadImageException extends AppException {
  constructor(status: number, key: ThreadImageMessageKey) {
    super(status, {}, key, status);
  }
}
