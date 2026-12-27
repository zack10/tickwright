import { FormEvent, useEffect, useState } from "react";
import { compact, percent } from "../cost/cost";
import { send, useRead } from "../shared/api";
import { Needed } from "./Needed";

interface Project {
  /** Missing before the first model is saved on a new install, which makes the project. */
  id?: string;
  name: string;
  repositories: string[];
  provider: string | null;
  model: string | null;
  hasKey: boolean;
  tokensToday: number;
}

/** GET /api/setup/model: the providers that can run the agent, each project's model, without the keys, and the token limits. */
interface Setting {
  providers: Array<{ key: string; label: string }>;
  projects: Project[];
  limits: { run: number; day: number; usedToday: number; resetsAt: string };
}

/** The cells of the row being changed. A project with a key only picks a model; its provider and key open on request. */
const Editor = ({ project, providers, onSaved, onCancel }: { project: Project; providers: Setting["providers"]; onSaved: (next: Setting, model: string) => void; onCancel: () => void }) => {
  const [provider, setProvider] = useState(project.provider ?? providers[0]?.key ?? "");
  const [apiKey, setApiKey] = useState("");
  const [detailed, setDetailed] = useState(!project.model);
  const [models, setModels] = useState<string[]>();
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // A stored key that stopped working must be replaceable at once.
  const open = detailed || (!models && error !== "");
  const keyStored = project.hasKey && project.provider === provider;

  const unchanged = provider === project.provider && model === project.model && !apiKey;

  const attempt = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (failure) {
      setError((failure as Error).message);
    }
    setBusy(false);
  };
  const list = () =>
    attempt(async () => {
      const { models: found } = await send<{ models: string[] }>("/api/setup/models", { projectId: project.id, provider, apiKey: apiKey || undefined });
      setModels(found);
      setModel(project.model && found.includes(project.model) ? project.model : (found[0] ?? ""));
    });
  // A stored model has a key that worked: its list opens at once.
  useEffect(() => {
    if (project.model) list();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Another provider or key is another list of models.
  const changed = (set: (value: string) => void) => (value: string) => {
    set(value);
    setModels(undefined);
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (unchanged) return;
    attempt(async () => {
      const next = await send<Setting>("/api/setup/model", { projectId: project.id, provider, model, apiKey: apiKey || undefined });
      onSaved(next, model);
    });
  };

  return (
    <>
      <td className="wide" data-label="Model">
        <form id="model-form" className="form inrow" onSubmit={save}>
          {error && <p role="alert" className="notice danger">{error}</p>}
          {open ? (
            <>
              <label>
                Provider
                <select value={provider} disabled={busy} onChange={(event) => changed(setProvider)(event.target.value)}>
                  {providers.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}
                </select>
              </label>
              <label>
                API key
                <input type="password" autoComplete="off" disabled={busy} value={apiKey} placeholder={keyStored ? "A key is stored. Leave empty to keep it." : ""} onChange={(event) => changed(setApiKey)(event.target.value)} />
              </label>
              <span className="sub">Stored encrypted on your server and never shown again.</span>
              {!models && <button type="button" className="action" disabled={busy || !provider} onClick={list}>Check key</button>}
            </>
          ) : null}
          {models ? (
            <label>
              Model
              <select value={model} disabled={busy} autoFocus onChange={(event) => setModel(event.target.value)}>
                {models.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
            </label>
          ) : (
            busy && <p className="muted">Reading the models…</p>
          )}
          {!open && <button type="button" className="textlink" onClick={() => setDetailed(true)}>Change provider or key</button>}
          <Needed missing={busy ? [] : !models ? ["the API key, checked with Check key"] : model ? [] : ["a model"]} />
        </form>
      </td>
      <td data-label="Tokens today" className="n">{compact(project.tokensToday)}</td>
      <td className="wide">
        <span className="rowacts">
          <button type="button" className="action" disabled={busy} onClick={onCancel}>Cancel</button>
          <button type="submit" form="model-form" className="action primary" disabled={busy || !models || !model || unchanged}>Save</button>
        </span>
      </td>
    </>
  );
};

export const ModelScreen = () => {
  const { data: read, error } = useRead<Setting>("/api/setup/model", null);
  const [saved, setSaved] = useState<Setting>();
  const [editing, setEditing] = useState("");
  const [done, setDone] = useState("");
  const setting = saved ?? read;
  const projects: Project[] = setting?.projects.length ? setting.projects : [{ name: "default", repositories: [], provider: null, model: null, hasKey: false, tokensToday: 0 }];
  const first = !projects.some((project) => project.model);
  const limits = setting?.limits;

  return (
    <main className="narrow">
      <p className="crumbs"><a href="#/setup">← Setup</a></p>
      <h1>Models</h1>
      <p className="muted">Each project uses its own model to plan, write and review.</p>
      {error && <p role="alert" className="notice danger">{error}</p>}
      <div role="status">{done && <p className="notice ok">{done}</p>}</div>
      {!setting && !error && <p className="muted">Reading…</p>}
      {setting && (
        <div className="card runs">
          <div className="tablewrap">
            <table className="cards models">
              <thead>
                <tr>
                  <th>Project</th>
                  <th>Model</th>
                  <th className="n">Tokens today</th>
                  <th aria-label="Change" />
                </tr>
              </thead>
              <tbody>
                {projects.map((project) => (
                  <tr key={project.name + project.id}>
                    <td>
                      {project.name}
                      <div className="sub">{project.repositories.join(", ") || "No repository yet"}</div>
                    </td>
                    {editing === project.name + project.id ? (
                      <Editor
                        project={project}
                        providers={setting.providers}
                        onCancel={() => setEditing("")}
                        onSaved={(next, model) => {
                          // The first model is a step of the setup, which goes on.
                          if (first) return void (window.location.hash = "#/setup");
                          setSaved(next);
                          setEditing("");
                          setDone(`${project.name} now uses ${model}, from the next plan or change that starts.`);
                        }}
                      />
                    ) : (
                      <>
                        <td className="wide" data-label="Model">
                          {project.model ? (
                            <>
                              <strong>{project.model}</strong>
                              <div className="sub">{setting.providers.find((item) => item.key === project.provider)?.label ?? project.provider}, {project.hasKey ? "key stored" : "the server's key"}</div>
                            </>
                          ) : (
                            <>
                              <span className="chip warn">No model yet</span>
                              <div className="sub">Its tickets cannot start</div>
                            </>
                          )}
                        </td>
                        <td className="n" data-label="Tokens today">{compact(project.tokensToday)}</td>
                        <td>
                          <span className="rowacts">
                            <button type="button" className={project.model ? "action" : "action primary"} aria-label={`${project.model ? "Change" : "Choose"} the model of ${project.name}`} onClick={() => { setEditing(project.name + project.id); setDone(""); }}>
                              {project.model ? "Change" : "Choose a model"}
                            </button>
                          </span>
                        </td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {limits && (
        <section className="card limits" aria-labelledby="limits">
          <h2 id="limits">Token limits</h2>
          <p className="muted">For all projects together. They are set on the server.</p>
          <dl>
            <div>
              <dt>Today</dt>
              <dd>
                {limits.day > 0 ? `${compact(limits.usedToday)} of ${compact(limits.day)} (${percent(limits.usedToday / limits.day)})` : `${compact(limits.usedToday)}, no limit set`}
                {limits.day > 0 && <progress max={limits.day} value={limits.usedToday} aria-label="Tokens used today" />}
                {limits.day > 0 && <span className="sub">At the limit no new model call starts until {new Date(limits.resetsAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.</span>}
              </dd>
            </div>
            <div>
              <dt>Each run</dt>
              <dd>
                Up to {compact(limits.run)}
                <span className="sub">At the limit the run stops.</span>
              </dd>
            </div>
          </dl>
        </section>
      )}
    </main>
  );
};
