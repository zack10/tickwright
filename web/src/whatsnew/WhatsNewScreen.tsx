import { useState } from "react";
import { Change, parseChangelog, Release } from "./changelog";
import { Icon } from "../shared/Icon";

const RELEASES = parseChangelog(__CHANGELOG__);
const KINDS = ["All", "New", "Changed", "Fixed"];
const TONES: Record<string, string> = { New: "ok", Changed: "accent", Fixed: "warn", Security: "danger" };
const FIRST = 4;

const nameOf = (release: Release) => (release.version ? `v${release.version}` : "Not released yet");
const idOf = (release: Release) => `release-${release.version ?? "next"}`;

/** Changelog text: only `code` and **bold** are marked up there; a link shows its words. */
const Text = ({ text }: { text: string }) => (
  <>
    {text
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/\*\*/g, "")
      .split("`")
      .map((part, index) => (index % 2 ? <code key={index}>{part}</code> : part))}
  </>
);

const Entry = ({ change }: { change: Change }) => {
  const [open, setOpen] = useState(false);
  if (!change.detail)
    return (
      <p className="change">
        <Text text={change.title} />
      </p>
    );
  return (
    <div className="change">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>
          <Text text={change.title} />
        </span>
        <span className="fold">
          <Icon name="chevron" />
        </span>
      </button>
      {open && (
        <p className="muted">
          <Text text={change.detail} />
        </p>
      )}
    </div>
  );
};

const Group = ({ kind, changes }: Release["groups"][number]) => {
  const [all, setAll] = useState(false);
  return (
    <div className="kind">
      <h3>
        <span className={`chip ${TONES[kind] ?? ""}`}>{kind}</span>
        <span className="sub">{changes.length}</span>
      </h3>
      {(all ? changes : changes.slice(0, FIRST)).map((change) => (
        <Entry key={change.title} change={change} />
      ))}
      {changes.length > FIRST && (
        <button type="button" className="all" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${changes.length}`}
        </button>
      )}
    </div>
  );
};

export const WhatsNewScreen = () => {
  const [filter, setFilter] = useState(KINDS[0]);
  // The newest release (and what is not released yet) starts open; older ones are folded so the page stays short.
  const [opened, setOpened] = useState<string[]>(() => RELEASES.slice(0, RELEASES.findIndex((release) => release.version) + 1).map(idOf));
  const open = (id: string) => setOpened((ids) => (ids.includes(id) ? ids : [...ids, id]));
  // Buttons, not links: the address's # already says which screen this is.
  const jump = (id: string) => {
    open(id);
    document.getElementById(id)?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  };

  return (
    <main className="narrow whatsnew">
      <h1>What's new</h1>
      <p className="muted">Every release, newest first. Click a line for the detail.</p>
      <div className="filters" role="group" aria-label="Kind of change">
        {KINDS.map((kind) => (
          <button key={kind} type="button" aria-pressed={filter === kind} onClick={() => setFilter(kind)}>
            {kind}
          </button>
        ))}
      </div>
      <div className="releases">
        <nav aria-label="Versions">
          {RELEASES.map((release) => (
            <button key={idOf(release)} type="button" onClick={() => jump(idOf(release))}>
              <span className="strong">{nameOf(release)}</span>
              <span className="sub">{release.date}</span>
            </button>
          ))}
        </nav>
        <div>
          {RELEASES.map((release, index) => {
            const id = idOf(release);
            const groups = release.groups.filter((group) => filter === "All" || group.kind === filter);
            return (
              <section key={id} id={id} className="card">
                <h2>{nameOf(release)}</h2>
                <p className="muted">
                  {release.date && `${release.date} · `}
                  {release.total} {release.total === 1 ? "change" : "changes"}
                  {index === 0 && <span className="chip accent">You are on this</span>}
                </p>
                {release.intro.map((paragraph) => (
                  <p key={paragraph}>
                    <Text text={paragraph} />
                  </p>
                ))}
                {release.upgrade && (
                  <p className="notice warn">
                    <strong>Before upgrading:</strong> <Text text={release.upgrade} />
                  </p>
                )}
                {opened.includes(id) ? (
                  <>
                    {groups.map((group) => (
                      <Group key={group.kind} {...group} />
                    ))}
                    {!groups.length && <p className="muted">Nothing of this kind.</p>}
                  </>
                ) : (
                  <button type="button" className="all" onClick={() => open(id)}>
                    Show the changes
                  </button>
                )}
              </section>
            );
          })}
        </div>
      </div>
    </main>
  );
};
