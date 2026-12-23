import { test, expect } from '@playwright/test';
import { waitForHydration, webLogin } from './fixtures/page-helpers';

test('security and project settings tabs fit a phone and open the selected controls', async ({ page }) => {
  await webLogin(page);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/admin/security');
  await waitForHydration(page);
  await expect(page.getByTestId('security-require-two-factor')).toBeVisible();
  await expect(page.getByTestId('security-passkey-pin')).toBeChecked();
  await expect(page.getByTestId('mcp-private-hosts')).toBeHidden();
  await page.getByRole('tab', { name: 'MCP hosts' }).click();
  await expect(page.getByTestId('security-require-two-factor')).toBeHidden();
  await expect(page.getByTestId('security-passkey-pin')).toBeHidden();
  await expect(page.getByTestId('mcp-private-hosts')).toBeVisible();

  await page.goto('/fleet-e2e/settings');
  await waitForHydration(page);
  const tabs = page.getByRole('tablist').filter({ hasText: 'Automation' });
  await expect(tabs).toBeVisible();
  expect(await tabs.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
  await expect(page.getByTestId('settings-web-card')).toBeHidden();
  await tabs.getByRole('tab', { name: 'Tools', exact: true }).click();
  await expect(page).toHaveURL(/tab=tools/);
  await expect(page.getByTestId('settings-web-card')).toBeVisible();
  await expect(page.getByTestId('settings-mcp-card')).toBeVisible();
  await tabs.getByRole('tab', { name: 'Automation' }).click();
  await expect(page).toHaveURL(/tab=automation/);
  await page.reload();
  await waitForHydration(page);
  await expect(page.getByTestId('settings-dispatch-card')).toBeVisible();
  await expect(page.getByTestId('project-thread-pr-koda-link')).toBeVisible();
  await expect(page.getByTestId('settings-mcp-card')).toBeHidden();
});
