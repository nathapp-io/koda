import { registerRouteBodyLimitHook } from './route-body-limit.hook'

type Route = { bodyLimit?: number; config?: { bodyLimit?: number } }

function register(): (route: Route) => void {
  let onRoute: (route: Route) => void = () => undefined
  registerRouteBodyLimitHook({ addHook: (_name, fn) => { onRoute = fn } })
  return onRoute
}

describe('registerRouteBodyLimitHook', () => {
  it('gives a route the body limit its config declares', () => {
    const route: Route = { config: { bodyLimit: 2048 } }
    register()(route)
    expect(route.bodyLimit).toBe(2048)
  })

  it.each([{}, { config: {} }])('leaves a route that declares none unchanged: %j', (route: Route) => {
    register()(route)
    expect(route).not.toHaveProperty('bodyLimit')
  })
})
