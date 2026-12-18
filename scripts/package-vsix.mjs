// @ts-check
import { spawn } from 'node:child_process';
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { smokeThumbnailWorker } from './verify-extension-bundle.mjs';
import { verifyMacOSNotifierAsset } from './build-macos-notifier.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = join(projectRoot, 'package.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

if (!Array.isArray(manifest.files)) {
  throw new Error('package.json must define a files array');
}

const stagingRoot = await mkdtemp(join(tmpdir(), 'varro-vsix-'));
const packagePath = join(projectRoot, `${manifest.name}-${manifest.version}.vsix`);

try {
  await verifyMacOSNotifierAsset(join(projectRoot, 'dist/extension/macos-notifier.zip'));
  for (const relativePath of ['package.json', ...manifest.files]) {
    const destination = join(stagingRoot, relativePath);
    await mkdir(dirname(destination), { recursive: true });
    await cp(join(projectRoot, relativePath), destination, { recursive: true });
  }

  // Marketplace restricts embedded SVGs. Link the PNG to the animation only in the VSIX.
  const readmePath = join(stagingRoot, 'README.md');
  const readme = await readFile(readmePath, 'utf8');
  const marketplaceReadme = readme.replace(
    /^(!\[[^\]\r\n]*\])\((https:\/\/\S+\/assets\/mindmap)\.svg\?raw=true\)$/m,
    '[$1($2.png?raw=true)]($2.svg?raw=true)'
  );
  if (marketplaceReadme !== readme) {
    await access(join(projectRoot, 'assets/mindmap.svg'));
    await access(join(projectRoot, 'assets/mindmap.png'));
    await writeFile(readmePath, marketplaceReadme);
  }

  await smokeThumbnailWorker(join(stagingRoot, 'dist/extension'));

  const vscePath = join(projectRoot, 'node_modules', '@vscode', 'vsce', 'vsce');
  const exitCode = await new Promise((resolveExitCode, reject) => {
    const child = spawn(
      process.execPath,
      [vscePath, 'package', '--no-dependencies', '--out', packagePath],
      {
        cwd: stagingRoot,
        stdio: 'inherit',
      }
    );

    child.on('error', reject);
    child.on('exit', (code) => resolveExitCode(code));
  });

  if (exitCode !== 0) {
    throw new Error(`vsce package failed with exit code ${exitCode}`);
  }
} finally {
  await rm(stagingRoot, { recursive: true, force: true });
}
