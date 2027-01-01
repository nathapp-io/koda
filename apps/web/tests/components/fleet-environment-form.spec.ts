import { describe, expect, test, beforeAll } from '@jest/globals'
import {
  ALL_KEYS, environmentRow, listing, mountOperatorPage, pendingSummary, repoPage, repoRow,
} from '../helpers/operator-environments'
import { enI18n } from '../helpers/fleet-harness'
import { ApiError } from '../../composables/useApi'
import { MAX_REPO_PAGES } from '~/lib/repo-pages'

/**
 * US-011 — the environment form, driven through the Operator page: the repository picker offers only
 * GitHub repositories with an App installation, a create posts its four fields, an edit posts only
 * what changed and offers no repository, an empty name or address shows an error and sends nothing,
 * a refusal keeps what was typed, a pending approval shows its notice, and a create cannot be sent
 * when the repositories cannot be listed.
 */
beforeAll(async () => {
  const warm = mountOperatorPage()
  await warm.settle()
  warm.app.unmount()
}, 60_000)

/** The repository registry: two repositories a create may use, and two it may not. */
const REPOS = repoPage([
  repoRow({ id: 'r1', owner: 'acme', name: 'web' }),
  // A GitLab repository is never offered, whatever installation id the row carries.
  repoRow({ id: 'r2', provider: 'gitlab', owner: 'acme', name: 'shop', host: 'gitlab.com', githubInstallationId: '42' }),
  // A GitHub repository whose App is not installed on it.
  repoRow({ id: 'r3', owner: 'acme', name: 'api', githubInstallationId: null }),
  repoRow({ id: 'r4', owner: 'acme', name: 'docs' }),
])

describe('admin operator page — the environment form (US-011)', () => {
  test('AC-5: the repository picker offers only GitHub repositories with an installation', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]), repos: () => REPOS })
    await p.settle()
    p.click('fleet-environment-add')
    await p.settle()

    expect(p.optionLabels('fleet-environment-form-repo')).toEqual(['acme/web', 'acme/docs'])
    expect(p.optionValues('fleet-environment-form-repo')).toEqual(['r1', 'r4'])
    p.app.unmount()
  })

  test('AC-5: an eligible repository that is only on the second page is offered too', async () => {
    const pages = [
      { ...repoPage([repoRow({ id: 'r3', owner: 'acme', name: 'api', githubInstallationId: null })]), hasNext: true },
      { ...repoPage([repoRow({ id: 'r9', owner: 'acme', name: 'later' })]), current: 2, hasNext: false },
    ]
    const p = mountOperatorPage({
      environments: () => listing([environmentRow()]),
      repos: (_path, query) => pages[Number(query?.current ?? '1') - 1] ?? repoPage([]),
    })
    await p.settle()
    p.click('fleet-environment-add')
    await p.settle()

    expect(p.repoReads()).toBe(2)
    expect(p.optionLabels('fleet-environment-form-repo')).toEqual(['acme/later'])
    expect(p.optionValues('fleet-environment-form-repo')).toEqual(['r9'])
    expect(p.byId('fleet-environment-form-no-repos')).toHaveLength(0)
    expect(p.fieldValue('fleet-environment-form-repo')).toBe('r9')
    p.app.unmount()
  })

  test('AC-5: past the page cap the listing is not reported empty and the next page is one click away', async () => {
    // Every page up to MAX_REPO_PAGES holds an ineligible repository, so the first read stops at the
    // cap with another page still unread. Only the page past the cap carries an eligible one.
    const ineligiblePage = (current: number) => ({
      ...repoPage([repoRow({ id: `i${current}`, owner: 'acme', name: `api-${current}`, githubInstallationId: null })]),
      current,
      hasNext: true,
    })
    const p = mountOperatorPage({
      environments: () => listing([environmentRow()]),
      repos: (_path, query) => {
        const current = Number(query?.current ?? '1')
        if (current <= MAX_REPO_PAGES) return ineligiblePage(current)
        return { ...repoPage([repoRow({ id: 'r21', owner: 'acme', name: 'later' })]), current, hasNext: false }
      },
    })
    await p.settle()
    p.click('fleet-environment-add')
    await p.settle()

    expect(p.repoReads()).toBe(MAX_REPO_PAGES)
    // Unread pages remain, so the form says the listing is unfinished, never that it is empty.
    expect(p.byId('fleet-environment-form-no-repos')).toHaveLength(0)
    expect(p.byId('fleet-environment-form-repos-truncated')).toHaveLength(1)
    expect(p.byId('fleet-environment-form-submit')[0].props.disabled).toBe(true)

    p.click('fleet-environment-form-repos-more')
    await p.settle()

    expect(p.repoReads()).toBe(MAX_REPO_PAGES + 1)
    expect(p.optionLabels('fleet-environment-form-repo')).toEqual(['acme/later'])
    expect(p.optionValues('fleet-environment-form-repo')).toEqual(['r21'])
    expect(p.fieldValue('fleet-environment-form-repo')).toBe('r21')
    expect(p.byId('fleet-environment-form-repos-truncated')).toHaveLength(0)
    expect(p.byId('fleet-environment-form-submit')[0].props.disabled).toBe(false)
    p.app.unmount()
  })

  test('AC-5: a next page that fails says why and leaves the rest of the form usable', async () => {
    const p = mountOperatorPage({
      environments: () => listing([environmentRow()]),
      repos: (_path, query) => {
        const current = Number(query?.current ?? '1')
        if (current > MAX_REPO_PAGES) throw new ApiError(50000, 'The repositories could not be listed')
        return {
          ...repoPage([repoRow({ id: `i${current}`, owner: 'acme', name: `api-${current}`, githubInstallationId: null })]),
          current,
          hasNext: true,
        }
      },
    })
    await p.settle()
    p.click('fleet-environment-add')
    await p.settle()

    p.click('fleet-environment-form-repos-more')
    await p.settle()

    expect(p.repoReads()).toBe(MAX_REPO_PAGES + 1)
    expect(p.app.textOf(p.byId('fleet-environment-form-repos-more-error')[0]))
      .toBe('The repositories could not be listed')
    // The listing that did answer still stands, so the form is not told the repositories are gone.
    expect(p.byId('fleet-environment-form-repos-error')).toHaveLength(0)
    expect(p.byId('fleet-environment-form-repos-truncated')).toHaveLength(1)
    expect(p.byId('fleet-environment-form-submit')).toHaveLength(1)
    p.app.unmount()
  })

  test('AC-6: submitting the form sends repoId, name, url and versionField to POST /fleet/environments', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]), repos: () => REPOS })
    await p.settle()
    p.click('fleet-environment-add')
    await p.settle()
    p.fillForm({
      repoId: 'r4',
      name: '  staging  ',
      url: '  https://staging.example.com/version  ',
      versionField: 'app.version',
    })
    await p.submit()
    await p.settle()

    expect(p.api.post.mock.calls).toEqual([[
      '/fleet/environments',
      { repoId: 'r4', name: 'staging', url: 'https://staging.example.com/version', versionField: 'app.version' },
    ]])
    // The dialog closes and the section reads the rows again.
    expect(p.byId('fleet-environment-form')).toHaveLength(0)
    expect(p.environmentReads()).toBe(2)
    p.app.unmount()
  })

  test('AC-6: a create posts the field default when the person left the version field as it opened', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]), repos: () => REPOS })
    await p.settle()
    p.click('fleet-environment-add')
    await p.settle()

    expect(p.fieldValue('fleet-environment-form-field')).toBe('version')
    expect(p.fieldValue('fleet-environment-form-repo')).toBe('r1')
    p.set('fleet-environment-form-name', 'production')
    p.set('fleet-environment-form-url', 'https://app.example.com/api/health')
    await p.submit()
    await p.settle()

    expect(p.api.post.mock.calls[0][1]).toEqual({
      repoId: 'r1', name: 'production', url: 'https://app.example.com/api/health', versionField: 'version',
    })
    p.app.unmount()
  })

  test('the address hint says the address must hold no secret', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]), repos: () => REPOS })
    await p.settle()
    p.click('fleet-environment-add')
    await p.settle()

    const hint = p.app.textOf(p.byId('fleet-environment-form-url-hint')[0])
    expect(hint).toBe(enI18n().t('fleet.operator.environments.form.addressHint'))
    expect(hint).toContain('secret')
    expect(hint).toContain('WEBHOOK_ALLOWED_HOSTS')
    p.app.unmount()
  })

  test('AC-7: an empty name shows an error and sends nothing', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]), repos: () => REPOS })
    await p.settle()
    p.click('fleet-environment-add')
    await p.settle()
    p.fillForm({ name: '   ' })
    await p.submit()
    await p.settle()

    expect(p.api.post).not.toHaveBeenCalled()
    expect(p.app.textOf(p.byId('fleet-environment-form-name-error')[0])).toBe('Enter a name.')
    p.app.unmount()
  })

  test('AC-7: an empty address shows an error and sends nothing', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]), repos: () => REPOS })
    await p.settle()
    p.click('fleet-environment-add')
    await p.settle()
    p.fillForm({ url: '   ' })
    await p.submit()
    await p.settle()

    expect(p.api.post).not.toHaveBeenCalled()
    expect(p.app.textOf(p.byId('fleet-environment-form-url-error')[0])).toBe('Enter the address.')
    p.app.unmount()
  })

  test('AC-7: an address with a credential or another scheme shows an error and sends nothing', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]), repos: () => REPOS })
    await p.settle()
    p.click('fleet-environment-add')
    await p.settle()
    p.fillForm({ url: 'https://user:secret@app.example.com/version' })
    await p.submit()
    await p.settle()

    expect(p.api.post).not.toHaveBeenCalled()
    expect(p.app.textOf(p.byId('fleet-environment-form-url-error')[0]))
      .toBe('The address must be an http or https URL with no user name and no password.')

    p.fillForm({ url: 'ftp://app.example.com/version' })
    await p.submit()
    await p.settle()
    expect(p.api.post).not.toHaveBeenCalled()
    p.app.unmount()
  })

  test('a version field that is not a field path shows an error and sends nothing', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]), repos: () => REPOS })
    await p.settle()
    p.click('fleet-environment-add')
    await p.settle()
    p.fillForm({ versionField: 'a..b' })
    await p.submit()
    await p.settle()

    expect(p.api.post).not.toHaveBeenCalled()
    expect(p.app.textOf(p.byId('fleet-environment-form-field-error')[0]))
      .toBe('The field must be one to five names of letters, digits, hyphens and underscores with dots between them.')
    p.app.unmount()
  })

  test('AC-8: an edit offers no repository and opens on the stored name, address and field', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]), repos: () => REPOS })
    await p.settle()
    p.clickRow('fleet-environment-edit')
    await p.settle()

    expect(p.byId('fleet-environment-form')).toHaveLength(1)
    expect(p.byId('fleet-environment-form-repo')).toHaveLength(0)
    expect(p.fieldValue('fleet-environment-form-name')).toBe('production')
    expect(p.fieldValue('fleet-environment-form-url')).toBe('https://app.example.com/api/health')
    expect(p.fieldValue('fleet-environment-form-field')).toBe('version')
    // An edit never asks for the repository list at all.
    expect(p.repoReads()).toBe(0)
    p.app.unmount()
  })

  test('AC-8: an edit sends only the changed fields', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]), repos: () => REPOS })
    await p.settle()
    p.clickRow('fleet-environment-edit')
    await p.settle()
    p.set('fleet-environment-form-name', 'prod-eu')
    await p.submit()
    await p.settle()

    expect(p.api.patch.mock.calls).toEqual([['/fleet/environments/e1', { name: 'prod-eu' }]])
    expect(p.byId('fleet-environment-form')).toHaveLength(0)
    expect(p.environmentReads()).toBe(2)
    p.app.unmount()
  })

  test('AC-8: a new address and a new field are both sent, and the name they leave alone is not', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]), repos: () => REPOS })
    await p.settle()
    p.clickRow('fleet-environment-edit')
    await p.settle()
    p.set('fleet-environment-form-url', 'https://app.example.com/status')
    p.set('fleet-environment-form-field', 'build.version')
    await p.submit()
    await p.settle()

    expect(p.api.patch.mock.calls).toEqual([[
      '/fleet/environments/e1',
      { url: 'https://app.example.com/status', versionField: 'build.version' },
    ]])
    p.app.unmount()
  })

  test('AC-8: an edit that changed nothing sends no PATCH and closes', async () => {
    const p = mountOperatorPage({ environments: () => listing([environmentRow()]), repos: () => REPOS })
    await p.settle()
    p.clickRow('fleet-environment-edit')
    await p.settle()
    await p.submit()
    await p.settle()

    expect(p.api.patch).not.toHaveBeenCalled()
    expect(p.byId('fleet-environment-form')).toHaveLength(0)
    expect(p.environmentReads()).toBe(1)
    p.app.unmount()
  })

  test('AC-11: a refusal of the create is shown and keeps what was typed', async () => {
    const p = mountOperatorPage({
      environments: () => listing([environmentRow()]),
      repos: () => REPOS,
      post: () => { throw new ApiError(40900, 'This repository already has an environment with this name') },
    })
    await p.settle()
    p.click('fleet-environment-add')
    await p.settle()
    p.fillForm({ name: 'production', url: 'https://staging.example.com/version', versionField: 'build.version' })
    await p.submit()
    await p.settle()

    expect(p.toasts.errors).toEqual(['This repository already has an environment with this name'])
    expect(p.byId('fleet-environment-form')).toHaveLength(1)
    expect(p.fieldValue('fleet-environment-form-name')).toBe('production')
    expect(p.fieldValue('fleet-environment-form-url')).toBe('https://staging.example.com/version')
    expect(p.fieldValue('fleet-environment-form-field')).toBe('build.version')
    expect(p.fieldValue('fleet-environment-form-repo')).toBe('r1')
    p.app.unmount()
  })

  test('AC-11: a refusal of the edit is shown and keeps what was typed', async () => {
    const p = mountOperatorPage({
      environments: () => listing([environmentRow()]),
      patch: () => { throw new ApiError(40000, 'The address was refused: private address') },
    })
    await p.settle()
    p.clickRow('fleet-environment-edit')
    await p.settle()
    p.set('fleet-environment-form-name', 'prod-eu')
    await p.submit()
    await p.settle()

    expect(p.toasts.errors).toEqual(['The address was refused: private address'])
    expect(p.byId('fleet-environment-form')).toHaveLength(1)
    expect(p.fieldValue('fleet-environment-form-name')).toBe('prod-eu')
    p.app.unmount()
  })

  test('AC-12: a create the approval gate holds toasts its notice and closes the form', async () => {
    const p = mountOperatorPage({
      environments: () => listing([environmentRow()]),
      repos: () => REPOS,
      post: () => pendingSummary('fleet.environment.create'),
    })
    await p.settle()
    p.click('fleet-environment-add')
    await p.settle()
    p.fillForm()
    await p.submit()
    await p.settle()

    expect(p.toastMessages()).toContain(enI18n().t('fleet.operator.environments.pending'))
    expect(p.byId('fleet-environment-form')).toHaveLength(0)
    // A pending request changed nothing, so the rows were not read again.
    expect(p.environmentReads()).toBe(1)
    p.app.unmount()
  })

  test('AC-12: a delete the approval gate holds toasts its notice and reads no rows', async () => {
    const p = mountOperatorPage({
      environments: () => listing([environmentRow()]),
      delete_: () => pendingSummary('fleet.environment.delete'),
    })
    await p.settle()
    p.clickRow('fleet-environment-delete')
    await p.settle()

    expect(p.api.delete.mock.calls).toEqual([['/fleet/environments/e1']])
    expect(p.toastMessages()).toContain(enI18n().t('fleet.operator.environments.pending'))
    expect(p.environmentReads()).toBe(1)
    p.app.unmount()
  })

  test('AC-13: when the repositories cannot be listed the form shows the refusal and cannot be submitted', async () => {
    const p = mountOperatorPage({
      environments: () => listing([environmentRow()]),
      repos: () => { throw new ApiError(50000, 'The repositories could not be listed') },
    })
    await p.settle()
    p.click('fleet-environment-add')
    await p.settle()

    expect(p.app.textOf(p.byId('fleet-environment-form-repos-error')[0]))
      .toBe('The repositories could not be listed')
    expect(p.byId('fleet-environment-form-submit')[0].props.disabled).toBe(true)

    p.fillForm({ name: 'production', url: 'https://app.example.com/api/health' })
    await p.submit()
    await p.settle()
    expect(p.api.post).not.toHaveBeenCalled()
    expect(p.byId('fleet-environment-form')).toHaveLength(1)
    p.app.unmount()
  })

  test('AC-13: with no GitHub repository installation to choose from the form cannot be submitted', async () => {
    const p = mountOperatorPage({
      environments: () => listing([environmentRow()]),
      repos: () => repoPage([repoRow({ id: 'r3', githubInstallationId: null })]),
    })
    await p.settle()
    p.click('fleet-environment-add')
    await p.settle()

    expect(p.byId('fleet-environment-form-no-repos')).toHaveLength(1)
    expect(p.byId('fleet-environment-form-submit')[0].props.disabled).toBe(true)

    p.fillForm({ name: 'production', url: 'https://app.example.com/api/health' })
    await p.submit()
    await p.settle()
    expect(p.api.post).not.toHaveBeenCalled()
    p.app.unmount()
  })

  test('the repository listing is asked for only when a person may add an environment', async () => {
    const p = mountOperatorPage({
      keys: ALL_KEYS.filter((key) => key !== 'fleet.environment.create'),
      environments: () => listing([environmentRow()]),
      repos: () => REPOS,
    })
    await p.settle()

    expect(p.byId('fleet-environment-add')).toHaveLength(0)
    expect(p.repoReads()).toBe(0)
    p.app.unmount()
  })
})
