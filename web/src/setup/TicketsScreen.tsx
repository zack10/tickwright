import { FormEvent, useRef, useState } from "react";
import { send, useRead } from "../shared/api";
import { canContinue, snapshot } from "./answers";
import { posted } from "./connect";
import { Needed } from "./Needed";
import { People, Person } from "./People";

/** Tickets this tracker brought to the repository, by where each one's newest run stands. */
type Counts = Record<"tickets" | "merged" | "open" | "inProgress" | "notMerged", number>;
const COUNTS: Array<[keyof Counts, string]> = [["tickets", "Tickets worked on"], ["merged", "Merged"], ["open", "Pull request open"], ["inProgress", "In progress"], ["notMerged", "No merged change"]];

/** GET /api/setup/tickets: what can be chosen and what is already picking tickets up. */
interface Tickets {
  repositories: Array<{ id: string; name: string; hasModel: boolean }>;
  sources: Array<{ type: string; name: string }>;
  /** The kinds of task a label can mark. */
  taskTypes: string[];
  connected: Array<{ id: string; source: string; repositoryId: string; details: Array<{ label: string; value: string }>; counts?: Counts; error: string | null }>;
  waiting?: number;
}

/** One question the tracker asks; the page knows the kinds, not the tracker. */
interface Field {
  key: string;
  label: string;
  kind: "text" | "secret" | "select" | "many";
  options?: Array<{ value: string; label: string }>;
  help?: string;
  link?: { label: string; url: string };
  /** A popup that posts this field's answer back from its own origin; `{origin}` is this page's address. */
  connect?: { label: string; url: string };
  reload?: boolean;
}

type Values = Record<string, string | string[]>;
type Form = { fields: Field[]; more: boolean; people?: Person[] };

/** `only`: the repository whose settings were asked for. */
export const TicketsScreen = ({ only }: { only?: string }) => {
  const [version, setVersion] = useState(0);
  const [source, setSource] = useState("");
  const [repository, setRepository] = useState(only ?? "");
  const [values, setValues] = useState<Values>({});
  const [form, setForm] = useState<Form>();
  const [approvers, setApprovers] = useState("");
  // Each task type's labels, separated by commas.
  const [taskTypes, setTaskTypes] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  // How many tickets the answers on screen match; saving needs it, so any change asks again.
  const [found, setFound] = useState<number>();
  const [removing, setRemoving] = useState("");
  const [editing, setEditing] = useState("");
  // The checked change keeps the saved board and label: its tickets are already being picked up.
  const [same, setSame] = useState(false);
  // The answers the form on screen was asked with.
  const [asked, setAsked] = useState<Values>({});
  // A secret typed since then: the tracker may offer more with it (Connect needs the key), so ask again first.
  const retyped = form?.fields.some((field) => field.kind === "secret" && (values[field.key] ?? "") !== (asked[field.key] ?? ""));
  const more = Boolean(form?.more || retyped);
  // What Change loaded: saving the same answers again would change nothing.
  const [loaded, setLoaded] = useState("");
  const unchanged = Boolean(editing && loaded === snapshot(values, approvers, taskTypes));
  const top = useRef<HTMLFormElement>(null);
  const read = useRead<Tickets>("/api/setup/tickets", null, version);
  const data = read.data;
  const repositoryId = repository || data?.repositories[0]?.id || "";
  const selected = data?.repositories.find((item) => item.id === repositoryId);
  const connected = data?.connected.filter((item) => !only || item.repositoryId === only) ?? [];
  // One card per repository, in the list's order; a source whose repository is gone is still shown, so it can be removed.
  const groups = [...(data?.repositories ?? []), { id: "", name: "Unknown repository" }]
    .map(({ id, name }) => ({ id, name, items: connected.filter((item) => (data?.repositories.some((known) => known.id === item.repositoryId) ? item.repositoryId : "") === id) }))
    .filter((group) => group.items.length);

  const attempt = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (failure) {
      setError((failure as Error).message);
    }
    setBusy(false);
  };
  // `replaces`: the saved source being changed; the server fills in the secrets the page never gets back.
  const ask = (answers: Values, to = { source, repositoryId, replaces: editing }) =>
    attempt(async () => {
      setForm(await send<Form>("/api/setup/tickets/fields", { source: to.source, repositoryId: to.repositoryId, values: answers, ...(to.replaces ? { replaces: to.replaces } : {}) }));
      setAsked(answers);
    });

  /** A fresh form for this tracker and repository; no source and the form closes. */
  const begin = (next: string, nextRepository: string) => {
    setSource(next);
    setRepository(nextRepository);
    setValues({});
    setForm(undefined);
    setApprovers("");
    setTaskTypes({});
    setFound(undefined);
    setEditing("");
    setSaved(false);
    setAsked({});
    if (next && nextRepository) ask({}, { source: next, repositoryId: nextRepository, replaces: "" });
  };

  /** Opens a saved source in the form, filled in with what it has now, except its secrets. */
  const change = (id: string) =>
    attempt(async () => {
      const current = await send<{ source: string; repositoryId: string; values: Values; approvers: string; taskTypes: Record<string, string>; form: Form }>("/api/setup/tickets/edit", { id });
      setSource(current.source);
      setRepository(current.repositoryId);
      setValues(current.values);
      setApprovers(current.approvers);
      setTaskTypes(current.taskTypes);
      setLoaded(snapshot(current.values, current.approvers, current.taskTypes));
      setForm(current.form);
      setAsked(current.values);
      setFound(undefined);
      setSaved(false);
      setEditing(id);
      top.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    });

  const answer = (field: Field, value: string | string[]) => {
    const next = { ...values, [field.key]: value };
    setFound(undefined);
    // What came after a changed choice belonged to the old one.
    if (field.reload) for (const later of form?.fields.slice(form.fields.indexOf(field) + 1) ?? []) delete next[later.key];
    setValues(next);
    if (field.reload) {
      setApprovers("");
      setTaskTypes({});
      ask(next);
    }
  };
  /** Opens the tracker's own consent page; the answer it posts back fills the field and the form goes on. */
  const connect = (field: Field, link: { label: string; url: string }) => {
    const from = new URL(link.url).origin;
    const popup = window.open(link.url.split("{origin}").join(encodeURIComponent(window.location.origin)), "connect", "popup,width=600,height=720");
    if (!popup) return setError("The browser blocked the popup. Allow popups for this page, or get a token yourself and paste it.");
    const receive = (event: MessageEvent) => {
      // Only the page that was opened can answer, never another tab or frame.
      if (event.origin !== from || event.source !== popup) return;
      window.removeEventListener("message", receive);
      popup.close();
      const { value, error: failed } = posted(event.data, field.key);
      if (!value) return setError(`${field.label}: ${failed}.`);
      const next = { ...values, [field.key]: value };
      setValues(next);
      setFound(undefined);
      ask(next);
    };
    window.addEventListener("message", receive);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (more) return void ask(values);
    const answers = { source, repositoryId, values, approvers, taskTypes, ...(editing ? { replaces: editing } : {}) };
    attempt(async () => {
      if (found === undefined) {
        const checked = await send<{ waiting: number; same: boolean }>("/api/setup/tickets/check", answers);
        setSame(checked.same);
        return setFound(checked.waiting);
      }
      await send("/api/setup/tickets", { ...answers, confirmed: String(found) }).finally(() => setFound(undefined));
      begin("", repositoryId);
      setSaved(true);
      setVersion((current) => current + 1);
    });
  };
  const remove = (id: string) =>
    attempt(async () => {
      await send("/api/setup/tickets/remove", { id });
      setRemoving("");
      setVersion((current) => current + 1);
    });
  // A saved secret is kept when left empty.
  const empty = form?.fields.filter((field) => !values[field.key]?.length && !(editing && field.kind === "secret")) ?? [];
  const filled = !empty.length;
  const waits = Boolean(form && more && !canContinue(form.fields, empty, values, asked));

  return (
    <main className="narrow">
      {/* One repository's settings belong to the Repositories page, every repository's to the setup steps. */}
      <p className="crumbs">{only ? <a href="#/repositories">← Repositories</a> : <a href="#/setup">← Setup</a>}</p>
      <h1>Choose where tickets come from</h1>
      <p className="muted">Tickwright reads your tracker and plans the tickets that carry your label.</p>
      {(error || read.error) && <p role="alert" className="notice danger">{error || read.error}</p>}
      {!data && !read.error && <p className="muted">Reading…</p>}
      {data && !data.repositories.length && <p className="notice">Connect a repository first: <a href="#/setup/github">Connect GitHub</a>.</p>}

      {saved && <p role="status" className="notice">Saved.</p>}

      {data && data.repositories.length > 0 && (
        <form ref={top} className="card form" onSubmit={submit}>
          <h2>{editing ? "Change a ticket source" : "Add a ticket source"}</h2>
          <div className="choices" role="group" aria-label="Ticket source">
            {data.sources.map((item) => (
              <button type="button" key={item.type} className={source === item.type ? "action primary" : "action"} aria-pressed={source === item.type} disabled={!!editing} onClick={() => begin(item.type, repositoryId)}>
                {item.name}
              </button>
            ))}
          </div>
          {source && selected && !selected.hasModel && <p className="notice">This repository has no model yet: <a href="#/setup/model">Add a model</a>.</p>}
          {source && (
            <label>
              Changes are made in
              <select value={repositoryId} disabled={!!editing} onChange={(event) => begin(source, event.target.value)}>
                {data.repositories.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
          )}
          {form?.fields.map((field) => (
            <div key={field.key} className="field">
              {field.kind === "many" ? (
                <fieldset>
                  <legend>{field.label}</legend>
                  {field.options?.map((option) => {
                    const picked = (values[field.key] as string[] | undefined) ?? [];
                    return (
                      <label key={option.value} className="pick">
                        <input type="checkbox" checked={picked.includes(option.value)} onChange={(event) => answer(field, event.target.checked ? [...picked, option.value] : picked.filter((value) => value !== option.value))} />
                        <span>{option.label}</span>
                      </label>
                    );
                  })}
                </fieldset>
              ) : (
                <label>
                  {field.label}
                  {field.kind === "select" ? (
                    <select aria-required="true" value={(values[field.key] as string) ?? ""} onChange={(event) => answer(field, event.target.value)}>
                      <option value="">Choose…</option>
                      {field.options?.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                  ) : (
                    <input type={field.kind === "secret" ? "password" : "text"} autoComplete="off" aria-required={!(editing && field.kind === "secret")} placeholder={editing && field.kind === "secret" ? "Saved. Type a new one to replace it" : undefined} value={(values[field.key] as string) ?? ""} onChange={(event) => answer(field, event.target.value)} />
                  )}
                </label>
              )}
              {field.connect && (
                <button type="button" className="action primary" disabled={busy} onClick={() => connect(field, field.connect!)}>
                  {field.connect.label}
                </button>
              )}
              {field.help && <p className="muted">{field.help.split("{origin}").join(window.location.origin)}</p>}
              {field.link && <a href={field.link.url} target="_blank" rel="noreferrer">{field.link.label}</a>}
            </div>
          ))}
          {form && !form.more && (
            <div className="field">
              <strong>Who can approve by replying on the ticket (optional)</strong>
              {form.people ? (
                <People people={form.people} chosen={approvers ? approvers.split(",") : []} onChange={(chosen) => { setApprovers(chosen.join(",")); setFound(undefined); }} />
              ) : (
                <input type="text" aria-label="Who can approve by replying on the ticket" placeholder="User names, separated by commas" value={approvers} onChange={(event) => { setApprovers(event.target.value); setFound(undefined); }} />
              )}
              <p className="muted">They reply /approve, /reject or write feedback. Leave empty to approve on this page only.</p>
            </div>
          )}
          {form && !form.more && (
            <fieldset className="field">
              <legend><strong>Labels that say what kind of task a ticket is (optional)</strong></legend>
              {data.taskTypes.map((type) => (
                <label key={type}>
                  {type[0].toUpperCase() + type.slice(1)}
                  <input type="text" placeholder="Labels, separated by commas" value={taskTypes[type] ?? ""} onChange={(event) => { setTaskTypes({ ...taskTypes, [type]: event.target.value }); setFound(undefined); }} />
                </label>
              ))}
              <p className="muted">A ticket with one of these labels is worked on as that kind of task. Without one, or with labels of two kinds, the plan proposes a kind for you to approve.</p>
            </fieldset>
          )}
          {found !== undefined && (
            <p role="status" className="notice">
              <strong>{found} {found === 1 ? "ticket carries" : "tickets carry"} this label now.</strong>{" "}
              {editing && same ? "They are already picked up; confirming keeps picking them up with the new settings." : "Confirming picks them up and plans them with your model, which costs money and can comment on each ticket."}
            </p>
          )}
          {(form || editing) && (
            <div className="choices">
              {form && (
                <button type="submit" className="action primary" disabled={busy || waits || (!more && (!filled || !selected?.hasModel || unchanged))}>
                  {more ? "Continue" : found === undefined ? "Check" : "Confirm and save"}
                </button>
              )}
              {editing && <button type="button" className="action" onClick={() => begin("", repositoryId)}>Cancel</button>}
            </div>
          )}
          {form && !more && unchanged && <p className="muted">Nothing is changed yet. Change a setting above, or Cancel.</p>}
          {waits && <Needed missing={empty.slice(0, 1).map((field) => field.label)} />}
          {form && !more && <Needed missing={[...empty.map((field) => field.label), ...(selected?.hasModel ? [] : ["a model for this repository"])]} />}
        </form>
      )}
      {!!connected.length && (
        <>
          <h2>Picking up tickets ({connected.length})</h2>
          {only && <p><a href="#/setup/tickets">Show every repository's</a></p>}
          {groups.map((group) => (
            <section key={group.id} className="card form repository">
              <h2>{group.name}</h2>
              {group.items.map((item) => (
                <div key={item.id} className="saved">
                  <strong>{item.source}</strong>
                  <dl>
                    {item.details.map((detail) => (
                      <div key={detail.label}>
                        <dt>{detail.label}</dt>
                        <dd>{detail.value}</dd>
                      </div>
                    ))}
                  </dl>
                  {item.counts && (
                    <>
                      <div className="stats even">
                        {COUNTS.map(([key, label]) => (
                          <div key={key} className="card stat">
                            <div className="k">{label}</div>
                            <div className="v">{item.counts![key]}</div>
                          </div>
                        ))}
                      </div>
                      {group.items.filter((other) => other.source === item.source).length > 1 && <p className="muted">These numbers cover all of this repository's {item.source} sources together.</p>}
                    </>
                  )}
                  {item.error && <p className="notice danger">{item.error}</p>}
                  {removing === item.id ? (
                    <>
                      <p>New tickets are no longer picked up. Runs already started continue, but replies on their tickets are no longer read: approve those on this page.</p>
                      <div className="choices">
                        <button type="button" className="action primary" disabled={busy} onClick={() => remove(item.id)}>Yes, remove</button>
                        <button type="button" className="action" onClick={() => setRemoving("")}>Keep it</button>
                      </div>
                    </>
                  ) : (
                    <div className="choices">
                      <button type="button" className="action" disabled={busy || editing === item.id} onClick={() => change(item.id)}>{editing === item.id ? "Changing above" : "Change"}</button>
                      <button type="button" className="action" onClick={() => setRemoving(item.id)}>Remove</button>
                    </div>
                  )}
                </div>
              ))}
            </section>
          ))}
        </>
      )}
    </main>
  );
};
