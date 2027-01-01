import { ReactNode, useEffect, useRef, useState } from "react";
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
  /** Held by the form, as only one list is open at a time. */
  open: boolean;
  onOpen: (open: boolean) => void;
  onPick: (id: string) => void;
}

/** One list of every provider's models: by provider, to search, those with a known price first. */
export const ModelPicker = ({ label, heading, value, none, offers, providers, costOf, disabled, open, onOpen, onPick }: Props) => {
  const [query, setQuery] = useState("");
  const [all, setAll] = useState<string[]>([]);
  const button = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const groups = open ? groupsOf(offers, value, providers, query) : [];
  const chosen = chosenOf(value);

  useEffect(() => {
    if (!open) return setQuery("");
    // On a phone the keyboard would cover the list.
    if (window.matchMedia("(pointer: fine)").matches) search.current?.focus();
  }, [open]);

  const close = () => {
    onOpen(false);
    button.current?.focus();
  };
  const pick = (id: string) => {
    onPick(id);
    close();
  };
  const row = (id: string, name: string) => (
    <button key={id} type="button" className="row" aria-pressed={id === value} onClick={() => pick(id)}>
      <span>{name}</span>
      {id && <span className="sub">{costWords(costOf(id))}</span>}
    </button>
  );

  return (
    <div className="modelpicker" onKeyDown={(event) => { if (open && event.key === "Escape") { event.preventDefault(); close(); } }}>
      <span className="split">{heading}</span>
      <button ref={button} type="button" className="now" disabled={disabled} aria-expanded={open} aria-label={`${label}: ${chosen?.model ?? none}`} onClick={() => onOpen(!open)}>
        <span>{chosen ? <>{chosen.model} <span className="muted">{providerLabel(providers, chosen.provider)}</span></> : none}</span>
        <Icon name="chevron" size={15} />
      </button>
      {open && (
        <div className="list">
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
        </div>
      )}
    </div>
  );
};
