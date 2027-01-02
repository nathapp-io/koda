import { maskSecrets } from '../assistant-tool-safety';

/**
 * The untrusted parts of the text a person approves. A masked value may run to the end of its text, so every part is
 * masked by itself: masking the whole card would let one title hide the lines after it. A part also cannot start a
 * line of its own, so it cannot imitate one.
 */

/** Characters that break a line, and the other ones that cannot be seen: `\p{Cf}` has the bidirectional and zero-width marks. */
const LINE_BREAKS = /\r\n?|[\n\v\f\u0085\u2028\u2029]/g;
const INVISIBLE = /[\p{Cc}\p{Cf}]/gu;
const LATER_LINE_INDENT = '    ';

/**
 * Masks a part and shows what cannot be seen as `\u{...}`, because the approved action writes those characters too.
 * A secret that one of them splits is found in the text without them.
 */
function maskPart(text: string): string {
  const keepLines = (show: (char: string) => string) => text.replace(INVISIBLE, (char) => (char === '\n' ? char : show(char)));
  const bare = keepLines(() => '');
  if (bare === text) return maskSecrets(text);
  const masked = maskSecrets(bare);
  return masked === bare ? maskSecrets(keepLines((char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`)) : masked;
}

/** A value that belongs on one line: a title, a name, a branch. */
export function cardField(text: string): string {
  return maskPart(text.replace(LINE_BREAKS, ' ').replaceAll('\t', ' '));
}

/** Free text: its first line continues the line it is put on, and every later one is indented below it. */
export function cardText(text: string): string {
  return maskPart(text.replace(LINE_BREAKS, '\n').replaceAll('\t', ' ')).split('\n').join(`\n${LATER_LINE_INDENT}`);
}

/** A name without the characters that a masked value could start with. */
const PLAIN_NAME = /^[\w .-]+$/;

/** `"name": value`. A plain name such as `api_key` gives its value away as a secret, so the two are masked together. */
export function cardPair(name: string, value: string): string {
  return PLAIN_NAME.test(name) ? cardText(`"${name}": ${value}`) : `"${cardField(name)}": ${cardText(value)}`;
}
