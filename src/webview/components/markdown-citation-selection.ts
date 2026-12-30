const roots = new Set<HTMLElement>();
const painted = new Set<HTMLElement>();
let annotationRange: Range | undefined;
let pendingFrame: number | undefined;
// Whether the last update found selected text. Reading the selection lays out the page, which is too
// expensive for every block that mounts while the transcript scrolls.
let hasSelection = false;

function clearHighlight(element: HTMLElement): void {
  element.classList.remove('link-icon-selected', 'link-icon-annotated');
  element.style.removeProperty('--link-selection-width');
  painted.delete(element);
}

function update(): void {
  pendingFrame = undefined;
  const selection = window.getSelection();
  const ranges =
    selection && !selection.isCollapsed
      ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index))
      : [];
  hasSelection = ranges.length > 0;
  const highlights = new Map<
    HTMLElement,
    { width: number; selected: boolean; annotated: boolean }
  >();

  // Read every selected label before writing styles. Unselected roots need no geometry reads.
  for (const root of roots) {
    if (!root.isConnected) continue;
    if (
      !annotationRange?.intersectsNode(root) &&
      !ranges.some((range) => range.intersectsNode(root))
    )
      continue;
    for (const wrapper of root.querySelectorAll<HTMLElement>('.link-leading-content')) {
      const label = wrapper.querySelector('.link-leading-label');
      const text = label?.firstChild;
      if (!label || !(text instanceof Text) || !text.length) continue;
      const firstCharacterLength = Array.from(text.data)[0]?.length ?? 1;
      const includesFirstCharacter = (range: Range) =>
        range.comparePoint(text, 0) === 0 && range.comparePoint(text, firstCharacterLength) === 0;
      const selected = ranges.some(includesFirstCharacter);
      const annotated = !!annotationRange && includesFirstCharacter(annotationRange);
      if (!selected && !annotated) continue;

      const labelBox = label.getBoundingClientRect();
      const wrapperBox = wrapper.getBoundingClientRect();
      highlights.set(wrapper, { width: labelBox.left - wrapperBox.left, selected, annotated });
    }
  }

  for (const element of painted) {
    if (!highlights.has(element)) clearHighlight(element);
  }
  for (const [element, { width, selected, annotated }] of highlights) {
    const pixels = `${width}px`;
    if (element.style.getPropertyValue('--link-selection-width') !== pixels)
      element.style.setProperty('--link-selection-width', pixels);
    element.classList.toggle('link-icon-selected', selected);
    element.classList.toggle('link-icon-annotated', annotated);
    painted.add(element);
  }
}

function schedule(): void {
  if (pendingFrame === undefined) pendingFrame = requestAnimationFrame(update);
}

// All mounted renderers share one listener and one read/write pass per selection frame.
export const markdownCitationSelection = {
  // The annotation editor takes focus, leaving only the cloned CSS highlight range.
  setAnnotationRange(range: Range | undefined): void {
    annotationRange = range;
    if (roots.size) schedule();
  },
  bind(root: HTMLElement): () => void {
    if (!roots.size) {
      document.addEventListener('selectionchange', schedule);
      window.addEventListener('resize', schedule);
      // The selection may have changed while nothing listened.
      schedule();
    }
    roots.add(root);
    if (annotationRange || hasSelection) schedule();
    return () => {
      roots.delete(root);
      for (const element of painted) {
        if (root.contains(element) || !element.isConnected) clearHighlight(element);
      }
      if (roots.size) return;
      document.removeEventListener('selectionchange', schedule);
      window.removeEventListener('resize', schedule);
      if (pendingFrame !== undefined) cancelAnimationFrame(pendingFrame);
      pendingFrame = undefined;
    };
  },
};
