import type { FastifyAdapter } from '@nestjs/platform-fastify';

/**
 * The Fastify types the specs need, read off Nest's adapter: `fastify` itself is a dependency of
 * `@nestjs/platform-fastify`, not of this package, so it cannot be imported by name here.
 */
const instanceOf = (adapter: FastifyAdapter) => adapter.getInstance();
export type FastifyServer = ReturnType<typeof instanceOf>;
export type InjectMethod = 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT';
