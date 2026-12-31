import assert from 'node:assert/strict';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import test from 'node:test';
import { marked } from 'marked';

// The Marketplace README uses absolute GitHub links. Check their targets in this checkout too.
const upstream = /^https:\/\/github\.com\/koltyakov\/varro\/(?:blob|tree)\/main\//;

function references(markdown) {
  const anchors = new Set();
  const links = [];
  void marked.walkTokens(marked.lexer(markdown), (token) => {
    if (token.type === 'link' || token.type === 'image') links.push(token.href);
    if (token.type !== 'heading') return;
    const text = token.text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    const base = text
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_ -]/gu, '')
      .replaceAll(' ', '-');
    let id = base;
    for (let n = 1; anchors.has(id); n++) id = `${base}-${n}`;
    anchors.add(id);
  });
  return { anchors, links };
}

test('documentation headings use visible labels and duplicate suffixes, ignoring fenced examples', () => {
  const { anchors, links } = references(`
## [Send](usage.md) and \`Stop\`
## Send and Stop

\`\`\`md
## Ignored
[example](missing.md)
\`\`\`
`);
  assert.deepEqual([...anchors], ['send-and-stop', 'send-and-stop-1']);
  assert.deepEqual(links, ['usage.md']);
});

test('documentation links point to local files and Markdown headings', () => {
  const files = globSync([
    '*.md',
    'docs/**/*.md',
    'scripts/*/README.md',
    'examples/*/README.md',
    'native/*/README.md',
    'src/**/*.md',
    'assets/**/*.md',
  ]);
  const docs = new Map(
    files.map((file) => [file.replaceAll('\\', '/'), references(readFileSync(file, 'utf8'))])
  );
  assert.ok(docs.has('AGENTS.md') && docs.has('docs/usage.md'));

  const broken = [];
  for (const [file, { links }] of docs) {
    for (const href of links) {
      const local = href.replace(upstream, '/');
      if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(local)) continue;
      const [path, fragment] = local.split('#');
      const target = decodeURIComponent(path.split('?')[0]);
      const base = target.startsWith('/') ? '.' : posix.dirname(file);
      const dest = target ? posix.join(base, target) : file;
      if (dest.startsWith('../') || !existsSync(dest)) {
        broken.push(`${file}: missing file ${href}`);
      } else if (
        fragment &&
        dest.endsWith('.md') &&
        !docs.get(dest)?.anchors.has(decodeURIComponent(fragment))
      ) {
        broken.push(`${file}: missing heading ${href}`);
      }
    }
  }
  assert.deepEqual(broken, []);
});
