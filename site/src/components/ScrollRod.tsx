/**
 * A rod for the flat bill: sleeved in cloth, with plain wooden ends.
 * The 3D bill models the same rod in `scene/PaperBill.tsx`.
 */
export function ScrollRod({ className, cord = false }: { className: string; cord?: boolean }) {
  return (
    <span className={`scroll-rod ${className}`} aria-hidden="true">
      {cord && (
        <svg className="scroll-rod__cord" viewBox="0 0 240 50">
          <path d="M4 48L112 4H128L236 48" fill="none" stroke="#ead3a0" strokeWidth="5" strokeLinejoin="round" />
        </svg>
      )}
      <span className="scroll-rod__tip" />
      <span className="scroll-rod__sleeve" />
      <span className="scroll-rod__tip" />
    </span>
  );
}
