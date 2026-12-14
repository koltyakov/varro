import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runCapture } from './ai-streaming.mjs';

// AI-05: the newest 200 messages collapse to three short paragraphs and read summaries.
// Older history has to fill the viewport, then find the prompt on a separate page.
const sessionID = 'ses_coldactive';
const created = 1_797_209_216_680;
const model = { providerID: 'fixture', modelID: 'fixture' };
const messages = Array.from({ length: 502 }, (_, i) => {
  const start = created + i * 1000;
  const messageID = `msg_${String(i).padStart(6, '0')}`;
  const part = { id: `prt_${i}`, messageID, sessionID };
  const info = { sessionID, id: messageID, agent: 'build', time: { created: start } };
  if (!i) {
    return {
      info: { ...info, role: 'user', model },
      parts: [
        {
          ...part,
          type: 'text',
          text: 'Review the results on all three machines and fix the release issues.',
        },
      ],
    };
  }
  const isText = (i % 15 === 0 && i <= 300) || [338, 423, 501].includes(i);
  return {
    info: {
      ...info,
      role: 'assistant',
      mode: 'build',
      parentID: 'msg_000000',
      path: { cwd: '/workspace', root: '/workspace' },
      cost: 0,
      ...model,
      finish: 'tool-calls',
      tokens: { input: 2, output: 4, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: start, completed: start + 333 },
    },
    parts: [
      isText
        ? {
            ...part,
            type: 'text',
            text: `Checkpoint ${i}. The saved conversation reproduced the issue on both Windows and Ubuntu. I checked the measurements again.`,
          }
        : {
            ...part,
            type: 'tool',
            tool: 'read',
            callID: `read-${i}`,
            state: {
              status: 'completed',
              input: { filePath: `/workspace/read-${i}.txt` },
              output: 'OK',
              title: `File ${i}`,
              metadata: {},
              time: { start, end: start + 200 },
            },
          },
    ],
  };
});
const capture = {
  session: {
    id: sessionID,
    directory: '/workspace',
    projectID: 'fixture',
    title: 'Compact active turn',
    version: '1',
    time: { created, updated: created + 502_000 },
  },
  initialStatus: { type: 'busy' },
  initialMessages: messages,
  finalMessages: messages,
  events: [
    {
      offsetMs: 0,
      event: { type: 'session.status', properties: { sessionID, status: { type: 'idle' } } },
    },
  ],
};

// Sample after the frame's layout callbacks. Never change scrollTop or the transcript DOM.
function observeReveal() {
  const channel = new MessageChannel();
  const samples = [];
  let frame;
  channel.port1.addEventListener('message', () => {
    const list = document.querySelector('.interactive-list');
    if (!list || (!samples.length && !list.querySelector('[data-msg-id]'))) return;
    const reply = list.querySelector('[data-msg-id="msg_000501"]');
    const box = list.getBoundingClientRect();
    const range = list.scrollHeight - list.clientHeight;
    samples.push({
      at: performance.now(),
      width: box.width,
      height: box.height,
      hidden: list.classList.contains('is-session-hydrating'),
      range,
      gap: range - list.scrollTop,
      tail: reply ? reply.getBoundingClientRect().bottom - box.bottom : null,
      sticky: !!list.querySelector('[data-sticky-msg-id="msg_000000"]'),
    });
  });
  channel.port1.start();
  frame = requestAnimationFrame(function tick() {
    channel.port2.postMessage(1);
    frame = requestAnimationFrame(tick);
  });
  globalThis.stopRevealProbe = () => {
    cancelAnimationFrame(frame);
    channel.port1.close();
    channel.port2.close();
    return samples;
  };
}

const output = path.resolve(process.argv[2] ?? `artifacts/ai-fuzzy/cold-open-${Date.now()}`);
await mkdir(path.dirname(output), { recursive: true });
await mkdir(output, { mode: 0o700 });
const save = (name, value) =>
  writeFile(path.join(output, `${name}.json`), JSON.stringify(value), { mode: 0o600 });
await save('fixture', capture);
process.env.VARRO_AI_SIDEBAR_WIDTH = '496';
const trials = [];
const pages = [];
let gate;
const coldOpen = {
  async beforeMessagePage(before) {
    // Reload can request messages before CDP sees the recreated iframe.
    if (gate) await gate.promise;
    if (before !== null) await sleep(390);
  },
  async observe(frame) {
    await frame.evaluate(observeReveal);
    gate?.resolve();
    gate = undefined;
  },
  async collect(frame, name, screenshot, signal) {
    await sleep(3250, undefined, { signal });
    const samples = await frame.evaluate(() => globalThis.stopRevealProbe());
    await save(name, samples);
    await screenshot(path.join(output, `${name}.png`));
    const visible = samples.filter((s) => !s.hidden);
    const offsets = visible.map((s) => s.tail).filter((offset) => offset !== null);
    trials.push({
      name,
      pages: pages.splice(0),
      visible: visible.length,
      first: visible[0],
      last: visible.at(-1),
      missing: visible.length - offsets.length,
      gap: Math.max(...visible.map((s) => s.gap)),
      drift: Math.max(...offsets) - Math.min(...offsets),
      clipped: offsets.some((offset) => offset > 0 || offset < -90),
    });
    if (name === 'open') gate = Promise.withResolvers();
  },
};
const run = await runCapture(
  {
    capture: path.join(output, 'fixture.json'),
    output: path.join(output, 'editor'),
    observer: 'off',
  },
  { coldOpen, onMessagePage: (page) => pages.push(page.messageIds.length) }
).finally(() => gate?.resolve());
await save('report', { trials, fixture: run.captureSha256, cleanup: run.hostCleanup });
process.stdout.write(`${output} ${JSON.stringify(trials)}\n`);
assert.equal(trials.length, 2);
for (const t of trials) {
  assert(t.pages.includes(200) && t.pages.includes(102), `${t.name}: missing history page`);
  assert(t.visible >= 40 && t.first.range > 0, `${t.name}: no filled viewport on reveal`);
  assert(t.last.sticky, `${t.name}: original prompt missing`);
  assert(!t.missing && !t.clipped, `${t.name}: latest reply missing or clipped`);
  assert(t.gap <= 1 && t.drift <= 2, `${t.name}: gap ${t.gap}px, drift ${t.drift}px`);
}
