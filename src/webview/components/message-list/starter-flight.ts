// Both views stay mounted for one flight so a quick Backspace can reverse it in place.
export function animateStarterFlight(root: HTMLElement, drafting: boolean, finish: () => void) {
  const starters = root.querySelector<HTMLElement>('.chat-starters[data-ready]');
  const logo = root.querySelector<HTMLElement>('.chat-empty-logo-shell');
  if (!starters || !logo) return;

  const plane = starters.querySelector<HTMLElement>('.chat-starter-plane:not([data-parked])');
  const animations: Animation[] = [];
  const timing: KeyframeAnimationOptions = {
    duration: plane ? 224 : 150,
    easing: 'cubic-bezier(.34, .1, .5, .92)',
    direction: drafting ? 'normal' : 'reverse',
    fill: 'both',
  };
  const play = (element: Element, frames: Keyframe[]) =>
    animations.push(element.animate(frames, timing));
  if (plane) {
    // Aim the folded paper, not the center of the SVG (which includes the trail).
    const from = plane.getBoundingClientRect();
    const to = logo.getBoundingClientRect();
    const [x, y] = getComputedStyle(plane).transformOrigin.split(' ');
    const dx = to.left + to.width / 2 - from.left - parseFloat(x!);
    const dy = to.top + to.height / 2 - from.top - parseFloat(y!);
    play(plane, [
      { transform: 'none', opacity: 1 },
      { opacity: 1, offset: 0.36 },
      { opacity: 0, offset: 0.72 },
      { transform: `translate(${dx}px, ${dy}px) rotate(54deg) scale(.32)`, opacity: 0 },
    ]);
    play(logo, [
      {
        transform: `translate(-50%, -50%) translate(${-dx}px, ${-dy}px) rotate(-30deg) scale(.3)`,
        opacity: 0,
      },
      { opacity: 0, offset: 0.36 },
      { opacity: 1, offset: 0.72 },
      { transform: 'translate(-50%, -50%)', opacity: 1 },
    ]);
    for (const child of starters.children) {
      if (child !== plane)
        play(child, [{ opacity: 1 }, { opacity: 0, offset: 0.4 }, { opacity: 0 }]);
    }
  } else {
    play(starters, [{ opacity: 1 }, { opacity: 0 }]);
    play(logo, [{ opacity: 0 }, { opacity: 1 }]);
  }

  starters.inert = drafting;
  logo.inert = !drafting;
  animations[0]!.onfinish = finish;
  return {
    reverse() {
      starters.inert = !starters.inert;
      logo.inert = !logo.inert;
      for (const animation of animations) animation.reverse();
    },
    cancel() {
      animations[0]!.onfinish = null;
      for (const animation of animations) animation.cancel();
      starters.inert = false;
      logo.inert = false;
    },
  };
}
