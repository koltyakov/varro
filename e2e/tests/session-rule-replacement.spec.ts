import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { PermissionRule } from '../../src/shared/opencode-types';
import { test } from '../host/fixture';
import type { V1Server } from '../host/v1-server';

const denial: PermissionRule = { permission: 'bash', pattern: 'npm run db *', action: 'deny' };
const removed: PermissionRule = { permission: 'bash', pattern: 'git push *', action: 'deny' };
const MESSAGE = 'Continue the release';
const OTHER_CLIENT = 'Deploy from the terminal';

// The send animation shows a copy of the composer that has the same label, but no role.
const composer = (page: Page) =>
  page.getByRole('textbox', { name: 'Message composer', exact: true });
const transcript = (page: Page) => page.getByRole('log', { name: 'Chat messages' });
const replyTo = (page: Page, text: string) =>
  transcript(page).getByText(`Reply to: ${text}`, { exact: true });
const unconfirmed = (page: Page) => page.getByText('OpenCode did not confirm the rules');
const stopButton = (page: Page) => page.getByRole('button', { name: /^Stop/ });
const denials = (rules: PermissionRule[] = []) => rules.filter(({ action }) => action === 'deny');
const startedTurns = (v1: V1Server) => v1.turns.map(({ text }) => text);

async function send(page: Page, text = MESSAGE) {
  await composer(page).fill(text);
  await composer(page).press('Enter');
}

/** Removing a denial makes Varro replace the whole list, because V1 can only append to it. */
async function removeRule(page: Page) {
  await page.getByRole('button', { name: 'Configure permissions' }).click();
  await expect(page.getByLabel('Pattern', { exact: true })).toHaveCount(2);
  await page.getByLabel('Remove rule').last().click();
  await page.getByRole('button', { name: 'Save changes' }).click();
}

async function expectListedRule(page: Page) {
  await page.getByRole('button', { name: 'Configure permissions' }).click();
  await expect(page.getByLabel('Pattern', { exact: true })).toHaveValue(denial.pattern);
}

/** Leaves a removal that waits for a running turn, so that the next message replaces the list. */
async function deferRemoval(page: Page, v1: V1Server) {
  v1.startTurn('Check the build');
  await expect(replyTo(page, 'Check the build')).toBeVisible();
  await removeRule(page);
  await expect(page.getByRole('button', { name: 'Save changes' })).toBeHidden();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(stopButton(page)).toBeVisible();
  expect(v1.steps).not.toContain('clear');
  v1.finishTurn();
  await expect(stopButton(page)).toBeHidden();
  v1.turns.length = 0;
}

const prompts = [
  { kind: 'message', text: MESSAGE },
  { kind: 'slash command', text: '/changelog' },
];

for (const { kind, text } of prompts) {
  test(`holds a ${kind} until deny rules that could not be restored are back`, async ({
    page,
    openSession,
  }) => {
    const { v1 } = await openSession([denial, removed]);
    v1.fail('rules');
    await removeRule(page);
    await expect(unconfirmed(page)).toBeVisible();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Discard' }).click();
    await expect(unconfirmed(page)).toBeHidden();
    await send(page, text);
    await expect(unconfirmed(page)).toBeVisible();
    await expect(composer(page)).toHaveText(text);
    expect(v1.turns).toEqual([]);

    const restore = v1.hold('rules');
    await composer(page).press('Enter');
    await expect.poll(restore.arrived).toBe(true);
    await expect(stopButton(page)).toBeVisible();
    expect(v1.turns).toEqual([]);

    restore.release();
    await expect(replyTo(page, text)).toBeVisible();
    expect(startedTurns(v1)).toEqual([text]);
    expect(denials(v1.turns[0]?.rules)).toEqual([denial]);
    await expectListedRule(page);
  });
}

for (const { lost, unconfirmedUntil } of [
  { lost: 'clear', unconfirmedUntil: 'rules' },
  { lost: 'rules', unconfirmedUntil: 'delete' },
] as const) {
  test(`keeps deny rules and holds the message when the reply to "${lost}" is lost`, async ({
    page,
    openSession,
  }) => {
    const { v1 } = await openSession([denial, removed]);
    await deferRemoval(page, v1);

    v1.loseReply(lost);
    const next = v1.hold(unconfirmedUntil);
    await send(page);
    await expect.poll(next.arrived).toBe(true);
    await expect(transcript(page).getByText(MESSAGE, { exact: true })).toBeVisible();
    expect(v1.turns).toEqual([]);

    next.release();
    await expect(replyTo(page, MESSAGE)).toBeVisible();
    expect(startedTurns(v1)).toEqual([MESSAGE]);
    expect(denials(v1.turns[0]?.rules)).toEqual([denial]);
    await expectListedRule(page);
  });
}

test('stops a turn that starts mid-replacement before it sends the message', async ({
  page,
  openSession,
}) => {
  const { v1, warnings } = await openSession([denial, removed]);
  await deferRemoval(page, v1);

  v1.after('clear', () => v1.startTurn(OTHER_CLIENT));
  const abort = v1.hold('abort');
  await send(page);
  await expect.poll(abort.arrived).toBe(true);
  await expect(replyTo(page, OTHER_CLIENT)).toBeVisible();
  expect(startedTurns(v1)).toEqual([OTHER_CLIENT]);
  expect(denials(v1.turns[0]?.rules)).toEqual([]);

  abort.release();
  await expect(replyTo(page, MESSAGE)).toBeVisible();
  await expect(transcript(page).getByText('Interrupted')).toBeVisible();
  expect(warnings).toEqual([expect.stringContaining('Varro stopped a turn')]);
  expect(startedTurns(v1)).toEqual([OTHER_CLIENT, MESSAGE]);
  expect(denials(v1.turns[1]?.rules)).toEqual([denial]);
});

for (const { kind, text } of prompts) {
  test(`holds a ${kind} while a turn without the deny rules cannot be stopped`, async ({
    page,
    openSession,
  }) => {
    const { v1, warnings } = await openSession([denial, removed]);
    await deferRemoval(page, v1);

    v1.after('clear', () => v1.startTurn(OTHER_CLIENT));
    v1.fail('abort');
    await send(page, text);
    await expect(unconfirmed(page)).toBeVisible();
    await expect(composer(page)).toHaveText(text);
    await expect(stopButton(page)).toBeVisible();
    expect(startedTurns(v1)).toEqual([OTHER_CLIENT]);
    expect(warnings).toEqual([]);

    await stopButton(page).click();
    await expect(page.getByText('Failed to stop the run')).toBeVisible();
    await expect(stopButton(page)).toBeEnabled();
    v1.recover('abort');
    await stopButton(page).click();
    await expect(transcript(page).getByText('Interrupted')).toBeVisible();
    await expect(stopButton(page)).toBeHidden();

    await expect(composer(page)).toHaveText(text);
    await composer(page).press('Enter');
    await expect(replyTo(page, text)).toBeVisible();
    expect(startedTurns(v1)).toEqual([OTHER_CLIENT, text]);
    expect(denials(v1.turns[1]?.rules)).toEqual([denial]);
  });
}

test('queues a failed message behind the turn of another client', async ({ page, openSession }) => {
  const { v1 } = await openSession([denial, removed]);
  await deferRemoval(page, v1);

  v1.after('clear', () => v1.startTurn(OTHER_CLIENT));
  v1.fail('abort');
  await send(page);
  await expect(composer(page)).toHaveText(MESSAGE);
  await expect(stopButton(page)).toBeVisible();
  await composer(page).press('Enter');
  await expect(composer(page)).toHaveText('');
  await expect(page.getByRole('list', { name: 'Queued messages' })).toContainText(MESSAGE);
  expect(startedTurns(v1)).toEqual([OTHER_CLIENT]);

  v1.finishTurn();
  await expect(replyTo(page, MESSAGE)).toBeVisible();
  expect(startedTurns(v1)).toEqual([OTHER_CLIENT, MESSAGE]);
  expect(denials(v1.turns[1]?.rules)).toEqual([denial]);
});
