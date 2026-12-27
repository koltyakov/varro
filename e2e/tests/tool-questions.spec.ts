/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: These E2E checks inspect controlled question state exposed by the harness browser global. */
import { expect, test } from '@playwright/test';
import { getE2EState } from './helpers';

test('renders linked tool questions inline instead of as standalone prompts', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=linked-tool-question');

  await expect(page.getByText('Target environment', { exact: true })).toBeVisible();
  await expect(page.getByText('Which environment should I target?', { exact: true })).toBeVisible();
  await expect(page.locator('.question-prompt-card')).toHaveCount(1);
  await expect(page.locator('.tool-invocation-title')).toHaveCount(0);
});

test('submits answers for linked tool questions', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=linked-tool-question');

  const submitButton = page.getByRole('button', { name: 'Submit' });
  await expect(submitButton).toBeDisabled();

  await page.getByRole('radio', { name: /Staging/ }).click();
  await expect(submitButton).toBeEnabled();
  await submitButton.click();

  const replyRequest = await getE2EState(page, () => {
    const value = (
      window as Window & {
        __varroE2E?: { requests: Array<{ method: string; path: string; body?: unknown }> };
      }
    ).__varroE2E;
    return (
      value?.requests.find(
        (request) => request.path === '/question/linked-tool-question-1/reply'
      ) || null
    );
  });

  expect(replyRequest).toMatchObject({
    method: 'POST',
    body: { answers: [['Staging']] },
  });
});

test('skips linked tool questions inline', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=linked-tool-question');

  await page.getByRole('button', { name: 'Skip' }).click();

  const rejectRequest = await getE2EState(page, () => {
    const value = (
      window as Window & {
        __varroE2E?: { requests: Array<{ method: string; path: string }> };
      }
    ).__varroE2E;
    return (
      value?.requests.find(
        (request) => request.path === '/question/linked-tool-question-1/reject'
      ) || null
    );
  });

  expect(rejectRequest).toMatchObject({ method: 'POST' });
});

test('keeps the question title after submission and moves it below the header when space runs out', async ({
  page,
}) => {
  const title = 'Session scope for the weekly activity report';
  await page.goto(
    `/e2e/harness/index.html?scenario=completed-tool-question&questionTitle=${encodeURIComponent(title)}`
  );
  const summary = page.locator('.question-summary-card');
  const header = summary.locator('.question-summary-title');
  const label = summary.locator('.question-summary-label');
  await expect(header).toHaveText(title);
  await expect(label).toHaveCount(0);
  await summary.evaluate((el) => {
    el.style.width = '200px';
  });
  await expect(header).toHaveText('Question');
  await expect(label).toHaveText(title);
  await expect(summary.locator('.question-summary-question')).toHaveText(
    'Which sessions should the report include?'
  );
  await expect(summary.locator('.question-summary-answer')).toHaveText('All OpenCode projects');
  await summary.evaluate((el) => {
    el.style.removeProperty('width');
  });
  await expect(header).toHaveText(title);
  await expect(label).toHaveCount(0);
});

for (const fontFamily of ['system-ui', 'Arial, sans-serif']) {
  test(`keeps completed question answers stacked and clamped to three lines at wide and narrow widths with ${fontFamily}`, async ({
    page,
  }) => {
    for (const viewport of [
      { width: 1000, height: 720 },
      { width: 480, height: 720 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto('/e2e/harness/index.html?scenario=completed-tool-question');
      await page.addStyleTag({
        content: `.question-summary-card { font-family: ${fontFamily}; }`,
      });

      const summary = page.locator('.question-summary-card');
      await expect(summary).toBeVisible();
      await expect(summary.locator('.question-summary-title')).toHaveText('Questions');
      await expect(summary.locator('.question-summary-label')).toHaveText([
        'Scope',
        'Periods',
        'Costs',
        'Output',
      ]);
      await expect(summary.locator('.question-summary-item')).toHaveCount(4);

      const layout = await summary.evaluate((element) => {
        const rows = [...element.querySelectorAll<HTMLElement>('.question-summary-item')];
        return {
          hasOverflow: element.scrollWidth > element.clientWidth,
          rows: rows.map((row) => {
            const question = row.querySelector<HTMLElement>('.question-summary-question');
            const answer = row.querySelector<HTMLElement>('.question-summary-answer');
            if (!question || !answer) throw new Error('Question summary row is incomplete');

            const questionRect = question.getBoundingClientRect();
            const answerRect = answer.getBoundingClientRect();
            const answerStyle = getComputedStyle(answer);
            return {
              answerWidth: answerRect.width,
              answerHeight: answerRect.height,
              lineHeight: Number.parseFloat(answerStyle.lineHeight),
              lineClamp: answerStyle.webkitLineClamp,
              overflow: answerStyle.overflow,
              clipped: answer.scrollHeight > answer.clientHeight,
              leftDifference: Math.abs(questionRect.left - answerRect.left),
              textAlign: answerStyle.textAlign,
            };
          }),
        };
      });

      expect(layout.hasOverflow).toBe(false);
      expect(layout.rows.every((row) => row.leftDifference < 1)).toBe(true);
      expect(layout.rows.every((row) => row.textAlign === 'left')).toBe(true);
      expect(layout.rows.every((row) => row.lineClamp === '3' && row.overflow === 'hidden')).toBe(
        true
      );
      expect(layout.rows.every((row) => row.answerHeight <= row.lineHeight * 3 + 1)).toBe(true);
      expect(layout.rows[0]?.clipped).toBe(false);
      expect(layout.rows[2]?.clipped).toBe(true);
      if (viewport.width === 1000) {
        expect(layout.rows.every((row) => row.answerWidth > 260)).toBe(true);
      }
    }
  });
}
