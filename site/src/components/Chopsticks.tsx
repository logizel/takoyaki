"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { prefersReducedMotion } from "@/lib/motion";

/**
 * An illustrated hand gripping two chopsticks — a public-domain drawing
 * (freesvg.org, CC0), tinted into the site's ink-shadow look and flipped
 * so the chopstick tips reach down-left toward the plate.
 *
 * The tips sit at the bottom-left of the drawing. The hand is translated
 * so those tips land on the cursor, or on the takoyaki being picked. While
 * the cursor is outside the section it waits beside the plate instead.
 *
 * It is drawn in a viewport-fixed layer, so no section edge can cut it off.
 */
const TIP_X = 0.08; // tip position inside the drawing, as a fraction of its size
const TIP_Y = 0.9;

export default function Chopsticks({
  ballEl,
  stageRef,
}: {
  ballEl: HTMLElement | null;
  stageRef: RefObject<HTMLDivElement | null>;
}) {
  const handRef = useRef<HTMLDivElement>(null);
  const cursor = useRef({ x: 0, y: 0, known: false });
  // Kept across picks, so the hand glides between targets instead of jumping.
  const tips = useRef({ x: 0, y: 0, rot: -3, known: false });
  const [picking, setPicking] = useState(false);

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      cursor.current.x = event.clientX;
      cursor.current.y = event.clientY;
      cursor.current.known = true;
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    return () => window.removeEventListener("pointermove", onMove);
  }, []);

  useEffect(() => {
    setPicking(Boolean(ballEl));
  }, [ballEl]);

  useEffect(() => {
    let raf = 0;
    const start = performance.now();
    const still = prefersReducedMotion();

    const smooth = tips.current;

    const loop = () => {
      raf = requestAnimationFrame(loop);
      const stage = stageRef.current;
      const hand = handRef.current;
      if (!stage || !hand) return;

      const stageRect = stage.getBoundingClientRect();
      const handW = hand.offsetWidth;
      const handH = hand.offsetHeight;
      if (!handW || !handH) return;

      // Where should the chopstick tips point?
      let targetX: number;
      let targetY: number;
      if (ballEl) {
        const r = ballEl.getBoundingClientRect();
        targetX = r.left + r.width / 2;
        // Bury the tips in the upper half of the ball, so the ball covers
        // them and reads as skewered rather than resting on top.
        targetY = r.top + r.height * 0.44;
      } else if (
        cursor.current.known &&
        cursor.current.y >= stageRect.top &&
        cursor.current.y <= stageRect.bottom
      ) {
        targetX = cursor.current.x;
        targetY = cursor.current.y;
      } else {
        // Rest with the tips over the right-hand rim of the plate.
        const plate = (stage.querySelector(".plate-scene") ?? stage).getBoundingClientRect();
        targetX = plate.left + plate.width * 0.84;
        targetY = plate.top + plate.height * 0.2;
      }
      // Smoothed relative to the section, so scrolling carries the hand along.
      targetX -= stageRect.left;
      targetY -= stageRect.top;

      if (!smooth.known) {
        smooth.x = targetX;
        smooth.y = targetY;
        smooth.known = true;
      }
      // Ease the tips toward the target — tighter while carrying a ball so
      // the chopsticks stay visibly stuck inside it.
      const follow = ballEl ? 0.45 : 0.16;
      smooth.x += (targetX - smooth.x) * follow;
      smooth.y += (targetY - smooth.y) * follow;
      const targetRot = ballEl ? -9 : -3;
      smooth.rot += (targetRot - smooth.rot) * 0.12;

      // Place the drawing so its tips sit on the smoothed point.
      const x = stageRect.left + smooth.x - handW * TIP_X;
      const y = stageRect.top + smooth.y - handH * TIP_Y;

      const t = (performance.now() - start) / 1000;
      const bob = picking || still ? 0 : Math.sin(t * 1.6) * 2;
      hand.style.transform = `translate3d(${x.toFixed(1)}px, ${(y + bob).toFixed(1)}px, 0) rotate(${smooth.rot.toFixed(2)}deg)`;
    };

    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [ballEl, picking, stageRef]);

  return (
    <div className="hand-stage" aria-hidden="true">
      <div className={`hand${picking ? " hand--picking" : ""}`} ref={handRef}>
        {/* Hand with chopsticks — freesvg.org image 136461 (public domain). */}
        <img className="hand__art" src="/hand.png" alt="" draggable={false} />
      </div>
    </div>
  );
}
