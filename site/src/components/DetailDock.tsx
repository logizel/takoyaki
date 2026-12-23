type Detail = { title: string; desc: string; note?: string };

/**
 * The detail card for small screens, where there is no room beside a ball.
 * Hidden from assistive tech because each ball's own label says the same thing.
 */
export function DetailDock({ detail, hint }: { detail: Detail | null; hint: string }) {
  return (
    <div className="detail-card detail-dock" aria-hidden="true">
      {detail ? (
        <>
          <strong>{detail.title}</strong>
          <span className="detail-card__desc">{detail.desc}</span>
          {detail.note && <em>{detail.note}</em>}
        </>
      ) : (
        <span className="detail-card__desc">{hint}</span>
      )}
    </div>
  );
}
