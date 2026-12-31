# Webview UI conventions

Start with the nearest equivalent control in the same view. Check how it behaves in both a narrow
sidebar and an editor tab. A button that fits a wide empty chat can displace the send action when
the composer also holds attachments, a queue and a pending question.

## Match the surrounding view

- Reuse [base tokens](../src/webview/styles/base.css) for VS Code surfaces, text, borders and
  selection. The sidebar and editor can supply different backgrounds. Check the actual parent
  before adding an override. Preserve high-contrast borders and live theme changes.
- Use `--font-sans` for controls, `--font-chat` for conversation text and `--font-mono` for code.
  Let user font settings and zoom change line wrapping. Keep icon alignment and hit targets stable
  when a label wraps or a count gains a digit.
- Use the existing `--space-*` padding and `--radius-*` scale. Match adjacent controls and cards.
  Use a full border, background or shadow for emphasis. Reserve single-edge lines for structural
  dividers between sections. Use the `--z-*` levels so menus clear sticky chrome and stay below modals.
- Check the busy, disabled, empty, selected and error states that apply. Pair color with text or an
  accessible icon label. Preserve enough detail to identify the failed operation and retry safely.

## Keep input predictable

- Prefer native controls with stable accessible names. Test Tab and Shift+Tab, activation,
  Escape and focus return when a menu or dialog closes. Check pointer and keyboard paths separately.
  Keep composer shortcuts local to the right view. Test keyboard navigation inside portaled menus.
- At the smallest supported width, keep primary actions reachable. Let long model names, paths
  and unbroken words wrap or truncate with access to the full value. Check short windows too.
  Constrain scrollable menu content without taking the wheel away from the transcript at its edge.
- Use [host capabilities](host-extensions.md) for actions requiring an editor, window or terminal.
  A narrow viewport alone cannot tell you which host is running.
- Follow [motion.css](../src/webview/styles/motion.css). Under reduced motion, transitions must
  be zero and animations must reach their final state. Give looping indicators a static alternative
  unless the stylesheet explicitly retains rotation or a pulse to signal ongoing work.
  A remount or tab switch should not replay a new-item animation.

## Verify the change

Use a realistic populated fixture. Check light, dark and both high-contrast themes, a theme switch,
resize in both directions and keyboard access. For example:

```sh
npm run test:e2e -- e2e/tests/theme-switch.spec.ts e2e/tests/focus-outlines.spec.ts
npm run test:e2e -- e2e/tests/layout.spec.ts
```

Choose the relevant spec and add a focused assertion for the reported state. For a cascade change,
compare computed styles including pseudo-elements. For a sizing change, inspect the transition and
settled state. Row padding, font changes and delayed content can move the text even when the row
stays still. Follow [message list measurements](message-list-virtualization.md#height-accounting)
and [performance checks](performance.md). Reproduce editor-only [clipping](webview-resize-clipping.md)
or [paint failures](native-paint-regressions.md) in an isolated real editor.
