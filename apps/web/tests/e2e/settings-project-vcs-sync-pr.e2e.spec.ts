import { test, expect } from '@playwright/test';
import { login, createProject, deleteProject, E2E_ADMIN } from './fixtures/api-client';
import { webLogin, generateUniqueProjectKey, waitForHydration } from './fixtures/page-helpers';

const PROJECT_SAVE_REGEX = /Save Project|保存项目/i;
const VCS_TAB_REGEX = /VCS|集成/i;
const VCS_SYNC_PR_REGEX = /Sync PR Status|同步 PR 状态/i;

test.describe('Settings Project + VCS Sync PR', () => {
  let token: string;
  let projectSlug: string;

  test.beforeAll(async () => {
    ({ token } = await login(E2E_ADMIN.email, E2E_ADMIN.password));
    const proj = await createProject(token, {
      name: 'E2E Settings Project VCS Sync PR',
      slug: `e2e-settings-${Date.now()}`,
      key: generateUniqueProjectKey('SP'),
      description: 'E2E settings coverage',
    });
    projectSlug = proj.slug;
    // R3-48: Sync PR Status stays disabled until the project has a VCS connection, so the
    // journey needs a real connection (the settings page reads it during SSR, where a
    // browser route mock cannot reach).
    const apiUrl = process.env['E2E_API_URL'] ?? 'http://localhost:3102';
    const res = await fetch(`${apiUrl}/api/projects/${projectSlug}/vcs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        provider: 'github', repoOwner: 'e2e-owner', repoName: 'e2e-repo', token: 'test-token',
        syncMode: 'off', pollingIntervalMs: 600000, allowedAuthors: [],
      }),
    });
    if (!res.ok) throw new Error(`Failed to create VCS connection: ${res.status} ${await res.text()}`);
  });

  test.afterAll(async () => {
    if (projectSlug) await deleteProject(token, projectSlug);
  });

  test.beforeEach(async ({ page }) => {
    await webLogin(page);
  });

  test('settings save sends PATCH /projects/:slug', async ({ page }) => {
    await page.goto(`/${projectSlug}/settings`);
    // The save payload is a diff against server state; filling before hydration
    // gets wiped when Vue re-renders, so wait for hydration first (same as the
    // VCS test below).
    await waitForHydration(page);
    const projectForm = page.locator('form').first();
    const nameInput = projectForm.locator('input').first();
    await expect(nameInput).toBeVisible();
    await expect(nameInput).toHaveValue('E2E Settings Project VCS Sync PR');
    await nameInput.fill(`E2E Updated ${Date.now()}`);

    const patchRequest = page.waitForRequest(request =>
      request.method() === 'PATCH' && request.url().includes(`/api/projects/${projectSlug}`)
    );

    await page.getByRole('button', { name: PROJECT_SAVE_REGEX }).click();
    await expect(patchRequest).resolves.toBeTruthy();
  });

  test('settings VCS Sync PR sends POST /projects/:slug/vcs/sync-pr', async ({ page }) => {
    await page.route('**/api/projects/*/vcs/sync-pr', route =>
      route.fulfill({ status: 200, body: JSON.stringify({ ret: 0, data: { updated: 1 } }) })
    );

    await page.goto(`/${projectSlug}/settings`);
    // The header badge holds a live EventSource open, so 'networkidle' never settles.
    await waitForHydration(page);
    await page.getByRole('tab', { name: VCS_TAB_REGEX }).click();

    // Wait for VCS tab content to render
    const vcsTabContent = page.locator('div[role="tabpanel"]', { hasText: /Sync PR Status|同步 PR 状态/i });
    await expect(vcsTabContent).toBeVisible({ timeout: 10000 });

    const syncPrRequest = page.waitForRequest(request =>
      request.method() === 'POST' && request.url().includes(`/api/projects/${projectSlug}/vcs/sync-pr`)
    );

    await page.getByRole('button', { name: VCS_SYNC_PR_REGEX }).click();
    await expect(syncPrRequest).resolves.toBeTruthy();
  });
});
