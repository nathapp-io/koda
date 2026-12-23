/**
 * The `Content-Security-Policy` of every response the web app sends. A mock's own policy cannot stop its
 * frame from navigating away, so the embedding page has to (`lib/mock-frame.ts`). The frame of a mock is
 * filled from `srcdoc`, which `frame-src` does not govern. Only `frame-src`: it restricts nothing else.
 */
export const APP_FRAME_POLICY = "frame-src 'none'"
