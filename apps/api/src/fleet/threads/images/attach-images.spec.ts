import { describe, expect, it } from 'vitest';
import { encodedCharsOf } from './attach-images';

/**
 * thread-images B4: the raw-byte budget is not the encoded budget. Each image is base64-encoded on its own, so each
 * one pads to a multiple of four characters and a set that totals the accepted 15,728,640 raw bytes can encode past
 * the 20,971,520 characters nax-agent accepts for one message.
 */
describe('encodedCharsOf (B4)', () => {
  it('counts four base64 characters per three bytes, rounding each image up on its own', () => {
    expect(encodedCharsOf([{ sizeBytes: 3 }])).toBe(4);
    // Four bytes pad to eight: the leftover byte still costs a whole group of four.
    expect(encodedCharsOf([{ sizeBytes: 4 }])).toBe(8);
    // Two three-byte images cost eight together, and so does one six-byte image; the per-image padding is what makes
    // a set's total depend on how its bytes are split.
    expect(encodedCharsOf([{ sizeBytes: 3 }, { sizeBytes: 3 }])).toBe(8);
    expect(encodedCharsOf([{ sizeBytes: 6 }])).toBe(8);
    expect(encodedCharsOf([])).toBe(0);
  });

  it('a set inside the raw message budget can still encode past the per-message cap', () => {
    // The exact set B4 names: inside the per-image cap and summing to exactly maxMessageBytes, yet 20,971,524
    // characters — four over the cap — because the 3,932,092-byte image and the 68-byte one pad on their own.
    const sizes = [3_932_092, 3_932_160, 3_932_160, 3_932_160, 68];
    expect(sizes.reduce((total, size) => total + size, 0)).toBe(15_728_640);
    expect(encodedCharsOf(sizes.map((sizeBytes) => ({ sizeBytes })))).toBe(20_971_524);
    expect(encodedCharsOf(sizes.map((sizeBytes) => ({ sizeBytes })))).toBeGreaterThan(20_971_520);
  });

  it('the boundary is allowed: four images at the per-image cap encode to exactly the cap', () => {
    const sizes = [3_932_160, 3_932_160, 3_932_160, 3_932_160];
    expect(encodedCharsOf(sizes.map((sizeBytes) => ({ sizeBytes })))).toBe(20_971_520);
  });
});
