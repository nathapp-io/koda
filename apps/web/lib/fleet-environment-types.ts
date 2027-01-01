/**
 * Wire types and rules of the environment routes (US-004, US-011). Hand-written (the web has no
 * generated client); mirrors apps/api/src/fleet/environments/dto/fleet-environment.dto.ts and the
 * bounds in `domain/fleet-environment.domain.ts`.
 *
 * An environment is a place where a repository's release runs, with an address that answers its
 * version. `repo` is `<owner>/<name>`, `releaseTag` the tag koda last saw for that repository and
 * `watching` the repository's release-watch switch, so a row can say the environment is not watched.
 */
import type { FleetRepo } from '~/lib/fleet-types'

/** `name` is 1 to 80 characters after trimming. */
export const ENVIRONMENT_NAME_MAX = 80
/** `url` is 1 to 500 characters after trimming. */
export const ENVIRONMENT_URL_MAX = 500
/** `versionField` is at most 100 characters. */
export const VERSION_FIELD_MAX = 100
/** The field an environment answers its version at when the body names none. */
export const VERSION_FIELD_DEFAULT = 'version'
/**
 * The shape of a `versionField`: one to five names of letters, digits, hyphens and underscores with
 * dots between them (`version`, `build.version`). The API's `VERSION_FIELD_PATTERN`.
 */
export const VERSION_FIELD_PATTERN = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+){0,4}$/

/** `FleetEnvironmentDto`: one environment as the admin routes answer it. */
export interface FleetEnvironmentDto {
  id: string
  repoId: string
  /** `<owner>/<name>` of the repository the environment belongs to. */
  repo: string
  name: string
  /** The address that answers the version; it holds no credential. */
  url: string
  /** The field of the answer that carries the version. */
  versionField: string
  /** The last version koda read, and when; both null before the first read. */
  version: string | null
  readAt: string | null
  /** The tag koda last saw for the repository; null before the first read. */
  releaseTag: string | null
  /** The repository's release-watch switch: whether koda watches this environment at all. */
  watching: boolean
}

/** `GET /fleet/environments`: every environment of a live project, by repository and then by name. */
export interface FleetEnvironmentList {
  environments: FleetEnvironmentDto[]
}

/** `POST /fleet/environments`: the four fields a new environment is asked for. */
export interface NewFleetEnvironment {
  repoId: string
  name: string
  url: string
  versionField: string
}

/** `PATCH /fleet/environments/:id`: only the fields a person changed. */
export interface FleetEnvironmentPatch {
  name?: string
  url?: string
  versionField?: string
}

/**
 * What the form emits: a new environment with its repository, or an edit with only the fields that
 * differ from the stored one (an edit never offers, and never sends, the repository).
 */
export type FleetEnvironmentFormSubmit =
  | { id: null; values: NewFleetEnvironment }
  | { id: string; values: FleetEnvironmentPatch }

/** Whether a `versionField` the form typed may be sent: the API's rule, checked before the request. */
export function isValidVersionField(value: string): boolean {
  return value.length >= 1 && value.length <= VERSION_FIELD_MAX && VERSION_FIELD_PATTERN.test(value)
}

/**
 * Whether the typed address may be sent: an `http` or `https` URL that carries no user name and no
 * password. The API refuses anything else with 400 before its approval gate, because an approval
 * request stores the body it was opened for — so the form refuses it first and never posts it.
 */
export function isEnvironmentUrl(value: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.hostname === '') return false
  return parsed.username === '' && parsed.password === ''
}

/**
 * The repositories a new environment may be added to: GitHub ones with an App installation. The API
 * answers 422 `github app required` for any other repository, so the form never offers one.
 */
export function installableRepos(repos: readonly FleetRepo[]): FleetRepo[] {
  return repos.filter((repo) => repo.provider === 'github' && repo.githubInstallationId !== null)
}

/** How the repository picker labels one repository: `<owner>/<name>`. */
export function repoLabel(repo: FleetRepo): string {
  return `${repo.owner}/${repo.name}`
}

/**
 * The patch an edit asks for: a field only when its trimmed value differs from the stored one, so a
 * rename sends neither the address nor the field. An empty patch means the person changed nothing.
 */
export function environmentPatch(
  stored: FleetEnvironmentDto,
  next: { name: string; url: string; versionField: string },
): FleetEnvironmentPatch {
  const patch: FleetEnvironmentPatch = {}
  if (next.name !== stored.name) patch.name = next.name
  if (next.url !== stored.url) patch.url = next.url
  if (next.versionField !== stored.versionField) patch.versionField = next.versionField
  return patch
}
