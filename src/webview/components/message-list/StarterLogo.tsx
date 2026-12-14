import { createEffect, createSignal } from 'solid-js';
import chatLogoUri from '../../../../assets/icon.png?inline';
import { toCssUrl } from '../UiIcon';
import { TileWaves } from './TileWaves';

const WAVE_SIZE = 64;

export function StarterLogo(props: { contained?: boolean; sweepKey?: number } = {}) {
  // oxlint-disable-next-line no-unassigned-vars
  let logoRef: HTMLImageElement | undefined;
  // oxlint-disable-next-line no-unassigned-vars
  let canvasRef: HTMLCanvasElement | undefined;
  let waves: TileWaves | undefined;
  const [position, setPosition] = createSignal<{ top: string; left: string }>();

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

  return (
    <span
      class={['chat-empty-logo-shell', { 'is-contained': props.contained }]}
      style={position()}
      aria-hidden="true"
    >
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
      <canvas
        ref={canvasRef}
        class="chat-empty-logo-waves"
        style={{ 'mask-image': toCssUrl(chatLogoUri) }}
        width={WAVE_SIZE}
        height={WAVE_SIZE}
        aria-hidden="true"
      />
    </span>
  );
}
