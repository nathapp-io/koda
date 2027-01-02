import { describe, expect, jest, test, beforeAll } from '@jest/globals'
import {
  ALL_KEYS, environmentRow, listing, mountOperatorPage,
} from '../helpers/operator-environments'
import { enI18n } from '../helpers/fleet-harness'
import { ApiError } from '../../composables/useApi'

/**
 * US-011 — the Environments section of the Operator page (the model of the Heartbeats spec): the
 * permission gate the page mounts it with, the rows (name, repository, version or "Not read yet",
 * latest release, when it was last read, "Not watched"), the controls each gated on its own key, the
 * confirmation before a delete, and its own poll.
 */
beforeAll(async () => {
  // The first mount compiles the page and every module it imports; pay that once, in a hook with
  // its own budget, so no test's own budget carries it.
  const warm = mountOperatorPage()
  await warm.settle()
  warm.app.unmount()
}, 60_000)

describe('admin operator page — Environments (US-011)', () => {
  test('AC-1: the page shows the Environments section to a user with fleet.environment.read', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]) })
    await p.settle()

    expect(p.byId('fleet-operator-environments')).toHaveLength(1)
    expect(p.byId('fleet-environment-row')).toHaveLength(1)
    expect(p.paths()).toContain('/fleet/environments')
    p.app.unmount()
  })

  test('AC-1: without fleet.environment.read the page shows no section and reads no environment', async () => {
    const p = mountOperatorPage({
      keys: ALL_KEYS.filter((key) => key !== 'fleet.environment.read'),
      environments: () => listing([environmentRow()]),
    })
    await p.settle()

    expect(p.byId('fleet-operator-environments')).toHaveLength(0)
    expect(p.byId('fleet-environment-row')).toHaveLength(0)
    expect(p.paths()).not.toContain('/fleet/environments')
    expect(p.app.text()).not.toContain('production')
    p.app.unmount()
  })

  test('AC-2: a row shows the name, the repository, the version and the latest release', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]) })
    await p.settle()

    const row = p.byId('fleet-environment-row')[0]
    const text = p.app.textOf(row)
    expect(text).toContain('production')
    expect(text).toContain('acme/web')
    expect(text).toContain('0.6.0')
    expect(text).toContain('v0.7.0')
    expect(p.app.textOf(p.byId('fleet-environment-version')[0])).toBe('0.6.0')
    expect(p.app.textOf(p.byId('fleet-environment-release')[0])).toBe('Latest release v0.7.0')
    p.app.unmount()
  })

  test('AC-2: a row says when the version was last read, as an age from readAt', async () => {
    // The API answers no server time for environments, so the age runs on the client clock, which
    // this test pins a day ahead of the stored `readAt`.
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => Date.parse('2026-10-05T12:00:00.000Z') + 86_400_000)
    try {
      const p = mountOperatorPage({ environments: () => listing([environmentRow()]) })
      await p.settle()

      expect(p.app.textOf(p.byId('fleet-environment-read')[0])).toBe('Last read 1d ago')
      p.app.unmount()
    } finally {
      spy.mockRestore()
    }
  })

  test('a row with no version and no read says so, and a repository with no release reads None', async () => {
    const p = mountOperatorPage({
      environments: () => listing([environmentRow({ id: 'e2', name: 'staging', version: null, readAt: null, releaseTag: null })]),
    })
    await p.settle()

    expect(p.app.textOf(p.byId('fleet-environment-version')[0])).toBe(enI18n().t('fleet.operator.environments.notReadYet'))
    expect(p.app.textOf(p.byId('fleet-environment-read')[0])).toBe('Never read')
    expect(p.app.textOf(p.byId('fleet-environment-release')[0])).toBe('Latest release None')
    p.app.unmount()
  })

  test('AC-3: a row without a version shows "Not read yet"', async () => {
    const p = mountOperatorPage({
      environments: () => listing([environmentRow({ version: null, readAt: null })]),
    })
    await p.settle()

    expect(p.byId('fleet-environment-version')).toHaveLength(1)
    expect(p.app.textOf(p.byId('fleet-environment-version')[0])).toBe('Not read yet')
    p.app.unmount()
  })

  test('AC-4: a row with watching false shows "Not watched"', async () => {
    const p = mountOperatorPage({
      environments: () => listing([
        environmentRow({ id: 'e1', name: 'demo', watching: false }),
        environmentRow({ id: 'e2', name: 'production', watching: true }),
      ]),
    })
    await p.settle()

    expect(p.byId('fleet-environment-not-watched')).toHaveLength(1)
    const unwatched = p.byId('fleet-environment-row').find((row) => row.props['data-environment'] === 'e1')
    const watched = p.byId('fleet-environment-row').find((row) => row.props['data-environment'] === 'e2')
    if (!unwatched || !watched) throw new Error('a row of each environment must be rendered')
    expect(p.app.textOf(unwatched)).toContain('Not watched')
    expect(p.app.textOf(watched)).not.toContain('Not watched')
    p.app.unmount()
  })

  test('the section holds a poll of its own: it reads when it opens and again on its 15 s tick', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]) })
    await p.settle()
    expect(p.environmentReads()).toBe(1)
    // Two pollers on 15 s: the page's own, and the section's — the section is not read through the page.
    expect(p.pollerCount(15_000)).toBe(2)

    await p.pollEnvironments()
    expect(p.environmentReads()).toBe(2)
    p.app.unmount()
  })

  test('a first read that fails says so and offers a retry, not the last data', async () => {
    const p = mountOperatorPage({ environments: () => { throw new ApiError(50000, 'bad gateway') } })
    await p.settle()

    expect(p.byId('fleet-environment-load-failed')).toHaveLength(1)
    expect(p.byId('fleet-environment-stale')).toHaveLength(0)
    p.app.unmount()
  })

  test('a failed read keeps the last rows and says they are out of date', async () => {
    let fail = false
    const p = mountOperatorPage({
      environments: () => {
        if (fail) throw new ApiError(50000, 'bad gateway')
        return listing([environmentRow()])
      },
    })
    await p.settle()
    expect(p.byId('fleet-environment-row')).toHaveLength(1)
    expect(p.byId('fleet-environment-stale')).toHaveLength(0)

    fail = true
    await p.pollEnvironments()
    expect(p.byId('fleet-environment-row')).toHaveLength(1)
    expect(p.app.textOf(p.byId('fleet-environment-stale')[0])).toBe('Could not refresh. Showing the last data.')
    p.app.unmount()
  })

  test('a write that finishes after another form was opened leaves that form and its input alone', async () => {
    const held: Array<(value: unknown) => void> = []
    const p = mountOperatorPage({
      environments: () => listing([
        environmentRow({ id: 'e1', name: 'production' }),
        environmentRow({ id: 'e2', name: 'staging' }),
      ]),
      patch: () => new Promise<unknown>((resolve) => { held.push(resolve) }),
    })
    await p.settle()
    p.clickRow('fleet-environment-edit', 'e1')
    await p.settle()
    p.set('fleet-environment-form-name', 'prod-eu')
    await p.submit()
    await p.settle()
    expect(p.api.patch).toHaveBeenCalledTimes(1)

    // The dialog is dismissed and another environment is opened while the write is still out.
    p.click('fleet-environment-form-cancel')
    await p.settle()
    expect(p.byId('fleet-environment-form')).toHaveLength(0)
    p.clickRow('fleet-environment-edit', 'e2')
    await p.settle()
    p.set('fleet-environment-form-name', 'staging-eu')

    // The first request answers: the open form stays open with what was typed in it.
    held[0](environmentRow({ id: 'e1', name: 'prod-eu' }))
    await p.settle()

    expect(p.byId('fleet-environment-form')).toHaveLength(1)
    expect(p.fieldValue('fleet-environment-form-name')).toBe('staging-eu')
    p.app.unmount()
  })

  test('AC-9: Delete sends DELETE only after the confirmation, and the section reads again', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]) })
    await p.settle()
    p.clickRow('fleet-environment-delete')
    await p.settle()

    expect(p.confirms).toHaveLength(1)
    expect(p.confirms[0]).toMatchObject({ confirmLabel: 'Delete', destructive: true })
    expect(p.confirms[0].title).toContain('production')
    expect(p.order).toEqual(['confirm', 'delete'])
    expect(p.api.delete.mock.calls).toEqual([['/fleet/environments/e1']])
    expect(p.environmentReads()).toBe(2)
    p.app.unmount()
  })

  test('AC-9: when the confirmation is refused no DELETE is sent', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]), confirmAnswer: false })
    await p.settle()
    p.clickRow('fleet-environment-delete')
    await p.settle()

    expect(p.confirms).toHaveLength(1)
    expect(p.api.delete).not.toHaveBeenCalled()
    p.app.unmount()
  })

  test('a second Delete click while the delete is in flight sends one DELETE', async () => {
    const held: Array<(value: unknown) => void> = []
    const p = mountOperatorPage({
      environments: () => listing([environmentRow()]),
      delete_: () => new Promise<unknown>((resolve) => { held.push(resolve) }),
    })
    await p.settle()
    p.clickRow('fleet-environment-delete')
    await p.settle()
    expect(p.api.delete).toHaveBeenCalledTimes(1)

    p.clickRow('fleet-environment-delete')
    await p.settle()
    expect(p.confirms).toHaveLength(1)
    expect(p.api.delete).toHaveBeenCalledTimes(1)
    expect(p.rowControl('fleet-environment-delete')?.props.disabled).toBe(true)

    held[0](undefined)
    await p.settle()
    expect(p.rowControl('fleet-environment-delete')?.props.disabled).toBe(false)
    p.app.unmount()
  })

  test('AC-10: without the write keys the row has no Edit and no Delete, and no Add above it', async () => {
    const without = mountOperatorPage({
      keys: ['fleet.operator.read', 'fleet.environment.read'],
      environments: () => listing([environmentRow()]),
    })
    await without.settle()
    expect(without.byId('fleet-environment-row')).toHaveLength(1)
    expect(without.byId('fleet-environment-add')).toHaveLength(0)
    expect(without.byId('fleet-environment-edit')).toHaveLength(0)
    expect(without.byId('fleet-environment-delete')).toHaveLength(0)
    without.app.unmount()

    const withUpdate = mountOperatorPage({
      keys: ['fleet.operator.read', 'fleet.environment.read', 'fleet.environment.update'],
      environments: () => listing([environmentRow()]),
    })
    await withUpdate.settle()
    expect(withUpdate.byId('fleet-environment-edit')).toHaveLength(1)
    expect(withUpdate.byId('fleet-environment-delete')).toHaveLength(0)
    expect(withUpdate.byId('fleet-environment-add')).toHaveLength(0)
    withUpdate.app.unmount()

    const withCreate = mountOperatorPage({
      keys: ['fleet.operator.read', 'fleet.environment.read', 'fleet.environment.create'],
      environments: () => listing([environmentRow()]),
    })
    await withCreate.settle()
    expect(withCreate.byId('fleet-environment-add')).toHaveLength(1)
    expect(withCreate.byId('fleet-environment-edit')).toHaveLength(0)
    withCreate.app.unmount()

    const withDelete = mountOperatorPage({
      keys: ['fleet.operator.read', 'fleet.environment.read', 'fleet.environment.delete'],
      environments: () => listing([environmentRow()]),
    })
    await withDelete.settle()
    expect(withDelete.byId('fleet-environment-delete')).toHaveLength(1)
    expect(withDelete.byId('fleet-environment-edit')).toHaveLength(0)
    withDelete.app.unmount()
  })

  test('an empty answer says there are no environments yet', async () => {
    const p = mountOperatorPage({ environments: () => listing([]) })
    await p.settle()

    expect(p.app.textOf(p.byId('fleet-environment-empty')[0])).toBe(enI18n().t('fleet.operator.environments.empty'))
    expect(p.byId('fleet-environment-list')).toHaveLength(0)
    p.app.unmount()
  })
})
