import { maskSecrets } from '../assistant-tool-safety';

/**
 * The untrusted parts of the text a person approves. A masked value may run to the end of its text, so every part is
 * masked by itself: masking the whole card would let one title hide the lines after it. A part also cannot start a
 * line of its own, so it cannot imitate one.
 */

/** Characters that break a line or cannot be seen. `\p{Cf}` holds the bidirectional marks and the zero-width ones. */
const LINE_BREAKS = /\r\n?|[\n\v\f\u0085\u2028\u2029]/g;
const INVISIBLE = /[\p{Cc}\p{Cf}]/gu;
const LATER_LINE_INDENT = '    ';

/** A value that belongs on one line: a title, a name, a branch. */
export function cardField(text: string): string {
  return maskSecrets(text.replace(LINE_BREAKS, ' ').replace(INVISIBLE, ''));
}

/** Free text: its first line continues the line it is put on, and every later one is indented below it. */
export function cardText(text: string): string {
  return maskSecrets(text.replace(LINE_BREAKS, '\n').replace(/[^\n\t]+/g, (run) => run.replace(INVISIBLE, '')))
    .split('\n').join(`\n${LATER_LINE_INDENT}`);
}
