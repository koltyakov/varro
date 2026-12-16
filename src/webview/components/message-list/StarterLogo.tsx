import { createEffect, createSignal } from 'solid-js';
import chatLogoUri from '../../../../assets/icon.png?inline';
import { ariaBoolean } from '../../lib/aria';
import { STORAGE_KEYS, readStored, writeStored } from '../../lib/state-storage';
import { toCssUrl } from '../UiIcon';
import { TileWaves } from './TileWaves';

const WAVE_SIZE = 64;
// Pick a point inside one of the three discs, clear of the transparent gaps.
const DISC_CENTERS = [
  { x: 12, y: 12 },
  { x: 52, y: 28 },
  { x: 19, y: 52 },
];

export function StarterLogo(
  props: { contained?: boolean; sweepKey?: number; splashKey?: number; onReady?: () => void } = {}
) {
  // oxlint-disable-next-line no-unassigned-vars
  let logoRef: HTMLImageElement | undefined;
  // oxlint-disable-next-line no-unassigned-vars
  let canvasRef: HTMLCanvasElement | undefined;
  let waves: TileWaves | undefined;
  const [position, setPosition] = createSignal<{ top: string; left: string }>();
  createEffect(position, (current) => {
    if (current) props.onReady?.();
  });

  createEffect(
    () => props.sweepKey,
    (sweepKey) => {
      if (!canvasRef) return;
      waves = new TileWaves(canvasRef);
      const area = !props.contained && logoRef?.closest<HTMLElement>('.interactive-list-shell');
      if (!area) return () => waves?.dispose();

      const updatePosition = () => {
        waves?.stop();
        const box = area.getBoundingClientRect();
        setPosition({
          top: `${box.top + box.height / 2}px`,
          left: `${box.left + box.width / 2}px`,
        });
      };

      // Capture the initial message area, not its later composer-driven resizing.
      updatePosition();
      if (sweepKey !== undefined) waves.sweep();
      window.addEventListener('resize', updatePosition);
      return () => {
        waves?.dispose();
        window.removeEventListener('resize', updatePosition);
      };
    }
  );

  const artwork = (
    <>
      <img
        ref={logoRef}
        class="chat-empty-logo"
        src={chatLogoUri}
        decoding="sync"
        width="256"
        height="256"
        alt=""
        aria-hidden="true"
        draggable="false"
        onPointerEnter={(event) => waves?.enter(event.clientX, event.clientY)}
        onPointerMove={(event) => waves?.move(event.clientX, event.clientY)}
        onPointerLeave={() => waves?.leave()}
        onPointerCancel={() => waves?.leave()}
      />
      {!props.contained && (
        <img class="chat-empty-logo-orange" src={chatLogoUri} alt="" draggable="false" />
      )}
      <canvas
        ref={canvasRef}
        class="chat-empty-logo-waves"
        style={{ 'mask-image': toCssUrl(chatLogoUri) }}
        width={WAVE_SIZE}
        height={WAVE_SIZE}
        aria-hidden="true"
      />
    </>
  );

  if (props.contained) {
    return (
      <span class="chat-empty-logo-shell is-contained" aria-hidden="true">
        {artwork}
      </span>
    );
  }

  const [enabled, setEnabled] = createSignal(
    readStored<boolean>(STORAGE_KEYS.typingSplashesDisabled) !== true
  );
  function toggleSplashes() {
    const next = !enabled();
    if (!next) waves?.stop();
    setEnabled(next);
    writeStored(STORAGE_KEYS.typingSplashesDisabled, next ? null : true);
  }

  createEffect(
    () => (enabled() ? props.splashKey : undefined),
    (key) => {
      if (key === undefined) return;
      const disc = DISC_CENTERS[Math.floor(Math.random() * DISC_CENTERS.length)]!;
      waves?.splash(disc.x + Math.random() * 12 - 6, disc.y + Math.random() * 12 - 6);
    }
  );

  return (
    <button
      type="button"
      class="chat-empty-logo-shell"
      style={position()}
      aria-label="Typing splashes"
      aria-pressed={ariaBoolean(enabled())}
      title={enabled() ? 'Disable typing splashes' : 'Enable typing splashes'}
      onMouseDown={(event) => event.preventDefault()}
      onClick={toggleSplashes}
    >
      {artwork}
    </button>
  );
}
