import { execFile } from 'node:child_process';
import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import edition from './edition.json' with { type: 'json' };

const run = promisify(execFile);

export async function prepareWorkspace(scratch, root) {
  for (const [name, revision] of Object.entries(edition.repositories)) {
    const sibling = path.resolve(root, '..', name);
    const local = await stat(path.join(sibling, '.git')).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    const source = local ? sibling : `https://github.com/koltyakov/${name}.git`;
    const clone = path.join(scratch, name);
    await run('git', ['clone', '--quiet', '--no-checkout', '--no-hardlinks', source, clone]);
    await run('git', ['switch', '--quiet', '--detach', revision], { cwd: clone });
  }
  const workspace = path.join(scratch, 'control');
  // The demo names the worker browser generically. Neutralize the guide's
  // working copy before VS Code opens it; nothing is committed.
  const guide = path.join(workspace, 'docs/browser.md');
  let text = await readFile(guide, 'utf8');
  for (const [from, to] of [
    [
      'an installed [agent-browser](https://github.com/vercel-labs/agent-browser) CLI',
      'a browser CLI',
    ],
    ["agent-browser's bundled dashboard", "the browser CLI's bundled dashboard"],
    ['Install agent-browser and its companions', 'Install the browser CLI and its companions'],
    ['stable **agent-browser 0.41.2 or newer**', 'a **supported stable release**'],
    ['/absolute/path/to/agent-browser', '/absolute/path/to/browser-cli'],
    ['Use `agent-browser.exe` on Windows', 'Use the `.exe` build on Windows'],
    [
      'automatically install agent-browser, Chrome',
      'automatically install the browser CLI, Chrome',
    ],
    ['Actual agent-browser/Chrome launch', 'Actual browser CLI/Chrome launch'],
  ]) {
    if (!text.includes(from)) throw new Error(`Browser guide no longer contains: ${from}`);
    text = text.replaceAll(from, to);
  }
  if (text.includes('agent-browser')) throw new Error('Browser guide still names agent-browser');
  await writeFile(guide, text);
  const images = path.join(workspace, '.demo');
  await mkdir(images);
  await appendFile(path.join(workspace, '.git/info/exclude'), '\n.demo/\n');
  const icon = await readFile(
    path.join(scratch, 'browser-bridge/packages/extension/assets/icon-128.png'),
    'base64'
  );
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 456, height: 140 } });
    // Illustrate the disabled window access in the prompt with a small gray BBX mark.
    await page.setContent(`<style>
      body{margin:0;background:#202326;color:#f3f4f5;font:20px system-ui}
      main{width:140px}header{background:#383d43;padding:8px 12px;display:flex;gap:6px}
      i{width:8px;height:8px;border-radius:50%;background:#9aa4ae}
      div{display:flex;align-items:center;justify-content:space-between;padding:12px}
      img{width:38px;filter:brightness(0) invert(75%)}b{font-size:26px;margin-right:9px}
      div+div{border-top:1px solid #444}
      span{background:#616970;border-radius:12px;width:42px;padding:3px;box-sizing:border-box}
      span:before{content:"";display:block;background:#eee;border-radius:50%;width:18px;height:18px}
      </style><main><header><i></i><i></i><i></i></header>
      <div><img src="data:image/png;base64,${icon}"><b>BBX</b></div>
      <div>Access<span></span></div></main>`);
    await page.locator('main').screenshot({ path: path.join(images, 'browser-bridge.png') });
    await page.setContent(`<style>
      *{box-sizing:border-box}body{margin:0;background:#202326;color:#f3f4f5;font:17px system-ui}
      main{display:flex;height:100vh}section{flex:1;text-align:center;padding:14px}section+section{border-left:1px solid #444}
      svg{height:50px;width:50px;fill:none;stroke:currentColor;stroke-width:2.5;stroke-linejoin:round;stroke-linecap:round}
      b,small{display:block;margin-top:4px}small{color:#bcc7cc}
      </style><main>
      <section>
        <svg viewBox="0 0 48 48" color="#8acbff">
          <rect x="3" y="7" width="42" height="34" rx="4"/>
          <path d="M3 17h42M10 17v-5h12v5M24 23l5 13 2-5 6-2z" fill="currentColor"/>
        </svg>
        <b>Browser Bridge</b><small>Your open tab</small>
      </section>
      <section>
        <svg viewBox="0 0 48 48" color="#79d5b5">
          <rect x="5" y="7" width="38" height="14" rx="3"/>
          <rect x="5" y="27" width="38" height="14" rx="3"/>
          <path d="M12 14h1m6 0h1m10 0h6M12 34h1m6 0h1m10 0h6"/>
        </svg>
        <b>Control</b><small>A worker browser</small>
      </section></main>`);
    await page.screenshot({ path: path.join(images, 'which-browser.png') });
    await page
      .locator('section')
      .first()
      .screenshot({ path: path.join(images, 'open-tab.png') });
  } finally {
    await browser.close();
  }
  return workspace;
}
