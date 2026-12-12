import { useEffect, useRef, useState } from "react";
import { activeSection } from "./cost";

/** How far under the top of the window a section counts as reached: the bar's height and a little more. */
const LINE = 80;

export interface Section {
  id: string;
  label: string;
  count?: string;
}

/** What the page holds, stuck to the top while scrolling. Buttons, not links: the address's hash is the page's route. */
export const SectionBar = ({ sections }: { sections: Section[] }) => {
  const [active, setActive] = useState(0);
  const bar = useRef<HTMLElement>(null);

  useEffect(() => {
    const read = () => setActive(activeSection(sections.map(({ id }) => document.getElementById(id)?.getBoundingClientRect().top ?? Infinity), LINE));
    read();
    window.addEventListener("scroll", read, { passive: true });
    window.addEventListener("resize", read);
    return () => {
      window.removeEventListener("scroll", read);
      window.removeEventListener("resize", read);
    };
  }, [sections]);

  // On a narrow screen the bar scrolls sideways; keep the current name in the middle of it.
  useEffect(() => {
    const tab = bar.current?.children[active] as HTMLElement | undefined;
    if (bar.current && tab) bar.current.scrollLeft = tab.offsetLeft - (bar.current.clientWidth - tab.clientWidth) / 2;
  }, [active]);

  return (
    <nav ref={bar} className="sections" aria-label="On this page">
      {sections.map((section, index) => (
        <button
          key={section.id}
          type="button"
          aria-current={index === active ? "true" : undefined}
          onClick={() => document.getElementById(section.id)?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" })}
        >
          {section.label}
          {section.count && <span className="count">{section.count}</span>}
        </button>
      ))}
    </nav>
  );
};
