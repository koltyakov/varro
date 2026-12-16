// @ts-check
import { globSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'vite';

const testFile = /^(?:src\/test\/)|(?:\.test(?:-support|-utils)?|\/test-fixtures)\.tsx?$/;

/* oxlint-disable anti-slop/no-runtime-typeof -- Inspect literal module specifiers and child nodes in the parser AST. */
function imports(file, source) {
  const { program, errors } = parseSync(file, source);
  if (errors.length) throw new Error(`${file}: ${errors[0].message}`);
  const result = [];
  function visit(node) {
    if (!node?.type) return;
    switch (node.type) {
      case 'ImportDeclaration':
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        if (node.source) {
          const typeOnly =
            node.importKind === 'type' ||
            node.exportKind === 'type' ||
            (node.specifiers?.length > 0 &&
              node.specifiers.every(
                (item) => item.importKind === 'type' || item.exportKind === 'type'
              ));
          result.push([node.source.value, typeOnly ? 'type' : 'static']);
        }
        break;
      case 'TSImportType':
        result.push([node.source.value, 'type']);
        break;
      case 'TSImportEqualsDeclaration':
        if (node.moduleReference.type === 'TSExternalModuleReference') {
          result.push([
            node.moduleReference.expression.value,
            node.importKind === 'type' ? 'type' : 'static',
          ]);
        }
        break;
      case 'ImportExpression':
        if (typeof node.source.value === 'string') result.push([node.source.value, 'dynamic']);
        break;
      case 'CallExpression':
        if (node.callee.name === 'require' && typeof node.arguments[0]?.value === 'string') {
          result.push([node.arguments[0].value, 'static']);
        }
        break;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (typeof value === 'object') visit(value);
    }
  }
  visit(program);
  return result;
}

function cycles(graph) {
  const visited = new Set();
  const path = new Set();
  const found = [];
  function visit(file) {
    if (path.has(file)) {
      const stack = [...path];
      found.push([...stack.slice(stack.indexOf(file)), file].join(' -> '));
      return;
    }
    if (visited.has(file)) return;
    visited.add(file);
    path.add(file);
    for (const dependency of graph.get(file) ?? []) visit(dependency);
    path.delete(file);
  }
  for (const file of graph.keys()) visit(file);
  return found;
}

/** @param {Map<string, string>} sources */
export function checkArchitecture(sources) {
  const errors = [];
  const runtime = new Map();
  const combined = new Map();
  for (const [file, source] of sources) {
    if (testFile.test(file) || file.endsWith('.d.ts')) continue;
    const layer = file.split('/')[1];
    const values = new Set();
    const all = new Set();
    runtime.set(file, values);
    combined.set(file, all);
    for (const [specifier, kind] of imports(file, source)) {
      const reject = (reason) => errors.push(`${file} -> ${specifier}: ${reason}`);
      if (!specifier.startsWith('.')) {
        if (layer !== 'extension' && (isBuiltin(specifier) || specifier === 'vscode')) {
          reject('host dependency outside the extension');
        }
        if (layer !== 'webview' && /^(?:solid-js|@solidjs)(?:\/|$)/.test(specifier)) {
          reject('Solid dependency outside the webview');
        }
        continue;
      }
      const [name, query] = specifier.split('?');
      const base = posix.join(posix.dirname(file), name.replace(/\.jsx?$/, ''));
      const target = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        `${base}/index.ts`,
        `${base}/index.tsx`,
      ].find((candidate) => sources.has(candidate));
      if (!target) continue; // Assets are resolved by the bundler; tsc checks missing modules.
      const destination = target.split('/')[1];
      if (testFile.test(target)) reject('production depends on test code');
      else if (destination !== layer && destination !== 'shared') reject('cross-runtime import');
      else if (
        file.startsWith('src/webview/lib/') &&
        target.startsWith('src/webview/components/')
      ) {
        reject('webview library depends on a component');
      }
      // Lazy imports and worker URLs do not evaluate the target during module initialization.
      if (kind === 'dynamic' || query) continue;
      all.add(target);
      if (kind === 'static') values.add(target);
    }
  }
  for (const cycle of cycles(runtime)) errors.push(`Runtime cycle: ${cycle}`);
  return { errors, typeCycles: cycles(combined) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = globSync('src/**/*.{ts,tsx}').toSorted();
  const sources = new Map(
    files.map((file) => [file.replaceAll('\\', '/'), readFileSync(file, 'utf8')])
  );
  const { errors, typeCycles } = checkArchitecture(sources);
  for (const error of errors) process.stderr.write(`${error}\n`);
  if (errors.length) process.exitCode = 1;
  else
    process.stdout.write(`Runtime boundaries OK. Cycles involving types: ${typeCycles.length}.\n`);
}
