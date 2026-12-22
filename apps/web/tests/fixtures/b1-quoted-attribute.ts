/**
 * Branch review B1 / US-006 AC-8: HTML whose *quoted attribute value* holds a `>` and a tag-like
 * string. An attribute value is data, but serializers write it in one of two ways:
 *
 * - raw: `<`/`>` are left as they are. Browsers without the 2025 HTML serialization change do this, and
 *   the sanitizer uses the browser's own serializer there.
 * - escaped: `<`/`>` become `&lt;`/`&gt;`. The server-side sanitizer does this since parse5 8.1.1, and so
 *   do newer browsers.
 *
 * Both reach the linkifier in production, so both are fixtures.
 *
 * Two specs use them, and neither can run the production sanitizer itself — jest's CommonJS
 * runtime cannot load `isomorphic-dompurify` (jsdom → ESM-only `@exodus/bytes`), so
 * `tests/lib/thread-markdown.spec.ts` replaces it with a double. That is why the bytes live here
 * as one shared fixture:
 *
 * - the jest spec feeds them to the module through the double (the linkifier's own behaviour), and
 * - `tests/harness/thread-markdown-real-sanitizer.ts` (run by `bun run test`) feeds the very same
 *   raw bytes to the real marked + isomorphic-dompurify stack and asserts, with a real HTML parser,
 *   that the sanitizer returns the escaped form and that nothing in them becomes markup.
 *
 * A sanitizer upgrade that changes the escaped bytes therefore fails the harness first, in the one place
 * the claim "the double is faithful" can actually be checked.
 */

/** A path that sits in an attribute value, with a tag-like string beside it in that value. */
export const B1_QUOTED_ATTRIBUTE_HTML =
  '<span title="> /sandbox/tickets/SB-3 <svg onload=alert(1)>">hello</span>'

/** The same `>`-in-attribute shape, with the path in a real text node of the element. */
export const B1_QUOTED_ATTRIBUTE_TEXT_NODE_HTML =
  '<span title="a > b <svg onload=alert(1)>">see /sandbox/tickets/SB-3 now</span>'

/** `B1_QUOTED_ATTRIBUTE_HTML` as the server-side sanitizer returns it. */
export const B1_QUOTED_ATTRIBUTE_ESCAPED_HTML =
  '<span title="&gt; /sandbox/tickets/SB-3 &lt;svg onload=alert(1)&gt;">hello</span>'

/** `B1_QUOTED_ATTRIBUTE_TEXT_NODE_HTML` as the server-side sanitizer returns it. */
export const B1_QUOTED_ATTRIBUTE_TEXT_NODE_ESCAPED_HTML =
  '<span title="a &gt; b &lt;svg onload=alert(1)&gt;">see /sandbox/tickets/SB-3 now</span>'
