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
  const logos = await Promise.all(
    ['browser-bridge', 'control'].map((name) =>
      readFile(path.join(scratch, name, 'assets/logo.png'), 'base64')
    )
  );
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 456, height: 140 } });
    await page.setContent(`<style>
      *{box-sizing:border-box}body{margin:0;background:#202326;color:#f3f4f5;font:17px system-ui}
      main{display:flex;height:100vh}section{flex:1;text-align:center;padding:14px}section+section{border-left:1px solid #444}
      img{height:50px;width:50px;object-fit:contain}b,small{display:block;margin-top:4px}small{color:#bcc7cc}
      </style><main><section><img src="data:image/png;base64,${logos[0]}"><b>Browser Bridge</b><small>Your open tab</small></section>
      <section><img src="data:image/png;base64,${logos[1]}"><b>Control</b><small>A worker browser</small></section></main>`);
    await page.screenshot({ path: path.join(images, 'which-browser.png') });
  } finally {
    await browser.close();
  }
  return workspace;
}
