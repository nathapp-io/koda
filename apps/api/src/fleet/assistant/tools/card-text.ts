import { maskForCard, namesSecret } from '../assistant-tool-safety';

/**
 * The untrusted parts of the text a person approves. A masked value may run to the end of its text, so every part is
 * masked by itself: masking the whole card would let one title hide the lines after it. A part also cannot start a
 * line of its own, so it cannot imitate one.
 */

/**
 * Characters that break a line, and the other ones that cannot be seen: `\p{Cf}` has the bidirectional and zero-width
 * marks. The rest are blank letters, and variation selectors, which can carry hidden text. One U+FE0E or U+FE0F after
 * another character only picks how an emoji looks.
 */
const LINE_BREAKS = /\r\n?|[\n\v\f\u0085\u2028\u2029]/g;
const INVISIBLE = /\p{Cc}|\p{Cf}|\u034F|\u115F|\u1160|\u17B4|\u17B5|\u2800|\u3164|\uFFA0|[\uFE00-\uFE0D]|[\u{E0100}-\u{E01EF}]|(?<=[\uFE00-\uFE0F])[\uFE0E\uFE0F]/gu;
const LATER_LINE_INDENT = '    ';

/**
 * Masks a part and shows what cannot be seen as `\u{...}`, because the approved action writes those characters too.
 * They can also split a secret or hide where it starts. So a part that has both is not shown at all, and says why.
 */
function maskPart(text: string): string {
  const hidden = (text.match(INVISIBLE) ?? []).filter((char) => char !== '\n').length;
  if (hidden === 0) return maskForCard(text);
  const replaced = (show: (char: string) => string) => text.replace(INVISIBLE, (char) => (char === '\n' ? char : show(char)));
  const bare = replaced(() => '');
  const shown = replaced((char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`);
  return maskForCard(bare) === bare && maskForCard(shown) === shown ? shown : `[masked: a secret and ${hidden} hidden character(s)]`;
}

/** A value that belongs on one line: a title, a name, a branch. */
export function cardField(text: string): string {
  return maskPart(text.replace(LINE_BREAKS, ' ').replaceAll('\t', ' '));
}

/** Free text: its first line continues the line it is put on, and every later one is indented below it. */
export function cardText(text: string): string {
  return maskPart(text.replace(LINE_BREAKS, '\n').replaceAll('\t', ' ')).split('\n').join(`\n${LATER_LINE_INDENT}`);
}

/**
 * `"name": value`. Under a name such as `api_key` the first word of the value is taken for the secret. The rest stays
 * visible, because the action writes all of it.
 */
export function cardPair(name: string, value: string): string {
  const label = `"${cardField(name)}": `;
  if (!namesSecret(name)) return label + cardText(value);
  const [, rest = ''] = /^\s*\S+([\s\S]*)$/.exec(value) ?? [];
  return `${label}[masked]${cardText(rest)}`;
}
