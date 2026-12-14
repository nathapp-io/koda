import { expect, test, type Page } from '@playwright/test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { loadSfc, webFile } from '../helpers/mount-sfc';
import { enI18n } from '../helpers/fleet-harness';

/**
 * US-006 AC-14: the review's expanded frozen input stays inside 390, 768 and 1440 CSS pixels.
 *
 * This is a measured layout assertion, not a class-name check: the real `ApprovalInputPreview` is
 * rendered (server side, from its own `.vue` file), wrapped in the class lists `ThreadActionCard`
 * renders for its card and for the region the input appears in — read out of the component's template
 * here, so the measured wrapper cannot drift from the component — and the document is laid out by
 * chromium with the app's own built Tailwind CSS. The raw disclosure is opened with a native click on
 * its `<summary>`; the long fenced description is visible in the compare view, and the frozen JSON is
 * the widest content the panel can be handed.
 *
 * Why not the whole thread page: an action card only exists for a pending assistant action, which only
 * a live agent turn can create (the runner reports approvals, the agent opens the action), so a browser
 * journey cannot reach an expanded review without one. The containment that matters is a property of
 * this subtree inside the review's column, and that is what is measured at each width.
 */

const PROJECT_COLUMN = 'mx-auto w-full max-w-3xl p-4';
const REVIEW_WRAPPER = 'p-2 [overflow-wrap:anywhere]';

/** The class list the card renders on the element carrying `testId`, taken from the component itself. */
function cardClassesOf(testId: string): string {
  const file = webFile('components', 'fleet', 'threads', 'ThreadActionCard.vue');
  const tag = new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`, 'i').exec(readFileSync(file, 'utf-8'))?.[0];
  if (tag === undefined) throw new Error(`ThreadActionCard has no element with data-testid="${testId}"`);
  const classes = /class="([^"]*)"/.exec(tag)?.[1];
  if (classes === undefined) throw new Error(`data-testid="${testId}" has no static class list`);
  return classes;
}

/** The app's built stylesheet: what chromium lays the card out with. */
function builtCss(): string | null {
  const dir = join(__dirname, '..', '..', '.output', 'public', '_nuxt');
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  const file = entries.find((name) => name.endsWith('.css'));
  return file === undefined ? null : readFileSync(join(dir, file), 'utf-8');
}

const longToken = 'long-token-'.repeat(40);
const longDescription = ['```ts', `const wrapped = "${longToken}";`, '```', '', `Reconnect ${longToken}`].join('\n');

/** One authorized frozen edit: the comparison and the raw JSON are the widest the card can be given. */
const detail = {
  id: 'preview-action',
  projectId: null,
  actorType: 'USER',
  actorId: 'e2e-admin',
  onBehalfOfType: null,
  onBehalfOfId: null,
  origin: 'assistant',
  redeem: false,
  requiredMode: 'human',
  status: 'pending',
  satisfiedBy: null,
  approverType: null,
  approverId: null,
  permissionKey: 'ticket.update',
  expiresAt: '2099-01-01T00:00:00.000Z',
  decidedAt: null,
  settledAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  input: { projectId: null, threadId: null, jobId: null, args: { ref: 'KOD-42', description: longDescription, priority: 'HIGH' } },
  details: { ticketBefore: { description: 'Reconnect fails', priority: 'MEDIUM' } },
  result: null,
  decisions: [],
};

/** The whole document under measurement: the page column, the review wrapper, the card and the preview. */
function documentFor(css: string, previewHtml: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head>
<body class="bg-background text-foreground"><div class="${PROJECT_COLUMN}">
<section class="min-w-0 rounded-xl border border-border bg-card text-sm"><div class="${REVIEW_WRAPPER}">
<div class="${cardClassesOf('thread-action')}" data-testid="thread-action">
<p class="mt-1 whitespace-pre-wrap break-words" data-testid="thread-action-preview">Update KOD-42</p>
<section class="${cardClassesOf('thread-action-input')}" data-testid="thread-action-input">${previewHtml}</section>
</div></div></section></div></body></html>`;
}

interface Measured {
  viewport: number;
  documentWidth: number;
  regionRight: number;
  regionWidth: number;
  rawRight: number;
  rawFitsInline: boolean;
  rawScrollsDown: boolean;
}

/** The rendered boxes at the current viewport, as the browser laid them out. */
function measure(page: Page): Promise<Measured> {
  return page.evaluate(() => {
    const box = (selector: string): DOMRect | null =>
      document.querySelector(selector)?.getBoundingClientRect() ?? null;
    const region = box('[data-testid="thread-action-input"]');
    const raw = document.querySelector('[data-testid="approval-preview-raw-input"]');
    const rawBox = box('[data-testid="approval-preview-raw-input"]');
    return {
      viewport: window.innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      regionRight: Math.ceil(region?.right ?? Number.POSITIVE_INFINITY),
      regionWidth: Math.ceil(region?.width ?? 0),
      rawRight: Math.ceil(rawBox?.right ?? Number.POSITIVE_INFINITY),
      rawFitsInline: raw === null ? false : raw.scrollWidth <= raw.clientWidth,
      rawScrollsDown: raw === null ? false : raw.scrollHeight > raw.clientHeight,
    };
  });
}

test.describe('US-006 AC-14: containment of the expanded frozen input', () => {
  test('an expanded long description and raw input stay inside 390, 768 and 1440 CSS pixels', async ({ page }) => {
    test.setTimeout(60_000);
    const css = builtCss();
    test.skip(css === null, 'needs the built app css: run the koda-web build before the e2e run');

    const Preview = loadSfc(webFile('components', 'approvals', 'ApprovalInputPreview.vue'), {
      useI18n: () => enI18n(),
    });
    const previewHtml = await renderToString(createSSRApp(Preview as never, { detail } as never));
    const html = documentFor(css ?? '', previewHtml);

    for (const width of [390, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.setContent(html);

      // The content under measurement is really there: both descriptions rendered, the raw JSON opened.
      await expect(page.locator('[data-testid="approval-preview-original-description"]')).toBeVisible();
      await expect(page.locator('[data-testid="approval-preview-proposed-description"]').locator('pre')).toContainText('const wrapped');
      const raw = page.locator('[data-testid="approval-preview-raw-input"]');
      await expect(raw).toBeHidden();
      await page.locator('[data-testid="approval-preview-raw"] summary').click();
      await expect(raw).toBeVisible();
      await expect(raw).toContainText(longToken.slice(0, 80));

      const measured = await measure(page);

      // Nothing sticks out of the document, and the expanded region, its raw block and the card all end
      // inside the viewport at this width.
      expect({ width, documentWidth: measured.documentWidth }).toEqual({ width, documentWidth: measured.viewport });
      expect(measured.viewport).toBe(width);
      expect(measured.regionWidth).toBeGreaterThan(0);
      expect({ width, regionRight: measured.regionRight <= measured.viewport }).toEqual({ width, regionRight: true });
      expect({ width, rawRight: measured.rawRight <= measured.viewport }).toEqual({ width, rawRight: true });
      // The long JSON wraps and scrolls inside its own box rather than widening the card.
      expect({ width, rawFitsInline: measured.rawFitsInline }).toEqual({ width, rawFitsInline: true });
      expect({ width, rawScrollsDown: measured.rawScrollsDown }).toEqual({ width, rawScrollsDown: true });
    }
  });
});
