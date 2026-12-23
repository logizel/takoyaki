"use client";

import { useEffect, useState } from "react";
import Image from "next/image";
import { usePathname } from "next/navigation";

const links = [
  { id: "features", label: "features" },
  { id: "commands", label: "commands" },
  { id: "setup", label: "setup" },
  { id: "status", label: "status", href: "/status" },
];

/** Every section counts, so a link never stays lit over a section it doesn't name. */
const sectionIds = ["home", "about", "features", "commands", "setup"];

export default function Nav() {
  const onStatusPage = usePathname() === "/status";
  const [section, setSection] = useState("home");
  const active = onStatusPage ? "status" : section;
  const [stuck, setStuck] = useState(false);

  useEffect(() => {
    // The current section is the last one whose top has passed mid-screen. An
    // observer misses changes when scrolling back across a section boundary.
    const onScroll = () => {
      setStuck(window.scrollY > 8);
      const middle = window.innerHeight / 2;
      let current = sectionIds[0];
      sectionIds.forEach((id) => {
        const top = document.getElementById(id)?.getBoundingClientRect().top ?? Infinity;
        if (top <= middle) current = id;
      });
      setSection(current);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <header className={`site-header${stuck ? " is-stuck" : ""}`}>
      <a className="brand" href="/#home" aria-label="Takoyaki home">
        <Image
          className="brand__art"
          src="/icons/icon-192.png"
          alt=""
          width={192}
          height={192}
          sizes="60px"
          priority
        />
      </a>

      <nav className="topnav" aria-label="Main">
        {links.map((link) => (
          <a
            key={link.id}
            href={link.href ?? `/#${link.id}`}
            className={active === link.id ? "is-active" : undefined}
            aria-current={active === link.id ? "true" : undefined}
          >
            <span>{link.label}</span>
          </a>
        ))}
      </nav>
    </header>
  );
}
