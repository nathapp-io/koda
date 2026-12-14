import { expect, test } from '@playwright/test'
import { addProjectMember, createProject, createUser, deleteProject, E2E_ADMIN, login } from './fixtures/api-client'
import { generateUniqueProjectKey, waitForHydration, webLogin } from './fixtures/page-helpers'

test('project work stays visible while secondary tools follow deep links', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await webLogin(page)
  await page.goto('/fleet-e2e/search')
  await waitForHydration(page)
  const nav = page.locator('#primary-nav')
  for (const name of ['Inbox', 'Board', 'Threads', 'Project search', 'Dispatch', 'Run history', 'Repositories', 'Settings']) {
    await expect(nav.getByRole('link', { name, exact: true })).toBeInViewport()
  }
  for (const group of ['tools', 'knowledge', 'fleet', 'workspace', 'admin']) {
    await expect(page.getByTestId('nav-group-' + group)).toHaveJSProperty('open', false)
  }
  await page.keyboard.press('Control+k')
  await page.getByRole('combobox').fill('Dispatch')
  await page.locator('#palette-dispatch').click()
  await expect(page).toHaveURL(/\/fleet-e2e\/fleet\/dispatch$/)
  await page.goto('/fleet-e2e/fleet/schedules')
  await waitForHydration(page)
  await expect(page.getByTestId('nav-group-fleet')).toHaveJSProperty('open', true)
  await expect(nav.getByRole('link', { name: 'Schedules' })).toHaveAttribute('aria-current', 'page')
  await page.goto('/fleet-e2e/kb')
  await waitForHydration(page)
  await expect(page.getByTestId('nav-group-knowledge')).toHaveJSProperty('open', true)
  await expect(page.getByTestId('nav-group-fleet')).toHaveJSProperty('open', false)
})

test('a viewer has Inbox and no Dispatch shortcut in either surface', async ({ page }) => {
  const { token } = await login(E2E_ADMIN.email, E2E_ADMIN.password)
  const viewer = { email: `nav-viewer-${Date.now()}@koda-e2e.test`, name: 'Nav Viewer', password: 'Passw0rd!e2e' }
  await createUser(token, viewer)
  await addProjectMember(token, 'fleet-e2e', viewer.email, 'viewer')
  await webLogin(page, viewer.email, viewer.password)
  await page.goto('/fleet-e2e/search')
  await waitForHydration(page)
  await expect(page.getByTestId('nav-inbox').getByRole('link')).toHaveAttribute('href', '/notifications')
  await expect(page.locator('#primary-nav a[href="/fleet-e2e/fleet/dispatch"]')).toHaveCount(0)
  await page.keyboard.press('Control+k')
  await expect(page.locator('#palette-inbox')).toBeVisible()
  await expect(page.locator('#palette-dispatch')).toHaveCount(0)
})

test('switching projects resets disclosures and rechecks dispatch permission', async ({ page }) => {
  const { token } = await login(E2E_ADMIN.email, E2E_ADMIN.password)
  const id = Date.now()
  const project = await createProject(token, { name: 'Nav control', slug: `nav-control-${id}`, key: generateUniqueProjectKey('NC') })
  try {
    const user = { email: `nav-switch-${id}@koda-e2e.test`, name: 'Nav Switch', password: 'Passw0rd!e2e' }
    await createUser(token, user)
    await addProjectMember(token, project.slug, user.email, 'project-admin')
    await addProjectMember(token, 'fleet-e2e', user.email, 'viewer')
    await webLogin(page, user.email, user.password)
    await page.goto(`/${project.slug}/kb`)
    await waitForHydration(page)
    const nav = page.locator('#primary-nav')
    await expect(nav.getByRole('link', { name: 'Dispatch', exact: true })).toBeVisible()
    await page.getByTestId('project-switcher-toggle').click()
    await page.getByTestId('project-switcher-panel').locator('a[href="/fleet-e2e"]').click()
    await expect(page).toHaveURL(/\/fleet-e2e$/)
    await expect(nav.locator('a[href="/fleet-e2e/search"]')).toBeVisible()
    await expect(page.getByTestId('nav-group-knowledge')).toHaveJSProperty('open', false)
    await expect(nav.getByRole('link', { name: 'Dispatch', exact: true })).toHaveCount(0)
    await page.keyboard.press('Control+k')
    await expect(page.locator('#palette-project-search')).toBeVisible()
    await expect(page.locator('#palette-dispatch')).toHaveCount(0)
  } finally {
    await deleteProject(token, project.slug)
  }
})

test('mobile drawer supports keyboard disclosure, close control and navigation', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await webLogin(page)
  await page.goto('/fleet-e2e/search')
  await waitForHydration(page)
  const toggle = page.locator('#sidebar-toggle')
  await toggle.click()
  await expect(page.getByTestId('project-switcher-toggle')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('nav-inbox').getByRole('link')).toBeFocused()
  await page.getByRole('button', { name: 'Close sidebar' }).click()
  await expect(toggle).toBeFocused()
  await toggle.click()
  const knowledge = page.getByTestId('nav-group-knowledge')
  await knowledge.locator('summary').press('Enter')
  await knowledge.getByRole('link', { name: 'Knowledge Base' }).click()
  await expect(page).toHaveURL(/\/fleet-e2e\/kb$/)
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await toggle.click()
  await knowledge.getByRole('link', { name: 'Knowledge Base' }).click()
  await expect(toggle).toBeFocused()
})
