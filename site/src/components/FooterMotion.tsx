"use client";

import { useEffect } from "react";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { prefersReducedMotion } from "@/lib/motion";

/** The footer mark rises from the bottom into place. */
export default function FooterMotion() {
  useEffect(() => {
    if (prefersReducedMotion()) return;
    gsap.registerPlugin(ScrollTrigger);
    const context = gsap.context(() => {
      gsap.fromTo(
        "[data-footer-mark]",
        { yPercent: 60, opacity: 0 },
        {
          yPercent: 0,
          opacity: 1,
          ease: "power3.out",
          scrollTrigger: { trigger: ".site-footer", start: "top 95%", end: "bottom bottom", scrub: 1 },
        },
      );
    });
    return () => context.revert();
  }, []);

  return null;
}
