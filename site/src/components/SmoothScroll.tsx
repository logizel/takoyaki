"use client";

import { useEffect } from "react";
import Lenis from "lenis";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";

declare global {
  interface Window {
    __lenis?: Lenis;
  }
}

/**
 * One Lenis instance drives the whole site, wired into a single GSAP ticker
 * so smooth scrolling and every ScrollTrigger share one clock.
 */
export default function SmoothScroll() {
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    gsap.registerPlugin(ScrollTrigger);

    const lenis = new Lenis({
      duration: 1.1,
      smoothWheel: true,
      syncTouch: true,
      touchMultiplier: 1.4,
      wheelMultiplier: 1,
      easing: (t: number) => Math.min(1, 1.001 - Math.pow(2, -10 * t)),
    });
    window.__lenis = lenis;

    const update = () => ScrollTrigger.update();
    lenis.on("scroll", update);

    const tick = (time: number) => lenis.raf(time * 1000);
    gsap.ticker.add(tick);
    gsap.ticker.lagSmoothing(0);

    // Scroll-driven sections are only fully drawn at their end, so they ask to
    // be landed on there (`--land: end` in globals.css).
    const land = (target: HTMLElement, options: { duration?: number; immediate?: boolean }) => {
      const offset = getComputedStyle(target).getPropertyValue("--land").trim() === "end"
        ? Math.max(0, target.offsetHeight - window.innerHeight)
        : 0;
      lenis.scrollTo(target, { offset, ...options });
    };

    // Links to a section of this page ride the same smooth scroll.
    const onClick = (event: MouseEvent) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey) return;
      const anchor = (event.target as HTMLElement).closest<HTMLAnchorElement>('a[href*="#"]:not(.skip-link)');
      if (!anchor?.hash || anchor.pathname !== window.location.pathname) return;
      const target = document.getElementById(anchor.hash.slice(1));
      if (!target) return;
      event.preventDefault();
      land(target, { duration: 1.3 });
    };
    document.addEventListener("click", onClick);

    // Keep pinned/scrubbed sections correct once fonts and media settle.
    const refresh = () => ScrollTrigger.refresh();
    window.addEventListener("load", refresh);

    // Arriving from another page at a section: the browser only knows its top.
    // The section can still grow (the 3D scroll loads late), so land again each
    // time it does, until the visitor takes over.
    const arrival = document.getElementById(window.location.hash.slice(1));
    const arriving = new ResizeObserver(() => {
      if (!arrival) return;
      refresh();
      land(arrival, { immediate: true });
    });
    if (arrival) arriving.observe(arrival);
    const takeovers = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    const takeOver = () => arriving.disconnect();
    takeovers.forEach((type) => window.addEventListener(type, takeOver, { passive: true, once: true }));
    const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
    fonts?.ready?.then(refresh).catch(() => undefined);

    return () => {
      arriving.disconnect();
      takeovers.forEach((type) => window.removeEventListener(type, takeOver));
      document.removeEventListener("click", onClick);
      window.removeEventListener("load", refresh);
      lenis.off("scroll", update);
      gsap.ticker.remove(tick);
      lenis.destroy();
      delete window.__lenis;
    };
  }, []);

  return null;
}
