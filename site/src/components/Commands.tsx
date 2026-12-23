"use client";

import { useEffect, useRef, useState } from "react";
import { useGSAP } from "@gsap/react";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { Ball } from "@/components/Ball";
import BillPaper from "@/components/BillPaper";
import Chopsticks from "@/components/Chopsticks";
import { DetailDock } from "@/components/DetailDock";
import { Plate } from "@/components/Plate";
import { ScrollRod } from "@/components/ScrollRod";
import { billCopy, commands, setupSteps } from "@/lib/data";
import { prefersReducedMotion } from "@/lib/motion";

const tilts = [-6, 4, -3, 6, -5, 3, -7, 5];

/** How far a ball rises once the chopsticks are in it. */
const LIFT = 22;

/**
 * Where each takoyaki sits on the plate, in the plate's own 1000×480 space.
 * Four in the back row, four in front — all the same size, neatly spaced,
 * and the front row overlaps the back one so the pile reads as heaped.
 */
const spots = [
  { x: 275, y: 224, z: 1 },
  { x: 425, y: 218, z: 1 },
  { x: 575, y: 218, z: 1 },
  { x: 725, y: 224, z: 1 },
  { x: 275, y: 288, z: 2 },
  { x: 425, y: 292, z: 2 },
  { x: 575, y: 292, z: 2 },
  { x: 725, y: 288, z: 2 },
];

export function Commands() {
  const scope = useRef<HTMLDivElement>(null);
  const ballsRef = useRef<(HTMLButtonElement | null)[]>([]);
  const quickRef = useRef<{ x: (v: number) => void; y: (v: number) => void }[]>([]);
  // True while the mouse button is held on a picked ball.
  const holdingRef = useRef(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const touchRef = useRef(false);
  // Which ball is being pointed at — the chopsticks descend to it and lift it.
  const [active, setActive] = useState<number | null>(null);
  const slotsRef = useRef<(HTMLDivElement | null)[]>([]);
  const pickRef = useRef<number | null>(null);
  const prevActive = useRef<number | null>(null);
  // Carrying the picked ball: where the cursor was when it was grabbed,
  // and the tweens that slide its slot around.
  const grabbedAt = useRef<{ x: number; y: number } | null>(null);
  const cursorPos = useRef({ x: 0, y: 0 });
  const followRef = useRef<{ x: (v: number) => void; y: (v: number) => void } | null>(null);
  // Which side of the carried ball the command card sits on.
  const [noteSide, setNoteSide] = useState<"left" | "right">("left");

  // Pick up the pointed ball / put it back down.
  useEffect(() => {
    const prev = prevActive.current;
    if (prev != null) {
      const slot = slotsRef.current[prev];
      if (slot) {
        gsap.killTweensOf(slot);
        gsap.to(slot, { x: 0, y: 0, scale: 1, duration: 0.55, ease: "power3.out" });
      }
    }
    followRef.current = null;
    if (active != null) {
      const slot = slotsRef.current[active];
      const ball = ballsRef.current[active];
      if (ball) {
        // Put the note on whichever side of the screen has room before the
        // next pointer move can decide it.
        const rect = ball.getBoundingClientRect();
        const nextSide = rect.left + rect.width / 2 > window.innerWidth * 0.55 ? "left" : "right";
        setNoteSide((current) => (current === nextSide ? current : nextSide));
      }
      if (slot) {
        grabbedAt.current = { ...cursorPos.current };
        gsap.to(slot, { scale: 1.08, duration: 0.4, ease: "back.out(2)" });
        followRef.current = {
          x: gsap.quickTo(slot, "x", { duration: 0.35, ease: "power3" }),
          y: gsap.quickTo(slot, "y", { duration: 0.35, ease: "power3" }),
        };
        // Skewer it: pop the ball up off the plate as the hand closes in.
        followRef.current.x(0);
        followRef.current.y(-LIFT);
      }
    } else {
      grabbedAt.current = null;
    }
    pickRef.current = active;
    prevActive.current = active;
  }, [active]);

  // Press Escape (or scroll away) to set a carried ball down again.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setActive(null);
    };
    const onWheel = () => setActive(null);
    window.addEventListener("keydown", onKey);
    window.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("wheel", onWheel);
    };
  }, []);

  const renderBall = (item: (typeof commands)[number], index: number) => {
    const spot = spots[index];
    return (
      <div
        className={`plate-slot${spot.z === 2 ? " plate-slot--front" : ""}`}
        key={item.id}
        ref={(element) => {
          slotsRef.current[index] = element;
        }}
        style={{
          left: `${(spot.x / 1000) * 100}%`,
          top: `${(spot.y / 480) * 100}%`,
          zIndex: active === index ? 10 : spot.z,
        }}
      >
        <button
          type="button"
          className="ball ball--plate"
          data-ball
          data-slot
          aria-label={`${item.command}. ${item.note}`}
          ref={(element) => {
            ballsRef.current[index] = element;
          }}
          onPointerEnter={(event) => {
            // Touch picks a ball with a tap (onClick), not by brushing past it.
            if (event.pointerType === "touch") return;
            // A ball held in the chopsticks is not swapped for one it passes over.
            if (holdingRef.current) return;
            cursorPos.current = { x: event.clientX, y: event.clientY };
            setActive(index);
          }}
          onPointerLeave={() =>
            // A lagging carried ball must not "leave" its own cursor — the
            // pick only ends on click or Escape.
            setActive((current) => (pickRef.current === index || current !== index ? current : null))
          }
          onClick={() => {
            if (touchRef.current) setActive(index);
          }}
          onFocus={(event) => {
            if (event.currentTarget.matches(":focus-visible")) setActive(index);
          }}
          onBlur={() => setActive((current) => (current === index ? null : current))}
          onPointerDown={(event) => {
            touchRef.current = event.pointerType === "touch";
            if (touchRef.current) return;
            // Hold to drag it anywhere in the section; letting go sets it down.
            event.preventDefault();
            holdingRef.current = true;
            cursorPos.current = { x: event.clientX, y: event.clientY };
            setActive(index);
          }}
        >
          <Ball size={200} tilt={tilts[index % tilts.length]} shadow={active !== index} />
        </button>

        {/* The command, riding beside the lifted ball with room to read. */}
        {active === index && (
          <div className={`detail-card pick-note pick-note--${noteSide}`} aria-hidden="true">
            <strong>{item.command}</strong>
            <span className="detail-card__desc">{item.note}</span>
          </div>
        )}
      </div>
    );
  };

  useEffect(() => {
    quickRef.current = ballsRef.current.map((ball) =>
      ball
        ? {
            x: gsap.quickTo(ball, "x", { duration: 0.6, ease: "power3" }),
            y: gsap.quickTo(ball, "y", { duration: 0.6, ease: "power3" }),
          }
        : { x: () => {}, y: () => {} },
    );

    const onMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      cursorPos.current = { x: event.clientX, y: event.clientY };

      // Leaving the section puts the ball back on its plate.
      const stage = stageRef.current?.getBoundingClientRect();
      if (stage && (event.clientY < stage.top || event.clientY > stage.bottom)) {
        holdingRef.current = false;
        if (pickRef.current != null) setActive(null);
      }

      // A picked takoyaki is carried along with the cursor.
      const follower = followRef.current;
      const grabbed = grabbedAt.current;
      if (follower && grabbed) {
        follower.x(event.clientX - grabbed.x);
        follower.y(event.clientY - grabbed.y - LIFT);
        // Put the card on whichever side has room.
        const nextSide = event.clientX > window.innerWidth * 0.55 ? "left" : "right";
        setNoteSide((current) => (current === nextSide ? current : nextSide));
      }

      ballsRef.current.forEach((ball, index) => {
        if (!ball) return;
        // A ball being lifted by the chopsticks is not tugged by the cursor.
        if (pickRef.current === index) return;
        const rect = ball.getBoundingClientRect();
        const dx = event.clientX - (rect.left + rect.width / 2);
        const dy = event.clientY - (rect.top + rect.height / 2);
        const distance = Math.hypot(dx, dy);
        const reach = 260;
        const pull = distance < reach ? (1 - distance / reach) * 0.24 : 0;
        quickRef.current[index]?.x(dx * pull);
        quickRef.current[index]?.y(dy * pull);
      });
    };

    const onUp = () => {
      if (!holdingRef.current) return;
      holdingRef.current = false;
      setActive(null);
    };

    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, []);

  useGSAP(() => {
    if (prefersReducedMotion()) return;
    gsap.registerPlugin(ScrollTrigger);

    const intro = gsap.timeline({
      scrollTrigger: { trigger: "#commands", start: "top 70%", end: "top 20%", scrub: true },
    });
    intro.fromTo("[data-commands-head]", { opacity: 0, y: 20 }, { opacity: 1, y: 0 });

    // Each takoyaki falls onto the plate, bounces, and settles for good.
    const fall = gsap.timeline({
      scrollTrigger: {
        trigger: "#commands",
        start: "top 55%",
        toggleActions: "play none none none",
      },
    });

    gsap.utils.toArray<HTMLElement>("[data-ball]", scope.current).forEach((ball, index) => {
      const at = index * 0.14;
      const spin = (index % 2 === 0 ? 1 : -1) * (8 + index * 2);

      // Until it lands, a ball waits unseen over the features section, where it
      // must not catch the taps and hovers meant for that section's own balls.
      gsap.set(ball, { pointerEvents: "none" });
      fall
        .fromTo(
          ball,
          { y: -window.innerHeight * 1.1, opacity: 0, rotation: spin * 3 },
          { opacity: 1, duration: 0.08 },
          at,
        )
        // Gravity: accelerating drop onto the plate.
        .to(ball, { y: 0, duration: 1.05, ease: "power1.in" }, at)
        .set(ball, { pointerEvents: "auto" }, at + 1.05)
        // Impact: the ball squashes and hops.
        .to(ball, { scaleY: 0.76, scaleX: 1.18, duration: 0.09, ease: "power2.out" }, at + 1.05)
        .to(ball, { y: -46, duration: 0.24, ease: "power2.out" }, at + 1.09)
        // Settle: it bounces a couple of times, then comes to rest.
        .to(ball, { y: 0, duration: 0.85, ease: "bounce.out" }, at + 1.33)
        .to(ball, { scaleY: 1, scaleX: 1, duration: 0.45, ease: "elastic.out(1, 0.4)" }, at + 1.14)
        .to(ball, { rotation: spin, duration: 0.9, ease: "elastic.out(1, 0.35)" }, at + 1.14);
    });

    // The bill unrolls downward like a letter, then floats.
    gsap.fromTo(
      "[data-receipt]",
      { clipPath: "inset(0% 0% 100% 0%)" },
      {
        clipPath: "inset(0% 0% 0% 0%)",
        ease: "none",
        scrollTrigger: { trigger: "[data-bill]", start: "top 85%", end: "top 15%", scrub: 1 },
      },
    );
    gsap.fromTo(
      "[data-receipt-roll]",
      { top: "0%" },
      {
        top: "100%",
        ease: "none",
        scrollTrigger: { trigger: "[data-bill]", start: "top 85%", end: "top 15%", scrub: 1 },
      },
    );
    gsap.to("[data-receipt-float]", {
      y: -8,
      rotate: 0.5,
      duration: 3.6,
      ease: "sine.inOut",
      yoyo: true,
      repeat: -1,
      delay: 0.4,
    });
    gsap.to("[data-receipt-shadow]", {
      scaleX: 1.08,
      opacity: 0.34,
      duration: 3.6,
      ease: "sine.inOut",
      yoyo: true,
      repeat: -1,
      delay: 0.4,
    });
  }, { scope });

  return (
    <div ref={scope}>
      <section id="commands" className="stage stage--tray">
        <div className="stage__sticky" ref={stageRef}>
          <div className="stage__head" data-commands-head>
            <p className="stage__eyebrow">Commands</p>
            <h2 className="stage__title">Pick a takoyaki for its command</h2>
          </div>

          {/* The chopstick hand rides above the plate, following the cursor. */}
          <Chopsticks
            stageRef={stageRef}
            ballEl={active != null ? (ballsRef.current[active] ?? null) : null}
          />

          <div className="stage-plate-wrap">
            <div className="plate-scene">
              <Plate className="plate-scene__back" />
              <div className="plate-scene__balls">
                {commands.map((item, index) => renderBall(item, index))}
              </div>
            </div>
          </div>

          <DetailDock
            detail={
              active != null
                ? { title: commands[active].command, desc: commands[active].note }
                : null
            }
            hint="Tap a takoyaki to see its command."
          />
        </div>
      </section>

      <section id="setup" className="bill" data-bill>
        <div className="bill__sticky">
          <div className="bill__shadow" data-receipt-shadow aria-hidden="true" />
          <BillPaper />
          <div className="bill__stage" data-receipt-float>
            <div className="receipt" data-receipt>
              <h2 className="receipt__thanks">{billCopy.title}</h2>
              <p className="receipt__lead">{billCopy.lead}</p>
              <p className="receipt__note">{billCopy.note}</p>

              <div className="receipt__steps">
                {setupSteps.map((step) => (
                  <div className="receipt__step" key={step.num}>
                    <span className="receipt__num">{Number(step.num)}</span>
                    <div>
                      <h3>{step.title}</h3>
                      <p>{step.body}</p>
                    </div>
                  </div>
                ))}
              </div>

              <div className="receipt__divider" aria-hidden="true" />

              <p className="receipt__brand">{billCopy.brand}</p>
              <p className="receipt__estd">{billCopy.estd}</p>
              <p className="receipt__tag">{billCopy.tag}</p>
              <span className="receipt__seal" aria-hidden="true">たこやき</span>
            </div>

            <ScrollRod className="scroll-rod--top" cord />
            <span className="scroll-rod__track" data-receipt-roll>
              <ScrollRod className="scroll-rod--bottom" />
            </span>
          </div>
        </div>
      </section>
    </div>
  );
}
