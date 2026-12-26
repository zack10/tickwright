import { FormEvent, useEffect, useState } from "react";
import { send, useRead } from "../shared/api";
import { Needed } from "./Needed";

/** GET /api/setup/model: the providers that can run the agent, and what is stored, without the key. */
interface Setting {
  providers: Array<{ key: string; label: string }>;
  /** Each project keeps its own model and key. */
  projects: Array<{ id: string; name: string; provider: string | null; model: string | null; hasKey: boolean }>;
}

export const ModelScreen = () => {
  const [saved, setSaved] = useState<Setting>();
  const { data: read } = useRead<Setting>("/api/setup/model", null);
  const setting = saved ?? read;
  const projects = setting?.projects ?? [];
  const [projectId, setProjectId] = useState("");
  const [done, setDone] = useState("");
  // With nothing chosen, the project the setup screens work in.
  const stored = projects.find((item) => item.id === projectId) ?? projects.find((item) => item.name === "default") ?? projects[0];
  const [provider, setProvider] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<string[]>();
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const usable = setting?.providers ?? [];
  const chosen = provider || stored?.provider || usable[0]?.key || "";

  // Another project, provider or key is another list of models.
  useEffect(() => setModels(undefined), [stored?.id, chosen, apiKey]);

  const pick = (id: string) => {
    setProjectId(id);
    // What was typed for one project must not be saved in another.
    setProvider("");
    setApiKey("");
    setDone("");
    setError("");
  };

  const attempt = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setDone("");
    try {
      await work();
    } catch (failure) {
      setError((failure as Error).message);
    }
    setBusy(false);
  };
  const check = () =>
    attempt(async () => {
      const { models: found } = await send<{ models: string[] }>("/api/setup/models", { projectId: stored?.id, provider: chosen, apiKey: apiKey || undefined });
      setModels(found);
      setModel(stored?.model && found.includes(stored.model) ? stored.model : (found[0] ?? ""));
    });
  const save = (event: FormEvent) => {
    event.preventDefault();
    attempt(async () => {
      const next = await send<Setting>("/api/setup/model", { projectId: stored?.id, provider: chosen, model, apiKey: apiKey || undefined });
      // The first model is a step of the setup; a later change stays here, to be read back or put back.
      if (!projects.some((item) => item.model)) return void (window.location.hash = "#/setup");
      setSaved(next);
      setApiKey("");
      setDone(`"${stored?.name}" now uses ${model}, from the next plan or change that starts.`);
    });
  };
  const keyStored = stored?.hasKey && stored.provider === chosen;

  return (
    <main className="narrow">
      <p className="crumbs"><a href="#/setup">← Setup</a></p>
      <h1>{projects.some((item) => item.model) ? "Change the model" : "Add a model"}</h1>
      <p className="muted">The key is stored encrypted on your server and never shown again.</p>
      {done && <p role="status" className="notice ok">{done}</p>}
      {error && <p role="alert" className="notice danger">{error}</p>}
      <form className="card form" onSubmit={save}>
        {projects.length > 1 && (
          <label>
            Project
            <select value={stored?.id} disabled={busy} onChange={(event) => pick(event.target.value)}>
              {projects.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} ({item.model ?? "no model yet"})
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Provider
          <select aria-required="true" value={chosen} onChange={(event) => setProvider(event.target.value)}>
            {usable.map((item) => (
              <option key={item.key} value={item.key}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          API key
          <input type="password" autoComplete="off" aria-required={!keyStored} value={apiKey} placeholder={keyStored ? "A key is stored. Leave empty to keep it." : ""} onChange={(event) => setApiKey(event.target.value)} />
        </label>
        <button type="button" className="action" disabled={busy || !chosen} onClick={check}>
          Check key
        </button>
        <Needed missing={chosen ? [] : ["a provider"]} />
        {models && (
          <label>
            Model
            <select aria-required="true" value={model} onChange={(event) => setModel(event.target.value)}>
              {models.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        )}
        <button type="submit" className="action primary" disabled={busy || !models || !model}>
          Save model
        </button>
        <Needed missing={!models ? ["the API key, checked with Check key"] : model ? [] : ["a model"]} />
      </form>
    </main>
  );
};
