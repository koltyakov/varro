export function PlusIcon(props: { class?: string; size?: number; strokeWidth?: number }) {
  const size = () => props.size ?? 14;
  return (
    <svg
      class={props.class}
      width={size()}
      height={size()}
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      stroke-width={props.strokeWidth ?? 2}
      aria-hidden="true"
    >
      <path d="M2 7h10M7 2v10" />
    </svg>
  );
}
