import { createEffect, createSignal, Show } from 'solid-js';

// The header and the body label must switch together, without remounting the answers.
export function createQuestionTitle(candidate: () => string | undefined) {
  const [fits, setFits] = createSignal(false);
  const promoted = () => fits() && !!candidate();

  function Title(props: { class: string; id?: string; fallback: string; required?: boolean }) {
    let titleSlot: HTMLSpanElement | undefined;
    let titleMeasure: HTMLSpanElement | undefined;
    createEffect(candidate, (title) => {
      const slot = titleSlot;
      const measure = titleMeasure;
      if (!title || !slot || !measure) return;
      // Keep measuring the one-line candidate while the fallback is visible.
      const check = () => {
        const width = measure.getBoundingClientRect().width;
        setFits(width > 0 && width <= slot.getBoundingClientRect().width);
      };
      check();
      if (globalThis.ResizeObserver === undefined) return;
      let frame = 0;
      const observer = new ResizeObserver(() => {
        // Changing the heading also resizes the enclosing transcript row.
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(check);
      });
      observer.observe(slot);
      observer.observe(measure);
      return () => {
        observer.disconnect();
        cancelAnimationFrame(frame);
      };
    });

    return (
      <span class={props.class} id={props.id} ref={(el) => (titleSlot = el)}>
        {promoted() ? candidate() : props.fallback}
        <Show when={promoted() && props.required}>
          <span class="native-form-required" aria-hidden="true">
            {' '}
            *
          </span>
        </Show>
        <Show when={candidate()}>
          <span
            ref={(el) => (titleMeasure = el)}
            class="question-title-measure"
            aria-hidden="true"
            data-title={candidate()}
            data-required={props.required ? ' *' : ''}
          />
        </Show>
      </span>
    );
  }

  return { Title, promoted };
}
