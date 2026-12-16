import assert from 'node:assert/strict';
import test from 'node:test';
import { checkArchitecture } from './check-architecture.mjs';

test('checks indirect entry points, workers, re-exports and literal dynamic imports', () => {
  const { errors } = checkArchitecture(
    new Map([
      ['src/extension/index.ts', `export * from '../webview/widget';`],
      [
        'src/webview/widget/index.tsx',
        `import('../../extension'); import '../../shared/mock.test-support';
      import url from '../../extension/worker?worker&url';`,
      ],
      ['src/extension/worker.ts', ''],
      ['src/shared/mock.test-support.ts', `import 'vscode';`],
      ['src/shared/data.ts', `import 'node:fs'; import type { Window } from 'vscode';`],
    ])
  );
  assert.equal(errors.length, 6);
  assert.ok(errors.some((line) => line.includes('worker?worker&url')));
  assert.ok(errors.some((line) => line.includes('test code')));
});

test('enforces library direction and host restrictions for TypeScript import forms', () => {
  const { errors } = checkArchitecture(
    new Map([
      ['src/webview/components/Row.tsx', ''],
      [
        'src/webview/lib/format.ts',
        `import fs = require('node:fs'); type Row = import('../components/Row').Row;`,
      ],
      ['src/shared/model.ts', `export type { Accessor } from 'solid-js';`],
    ])
  );
  assert.deepEqual(errors, [
    'src/webview/lib/format.ts -> node:fs: host dependency outside the extension',
    'src/webview/lib/format.ts -> ../components/Row: webview library depends on a component',
    'src/shared/model.ts -> solid-js: Solid dependency outside the webview',
  ]);
});

test('distinguishes eager cycles from type references and lazy loading', () => {
  const sources = new Map([
    ['src/shared/a.ts', `export { b } from './b';`],
    ['src/shared/b.ts', `import { type A } from './a'; const later = () => import('./a');`],
  ]);
  const report = checkArchitecture(sources);
  assert.deepEqual(report.errors, []);
  assert.equal(report.typeCycles.length, 1);
  sources.set('src/shared/b.ts', `import './a';`);
  assert.match(
    checkArchitecture(sources).errors[0],
    /Runtime cycle: .*a\.ts -> .*b\.ts -> .*a\.ts/
  );
});
