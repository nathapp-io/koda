import { SetMetadata } from '@nestjs/common';

/** Runner API keys start with this prefix; agent keys are 64 bare hex characters. */
export const RUNNER_KEY_PREFIX = 'kr_';
export const RUNNER_ROUTE_KEY = 'koda:fleetRunnerRoute';
/** Opt-in per route: answer 403, not 401, to an authenticated human JWT. */
export const RUNNER_USER_FORBIDDEN_KEY = 'koda:fleetRunnerRouteRefusesUsers';

/**
 * Marks a controller or handler as a fleet runner route. CombinedAuthGuard then
 * accepts only runner keys there, and refuses runner keys everywhere else.
 */
export const RunnerRoute = () => SetMetadata(RUNNER_ROUTE_KEY, true);

/**
 * A runner route that answers 403 to a *known* human principal instead of the runner API's
 * 401 `fleet.runnerAuth` (thread-images US-009 AC-8). Absent and invalid credentials still get
 * the 401: only a JWT that verifies proves the caller is a non-runner principal.
 *
 * Every other runner route keeps the 401 direction (fleet-s5b spec, tools route), so this flag
 * stays off unless a spec names the 403.
 */
export const RunnerRouteRefusesUsers = () => SetMetadata(RUNNER_USER_FORBIDDEN_KEY, true);
