import { THREAD_IMAGE_LIMITS, type ThreadImageRef } from '@nathapp/fleet-protocol';
import { assertSegment } from '../paths/safe-segment';

/** Validate and copy the image references accepted at either runner thread-input boundary. */
export function cleanThreadImageRefs(value: unknown): ThreadImageRef[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > THREAD_IMAGE_LIMITS.maxImages) return null;
  const refs: ThreadImageRef[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const ref = entry as Record<string, unknown>;
    const { id, mime, sha256, sizeBytes } = ref;
    if (typeof id !== 'string') return null;
    try { assertSegment('imageId', id); } catch { return null; }
    if (typeof mime !== 'string' || !(THREAD_IMAGE_LIMITS.mimeTypes as readonly string[]).includes(mime)) return null;
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return null;
    if (typeof sizeBytes !== 'number' || !Number.isInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > THREAD_IMAGE_LIMITS.maxImageBytes) return null;
    refs.push({ id, mime, sha256, sizeBytes });
  }
  return refs;
}
