import { KeyboardEvent, ReactNode, useEffect, useId, useRef, useState } from "react";
import { dollars } from "../cost/cost";
import type { Setting } from "../shared/allowance";
import { Icon } from "../shared/Icon";
import { chosenOf, groupsOf, Offers, providerLabel } from "./models";

/** A model's dollars in words: nothing when no run tells them yet. */
export const costWords = (cost: number | null | undefined) => (cost === undefined ? "no known price" : cost === null ? "" : `about ${dollars(cost)}`);

interface Props {
  /** What the model is for, as read out: "Coding model". */
  label: string;
  /** What is shown above it: its name and cost. */
  heading: ReactNode;
  /** The chosen model; "" is the first row, `none`. */
  value: string;
  /** The choice of no model of its own, such as "Same as the main model". */
  none?: string;
  offers: Offers;
  providers: Setting["providers"];
  /** What a usual run, or this step of it, costs on a model. */
  costOf: (id: string) => number | null | undefined;
  disabled?: boolean;
  onPick: (id: string) => void;
}

/** Puts the list over the page at its button, on the side with room, and never narrower than a name with its cost. */
const place = (list: HTMLElement, button: HTMLElement) => {
  const at = button.getBoundingClientRect();
  const gap = 4, edge = 8;
  const [page, screen] = [document.documentElement.clientWidth, window.innerHeight];
  const below = screen - at.bottom - gap - edge, above = at.top - gap - edge;
  const up = below < 320 && above > below;
  const width = Math.min(Math.max(at.width, 300), page - 2 * edge);
  Object.assign(list.style, {
    width: `${width}px`,
    left: `${Math.max(edge, Math.min(at.left, page - edge - width))}px`,
    top: up ? "auto" : `${at.bottom + gap}px`,
    bottom: up ? `${screen - at.top + gap}px` : "auto",
    maxHeight: `${Math.min(460, Math.max(up ? above : below, 160))}px`,
  });
};

/** One list of every provider's models: by provider, to search, those with a known price first. Opens over the page, as a select does. */
export const ModelPicker = ({ label, heading, value, none, offers, providers, costOf, disabled, onPick }: Props) => {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [all, setAll] = useState<string[]>([]);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const groups = open ? groupsOf(offers, value, providers, query) : [];
  const chosen = chosenOf(value);

  useEffect(() => {
    if (!open) return setQuery("");
    const follow = () => list.current && button.current && place(list.current, button.current);
    window.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    // The page may lay itself out anew only after the window's own event.
    const sized = new ResizeObserver(follow);
    sized.observe(button.current!);
    return () => {
      sized.disconnect();
      window.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", follow);
    };
  }, [open]);

  const pick = (id: string) => {
    onPick(id);
    list.current?.hidePopover();
    button.current?.focus({ preventScroll: true });
  };
  const keys = (event: KeyboardEvent) => {
    // A search box keeps Escape to empty itself.
    if (event.key === "Escape") {
      event.preventDefault();
      list.current?.hidePopover();
      button.current?.focus({ preventScroll: true });
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const stops = [...list.current!.querySelectorAll<HTMLElement>("input, button")];
    stops[stops.indexOf(document.activeElement as HTMLElement) + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
  };
  const row = (id: string, name: string) => (
    <button key={id} type="button" className="row" aria-pressed={id === value} onClick={() => pick(id)}>
      <span>{name}</span>
      {id && <span className="sub">{costWords(costOf(id))}</span>}
    </button>
  );

  return (
    <div className="modelpicker">
      <span className="split">{heading}</span>
      <button ref={button} type="button" className="now" disabled={disabled} popoverTarget={listId} aria-expanded={open} aria-label={`${label}: ${chosen?.model ?? none}`}>
        <span>{chosen ? <>{chosen.model} <span className="muted">{providerLabel(providers, chosen.provider)}</span></> : none}</span>
        <Icon name="chevron" size={15} />
      </button>
      {/* The browser closes it on a click outside, and when another one opens. */}
      <div
        ref={list}
        id={listId}
        popover="auto"
        className="list"
        onKeyDown={keys}
        onBeforeToggle={(event) => {
          if (event.newState === "open") place(event.currentTarget, button.current!);
          setOpen(event.newState === "open");
        }}
        // Only now it is on the screen and can take the focus. On a phone the keyboard would cover it.
        onToggle={(event) => event.newState === "open" && window.matchMedia("(pointer: fine)").matches && search.current?.focus({ preventScroll: true })}
      >
        {open && (
          <>
            {/* Enter would send the form around it. */}
            <input ref={search} type="search" aria-label={`Search the list of ${label}`} placeholder="Search models" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => event.key === "Enter" && event.preventDefault()} />
            <div className="rows">
              {none && !query.trim() && row("", none)}
              {groups.map(({ provider, name, count, first, rest }) => (
                <div key={provider} role="group" aria-label={name}>
                  <div className="split"><strong>{name}</strong><span className="sub">{count === 1 ? "1 model" : `${count} models`}</span></div>
                  {first.map((id) => row(id, chosenOf(id)!.model))}
                  {rest.length > 0 && (
                    <button type="button" className="textlink" aria-expanded={all.includes(provider)} onClick={() => setAll(all.includes(provider) ? all.filter((key) => key !== provider) : [...all, provider])}>
                      {all.includes(provider) ? "Hide those without a known price" : `Show ${rest.length} more without a known price`}
                    </button>
                  )}
                  {all.includes(provider) && rest.map((id) => row(id, chosenOf(id)!.model))}
                </div>
              ))}
              {!groups.length && <p role="status" className="muted">No model has this in its name.</p>}
            </div>
          </>
        )}
      </div>
    </div>
  );
};
