/** The parts of a Fastify route's options this hook reads and sets. */
type RouteOptionsLike = { bodyLimit?: number; config?: { bodyLimit?: number } }
type FastifyLike = { addHook: (name: 'onRoute', fn: (route: RouteOptionsLike) => void) => void }

/**
 * Lets a handler raise its own body limit with `@RouteConfig({ bodyLimit })`: Nest can set a route's Fastify
 * `config` but not its `bodyLimit`, so this copies the one to the other as the route is registered. The raw-body
 * hook reads the declared limit back from the request's route config.
 */
export function registerRouteBodyLimitHook(fastify: FastifyLike): void {
  fastify.addHook('onRoute', (route) => {
    const limit = route.config?.bodyLimit
    if (limit !== undefined) route.bodyLimit = limit
  })
}
