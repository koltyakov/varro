/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: These E2E checks inspect controlled archive requests exposed by the harness browser global. */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { getE2EState } from './helpers';

async function moveToRecycleBin(page: Page, row: Locator) {
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to Recycle Bin' }).click();
}

async function openPaginatedHistory(page: Page, deepArchive: boolean) {
  await page.setViewportSize({ width: 459, height: 680 });
  await page.goto(
    `/e2e/harness/index.html?scenario=session-list-load&olderSessions=1${deepArchive ? '&deepArchive=1' : ''}`
  );
  const older = page.locator('.session-list-section-toggle').filter({ hasText: 'Older' });
  await expect(older).toContainText('75+');
  await expect
    .poll(() => sessionListRequests(page))
    .toEqual(['/session?limit=100', '/session?limit=1&roots=true&archivedOnly=true']);
  await expect(older).toContainText('75+');
  return older;
}

function sessionListRequests(page: Page) {
  return getE2EState(page, () =>
    (window as typeof window & { __varroE2E: { requests: { path: string }[] } }).__varroE2E.requests
      .map(({ path }) => path)
      .filter((path) => path === '/session' || path.startsWith('/session?'))
  );
}

test('hides an empty Archive without paginating Older', async ({ page }) => {
  await openPaginatedHistory(page, false);
  await expect(page.locator('.session-list-section-title')).toHaveText(['Recent', 'Older']);
  await expect(page.locator('.session-list-continuation')).toHaveCount(0);
});

test('opens a deep archive without paginating Older and can unarchive its result', async ({
  page,
}) => {
  const older = await openPaginatedHistory(page, true);
  const archive = page.locator('.session-list-section-toggle').filter({ hasText: 'Archive' });
  await expect(archive).toHaveText('Archive1');
  await archive.click();
  const recent = page.locator('.session-list-section-toggle').filter({ hasText: 'Recent' });
  const archived = page.locator('[data-session-id="load-2499"]');
  await expect(archived).toBeVisible();
  expect(await sessionListRequests(page)).toHaveLength(2);
  await archived.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Unarchive' }).click();
  await expect(archive).toHaveCount(0);
  await expect(recent).toHaveAttribute('aria-expanded', 'true');
  await expect(recent).toContainText('26');
  await expect(older).toContainText('75+');
  await page.locator('.session-selection-notice').getByRole('button', { name: 'Undo' }).click();
  await expect(archive).toHaveText('Archive1');
  await expect(archived).toBeVisible();
  await expect(recent).toContainText('25');
  await expect(older).toContainText('75+');
  await archived.click();
  await expect(page.getByText('Response 2499', { exact: true })).toBeVisible();
});

test('moves a completed session to the Recycle Bin from the row menu', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=archive-overflow');

  const firstRow = page.locator('.session-item').filter({ hasText: 'Archive candidate 1' });
  await moveToRecycleBin(page, firstRow);

  const deleteCount = await getE2EState(page, () => {
    const value = (
      window as Window & {
        __varroE2E?: { requests: Array<{ method: string; path: string }> };
      }
    ).__varroE2E;
    return (
      value?.requests.filter(
        (request) => request.method === 'DELETE' && request.path.startsWith('/session/')
      ).length || 0
    );
  });

  expect(deleteCount).toBeGreaterThan(0);
  await expect(page.locator('.session-item-title')).not.toContainText(['Archive candidate 1']);
  await expect.poll(() => page.locator('.session-item').count()).toBeLessThan(6);
});

async function enterSelection(page: Page) {
  await page.locator('.session-list-view').press('ControlOrMeta+a');
  const toolbar = page.getByRole('group', { name: 'Session selection' });
  await expect(toolbar).toContainText('0 selected');
  return toolbar;
}

test('archives selected sessions, unarchives from the row menu and undoes the change', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=archive-overflow');
  const toolbar = await enterSelection(page);
  const first = page.locator('.session-item').filter({ hasText: 'Archive candidate 1' });
  const second = page.locator('.session-item').filter({ hasText: 'Archive candidate 2' });
  await first.click();
  await second.click();
  await toolbar.getByRole('button', { name: 'Archive' }).click();
  await expect(page.locator('.session-selection-notice')).toContainText('2 sessions archived');
  await expect(first).toHaveCount(0);
  await expect(second).toHaveCount(0);
  await expect(page.getByLabel('Expand Recycle Bin')).toHaveCount(0);
  await moveToRecycleBin(
    page,
    page.locator('.session-item').filter({ hasText: 'Archive candidate 3' })
  );
  await expect(page.getByLabel('Expand Recycle Bin')).toBeVisible();
  await page.getByLabel('Expand Archive').click();
  await expect(page.locator('.session-item')).toHaveCount(2);
  await first.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Unarchive' }).click();
  await expect(first).toHaveCount(0);
  await page.locator('.session-selection-notice').getByRole('button', { name: 'Undo' }).click();
  await expect(first).toBeVisible();
  await enterSelection(page);
  await page.keyboard.press('ControlOrMeta+a');
  await expect(toolbar).toContainText('2 selected');
  await toolbar.getByRole('button', { name: 'Unarchive' }).click();
  await expect(page.getByLabel('Expand Archive')).toHaveCount(0);
  await expect(first).toBeVisible();
  await expect(second).toBeVisible();
  await expect(page.locator('.session-selection-notice')).toContainText('2 sessions unarchived');
});

test('deletes selected sessions, restores one and confirms permanent deletion of the other', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=row-archive');
  const toolbar = await enterSelection(page);
  await page.keyboard.press('ControlOrMeta+a');
  await expect(toolbar).toContainText('2 selected');
  await toolbar.getByRole('button', { name: 'Delete' }).click();
  await expect(page.locator('.recycle-bin-item')).toHaveCount(2);
  await enterSelection(page);
  await page.locator('.recycle-bin-item').filter({ hasText: 'Keep me' }).click();
  await toolbar.getByRole('button', { name: 'Restore' }).click();
  await expect(page.locator('.session-selection-notice')).toContainText('1 session restored');
  const expand = page.getByLabel('Expand Recycle Bin');
  if (await expand.isVisible()) await expand.click();
  await expect(page.locator('.recycle-bin-item')).toHaveCount(1);
  await enterSelection(page);
  await page.keyboard.press('ControlOrMeta+a');
  await toolbar.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(page.locator('.recycle-bin-item')).toHaveCount(1);
  await toolbar.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.locator('.session-selection-notice')).toContainText(
    '1 session permanently deleted'
  );
  await expect(page.locator('.recycle-bin-item')).toHaveCount(0);
  await expect(page.locator('.session-item-title')).toHaveText(['Keep me']);
});

test('restores a recycle-bin session back into the list', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-12T12:00:00Z'));
  await page.goto('/e2e/harness/index.html?scenario=row-archive');

  const row = page.locator('.session-item').filter({ hasText: 'Archive row target' });
  await moveToRecycleBin(page, row);

  await expect(page.locator('.session-item-title')).not.toContainText(['Archive row target']);

  await page.getByLabel('Expand Recycle Bin').click();
  const recycleRow = page.locator('.recycle-bin-item').filter({ hasText: 'Archive row target' });
  await expect(recycleRow).toBeVisible();
  await expect(recycleRow).toContainText('Deleted just now · expires in 1d');
  await recycleRow.getByRole('button', { name: 'Restore' }).click();

  await expect(
    page.locator('.recycle-bin-item').filter({ hasText: 'Archive row target' })
  ).toHaveCount(0);

  const restoreRequest = await getE2EState(page, () => {
    const value = (
      window as Window & {
        __varroE2E?: { requests: Array<{ method: string; path: string }> };
      }
    ).__varroE2E;
    return (
      value?.requests.find(
        (request) =>
          request.method === 'POST' &&
          request.path === '/varro/session-trash/session-row-archive-a/restore'
      ) || null
    );
  });

  expect(restoreRequest).toMatchObject({
    method: 'POST',
    path: '/varro/session-trash/session-row-archive-a/restore',
  });
});

test('permanently deletes a recycle-bin session', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=row-archive');

  const row = page.locator('.session-item').filter({ hasText: 'Archive row target' });
  await moveToRecycleBin(page, row);

  await page.getByLabel('Expand Recycle Bin').click();
  const recycleRow = page.locator('.recycle-bin-item').filter({ hasText: 'Archive row target' });
  await expect(recycleRow).toBeVisible();
  await recycleRow.getByRole('button', { name: 'Delete permanently' }).click();
  await recycleRow.getByRole('button', { name: 'Confirm permanent delete' }).click();

  await expect(
    page.locator('.recycle-bin-item').filter({ hasText: 'Archive row target' })
  ).toHaveCount(0);
  await expect(page.locator('.session-item-title')).not.toContainText(['Archive row target']);

  const deleteRequest = await getE2EState(page, () => {
    const value = (
      window as Window & {
        __varroE2E?: { requests: Array<{ method: string; path: string }> };
      }
    ).__varroE2E;
    return (
      value?.requests.find(
        (request) =>
          request.method === 'DELETE' &&
          request.path === '/varro/session-trash/session-row-archive-a/delete'
      ) || null
    );
  });

  expect(deleteRequest).toMatchObject({
    method: 'DELETE',
    path: '/varro/session-trash/session-row-archive-a/delete',
  });
});

test('empties the recycle bin from the grouped sessions view', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=row-archive');

  const row = page.locator('.session-item').filter({ hasText: 'Archive row target' });
  await moveToRecycleBin(page, row);

  await page.getByLabel('Expand Recycle Bin').click();
  await expect(page.locator('.recycle-bin-item')).toHaveCount(1);
  await page.getByLabel('Empty Recycle Bin').click();
  await page.getByRole('button', { name: 'Confirm empty Recycle Bin' }).click();
  await expect(page.locator('.recycle-bin-item')).toHaveCount(0);

  const emptyRequest = await getE2EState(page, () => {
    const value = (
      window as Window & {
        __varroE2E?: { requests: Array<{ method: string; path: string }> };
      }
    ).__varroE2E;
    return (
      value?.requests.find(
        (request) => request.method === 'DELETE' && request.path === '/varro/session-trash'
      ) || null
    );
  });

  expect(emptyRequest).toMatchObject({
    method: 'DELETE',
    path: '/varro/session-trash',
  });
});
