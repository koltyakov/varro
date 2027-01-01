// The Bombadil executable provides these modules when it loads webview.ts. Its npm package has the
// same types but adds 53 MB of executables to every install, so declare only what webview.ts uses.
// Check this file against the release when changing BOMBADIL_VERSION in scripts/ai-explore.mjs.
declare module '@antithesishq/bombadil' {
  type JSON = string | number | boolean | null | JSON[] | { [key: string]: JSON };
  interface Cell<T> {
    readonly current: T;
  }
  interface Formula {
    implies(other: Formula): Formula;
  }
  type Condition = Formula | (() => boolean);
  function now(condition: Condition): Formula;
  function always(condition: Condition): Formula;
}

declare module '@antithesishq/bombadil/browser' {
  import type { Cell, JSON } from '@antithesishq/bombadil';

  type Range = number | [number, number];
  interface Fingerprint {
    [key: string]: string | null;
  }
  type Action =
    | 'Wait'
    | { Click: { fingerprint: Fingerprint; point: { x: number; y: number } } }
    | { TypeText: { text: { Text: Range } | { Regexp: string } } }
    | { PressKey: { code: number; shift?: boolean } }
    | { SetViewport: { width: Range; height: Range } };
  interface ActionGenerator {
    when(condition: Cell<boolean>): ActionGenerator;
  }
  function extract<T extends JSON>(
    query: (state: { document: Document; window: Window }) => T
  ): Cell<T>;
  function actions(generate: () => Action[]): ActionGenerator;
  function weighted(choices: [number, ActionGenerator][]): ActionGenerator;
  function getFingerprint(element: Element): Fingerprint;
}

declare module '@antithesishq/bombadil/browser/defaults/actions' {
  import type { ActionGenerator } from '@antithesishq/bombadil/browser';

  const clicks: ActionGenerator;
  const hovers: ActionGenerator;
  const inputs: ActionGenerator;
  const scroll: ActionGenerator;
  const waitOnce: ActionGenerator;
}

declare module '@antithesishq/bombadil/browser/defaults/properties' {
  import type { Formula } from '@antithesishq/bombadil';

  const noConsoleErrors: Formula;
  const noHttpErrorCodes: Formula;
  const noUncaughtExceptions: Formula;
  const noUnhandledPromiseRejections: Formula;
}
