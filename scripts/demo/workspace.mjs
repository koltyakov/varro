import { execFile } from 'node:child_process';
import { appendFile, mkdir, readFile, stat } from 'node:fs/promises';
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
