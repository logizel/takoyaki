"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { prefersReducedMotion } from "@/lib/motion";

const PaperBill = dynamic(() => import("./scene/PaperBill"), { ssr: false });

/** Below this the whole sheet can only fit by shrinking its print past reading size. */
const ROOM_FOR_SHEET = "(min-width: 901px) and (min-height: 700px)";

/** Mounts the 3D paper bill when it fits and WebGL works; otherwise the flat receipt shows. */
export default function BillPaper() {
  const [enabled, setEnabled] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (prefersReducedMotion()) return;
    let webglOk = false;
    try {
      const canvas = document.createElement("canvas");
      webglOk = Boolean(canvas.getContext("webgl2") || canvas.getContext("webgl"));
    } catch {
      webglOk = false;
    }
    if (!webglOk) return;

    const room = window.matchMedia(ROOM_FOR_SHEET);
    const update = () => {
      setEnabled(room.matches);
      if (!room.matches) setReady(false);
    };
    update();
    room.addEventListener("change", update);
    return () => room.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (!ready) return;
    // The two versions differ in height, so scroll positions need remeasuring.
    document.documentElement.classList.add("paper3d");
    ScrollTrigger.refresh();
    return () => {
      document.documentElement.classList.remove("paper3d");
      ScrollTrigger.refresh();
    };
  }, [ready]);

  if (!enabled) return null;
  return (
    <div className="bill__canvas" aria-hidden="true">
      <PaperBill onReady={() => setReady(true)} />
    </div>
  );
}
