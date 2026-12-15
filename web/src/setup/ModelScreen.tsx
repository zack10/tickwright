import { FormEvent, useEffect, useState } from "react";
import { send, useRead } from "../shared/api";
import { Needed } from "./Needed";

/** GET /api/setup/model: the providers that can run the agent, and what is stored, without the key. */
interface Setting {
  providers: Array<{ key: string; label: string }>;
  provider: string | null;
  model: string | null;
  hasKey: boolean;
  otherProjects: number;
}

export const ModelScreen = () => {
  const { data: stored } = useRead<Setting>("/api/setup/model", null);
  const [provider, setProvider] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<string[]>();
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const usable = stored?.providers ?? [];
  const chosen = provider || stored?.provider || usable[0]?.key || "";

  // Another provider or key is another list of models.
  useEffect(() => setModels(undefined), [chosen, apiKey]);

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
  const check = () =>
    attempt(async () => {
      const { models: found } = await send<{ models: string[] }>("/api/setup/models", { provider: chosen, apiKey: apiKey || undefined });
      setModels(found);
      setModel(stored?.model && found.includes(stored.model) ? stored.model : (found[0] ?? ""));
    });
  const save = (event: FormEvent) => {
    event.preventDefault();
    attempt(async () => {
      await send("/api/setup/model", { provider: chosen, model, apiKey: apiKey || undefined });
      window.location.hash = "#/setup";
    });
  };
  const keyStored = stored?.hasKey && stored.provider === chosen;

  return (
    <main className="narrow">
      <p className="crumbs"><a href="#/setup">← Setup</a></p>
      <h1>Add a model</h1>
      <p className="muted">The key is stored encrypted on your server and never shown again.</p>
      {stored && stored.otherProjects > 0 && <p className="notice warn">This sets the model of the project "default". Your other projects keep their own.</p>}
      {error && <p role="alert" className="notice danger">{error}</p>}
      <form className="card form" onSubmit={save}>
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
