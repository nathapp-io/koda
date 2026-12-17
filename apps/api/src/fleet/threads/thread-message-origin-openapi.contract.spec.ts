import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type Property = { type?: string; nullable?: boolean; enum?: string[]; description?: string };
type Schema = { properties?: Record<string, Property> };
type OpenApi = { components: { schemas: Record<string, Schema> } };

const spec = JSON.parse(readFileSync(join(__dirname, '../../../../../openapi.json'), 'utf8')) as OpenApi;

/**
 * thread-pipeline-awareness US-005: the message read answers `origin`, so the committed contract has to publish it —
 * a client (the CLI's generated types, the web page of US-008) cannot read a field the spec never names.
 */
describe('thread message origin OpenAPI contract', () => {
  it('publishes origin on ChatMessageDto as a nullable string documented with the wake value', () => {
    const origin = spec.components.schemas['ChatMessageDto']?.properties?.['origin'];

    expect(origin).toEqual(expect.objectContaining({ nullable: true, enum: ['wake'] }));
    expect(origin?.type).toBe('string');
  });
});
