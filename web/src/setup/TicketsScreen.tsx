import { FormEvent, useEffect, useState } from "react";
import { send, useRead } from "../shared/api";

/** GET /api/setup/tickets: what can be chosen and what is already picking tickets up. */
interface Tickets {
  repositories: Array<{ id: string; name: string; hasModel: boolean }>;
  sources: Array<{ type: string; name: string }>;
  connected: Array<{ id: string; source: string; repositoryId: string; details: Array<{ label: string; value: string }>; error: string | null }>;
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
  reload?: boolean;
}

type Values = Record<string, string | string[]>;
type Form = { fields: Field[]; more: boolean; people?: Array<{ value: string; label: string }> };

/** Type a part of a name, pick from the matches: only listed people can be chosen. */
const People = ({ people, chosen, onChange }: { people: NonNullable<Form["people"]>; chosen: string[]; onChange: (chosen: string[]) => void }) => {
  const [typed, setTyped] = useState("");
  const wanted = typed.trim().replace(/^@/, "").toLowerCase();
  const matches = wanted ? people.filter((person) => !chosen.includes(person.value) && `${person.label} ${person.value}`.toLowerCase().includes(wanted)) : [];
  return (
    <>
      <input type="text" aria-label="Search people" placeholder="Type a name" autoComplete="off" value={typed} onChange={(event) => setTyped(event.target.value)} />
      <div className="choices">
        {matches.map((person) => (
          <button type="button" key={person.value} className="action" onClick={() => { onChange([...chosen, person.value]); setTyped(""); }}>
            {person.label === person.value ? `@${person.value}` : `${person.label} (@${person.value})`}
          </button>
        ))}
        {chosen.map((name) => (
          <button type="button" key={name} className="action primary" aria-label={`Remove ${name}`} onClick={() => onChange(chosen.filter((other) => other !== name))}>
            @{name} ×
          </button>
        ))}
      </div>
      {wanted && !matches.length && <p className="muted">No one else who can be chosen matches.</p>}
    </>
  );
};

/** `only`: the repository whose settings were asked for. */
export const TicketsScreen = ({ only }: { only?: string }) => {
  const [version, setVersion] = useState(0);
  const [source, setSource] = useState("");
  const [repository, setRepository] = useState(only ?? "");
  const [values, setValues] = useState<Values>({});
  const [form, setForm] = useState<Form>();
  const [approvers, setApprovers] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  // How many tickets the answers on screen match; saving needs it, so any change asks again.
  const [found, setFound] = useState<number>();
  const [removing, setRemoving] = useState("");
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
  const ask = (answers: Values) => attempt(async () => setForm(await send<Form>("/api/setup/tickets/fields", { source, repositoryId, values: answers })));

  useEffect(() => {
    setValues({});
    setForm(undefined);
    setApprovers("");
    setFound(undefined);
    if (source && repositoryId) ask({});
  }, [source, repositoryId]);

  const answer = (field: Field, value: string | string[]) => {
    const next = { ...values, [field.key]: value };
    setFound(undefined);
    // What came after a changed choice belonged to the old one.
    if (field.reload) for (const later of form?.fields.slice(form.fields.indexOf(field) + 1) ?? []) delete next[later.key];
    setValues(next);
    if (field.reload) {
      setApprovers("");
      ask(next);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (form?.more) return void ask(values);
    const answers = { source, repositoryId, values, approvers };
    attempt(async () => {
      if (found === undefined) return setFound((await send<{ waiting: number }>("/api/setup/tickets/check", answers)).waiting);
      await send("/api/setup/tickets", { ...answers, confirmed: String(found) }).finally(() => setFound(undefined));
      setSaved(true);
      setSource("");
      setVersion((current) => current + 1);
    });
  };
  const remove = (id: string) =>
    attempt(async () => {
      await send("/api/setup/tickets/remove", { id });
      setRemoving("");
      setVersion((current) => current + 1);
    });
  const filled = form?.fields.every((field) => values[field.key]?.length);

  return (
    <main className="narrow">
      <p className="crumbs"><a href="#/setup">← Setup</a></p>
      <h1>Choose where tickets come from</h1>
      <p className="muted">Tickwright reads your tracker and plans the tickets that carry your label.</p>
      {(error || read.error) && <p role="alert" className="notice danger">{error || read.error}</p>}
      {!data && !read.error && <p className="muted">Reading…</p>}
      {data && !data.repositories.length && <p className="notice">Connect a repository first: <a href="#/setup/github">Connect GitHub</a>.</p>}

      {saved && <p role="status" className="notice">Saved.</p>}

      {data && data.repositories.length > 0 && (
        <form className="card form" onSubmit={submit}>
          <h2>Add a ticket source</h2>
          <div className="choices" role="group" aria-label="Ticket source">
            {data.sources.map((item) => (
              <button type="button" key={item.type} className={source === item.type ? "action primary" : "action"} aria-pressed={source === item.type} onClick={() => { setSource(item.type); setSaved(false); }}>
                {item.name}
              </button>
            ))}
          </div>
          {source && selected && !selected.hasModel && <p className="notice">This repository has no model yet: <a href="#/setup/model">Add a model</a>.</p>}
          {source && (
            <label>
              Changes are made in
              <select value={repositoryId} onChange={(event) => setRepository(event.target.value)}>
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
                    <select value={(values[field.key] as string) ?? ""} onChange={(event) => answer(field, event.target.value)}>
                      <option value="">Choose…</option>
                      {field.options?.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                  ) : (
                    <input type={field.kind === "secret" ? "password" : "text"} autoComplete="off" value={(values[field.key] as string) ?? ""} onChange={(event) => answer(field, event.target.value)} />
                  )}
                </label>
              )}
              {field.help && <p className="muted">{field.help}</p>}
              {field.link && <a href={field.link.url} target="_blank" rel="noreferrer">{field.link.label}</a>}
            </div>
          ))}
          {form && !form.more && (
            <div className="field">
              <strong>Who can approve by replying on the ticket</strong>
              {form.people ? (
                <People people={form.people} chosen={approvers ? approvers.split(",") : []} onChange={(chosen) => { setApprovers(chosen.join(",")); setFound(undefined); }} />
              ) : (
                <input type="text" aria-label="Who can approve by replying on the ticket" placeholder="User names, separated by commas" value={approvers} onChange={(event) => { setApprovers(event.target.value); setFound(undefined); }} />
              )}
              <p className="muted">They reply /approve, /reject or write feedback. Leave empty to approve on this page only.</p>
            </div>
          )}
          {found !== undefined && (
            <p role="status" className="notice">
              <strong>{found} {found === 1 ? "ticket carries" : "tickets carry"} this label now.</strong> Confirming picks them up and plans them with your model, which costs money and can comment on each ticket.
            </p>
          )}
          {form && (
            <button type="submit" className="action primary" disabled={busy || (!form.more && (!filled || !selected?.hasModel))}>
              {form.more ? "Continue" : found === undefined ? "Check" : "Confirm and save"}
            </button>
          )}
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
                    <button type="button" className="action" onClick={() => setRemoving(item.id)}>Remove</button>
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
