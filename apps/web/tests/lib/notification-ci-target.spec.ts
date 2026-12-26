import { describe, expect, test } from '@jest/globals'
import { notificationText } from '~/lib/notifications'
import type { NotificationDto } from '~/lib/notification-types'
import { enI18n, localeI18n } from '../helpers/fleet-harness'
import zh from '../../i18n/locales/zh.json'

const added = (kind: string, environment = '') => ({
  kind: 'ci_target_added', title: 'fallback', params: { name: 'NPM_TOKEN', repo: 'acme/app', kind, environment, scope: 'PROJECT' },
}) as unknown as NotificationDto

describe('notificationText for ci_target_added', () => {
  test.each([
    ['GITHUB_REPO', '', 'repository secret'],
    ['GITHUB_ENVIRONMENT', 'production', 'environment secret, production'],
    ['GITLAB_PROJECT', '*', 'project variable, all environments'],
    ['SOMETHING_NEW', '', 'CI'],
  ])('%s reads as %s', (kind, environment, place) => {
    expect(notificationText(added(kind, environment), enI18n())).toBe(`Secret NPM_TOKEN is now copied to acme/app (${place})`)
  })

  test('is worded in Chinese too, with no key showing', () => {
    const text = notificationText(added('GITHUB_ENVIRONMENT', 'production'), localeI18n(zh))
    expect(text).toContain('环境机密，production')
    expect(text).not.toContain('notifications.')
  })
})
