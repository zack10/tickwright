import { FormEvent, ReactNode, useEffect, useState } from "react";
import { compact, dollars } from "../cost/cost";
import { ALLOWANCE, ALLOWANCE_KIND, Project, Setting } from "../shared/allowance";
import { Allowance } from "../shared/AllowanceBar";
import { send, useRead } from "../shared/api";
import { chosenOf, draftOf, idOf, Offer, Offers, providerLabel, providersOf, runCost, STEP_NAMES, stepCost, STEPS } from "./models";
import { costWords, ModelPicker } from "./ModelPicker";
import { Needed } from "./Needed";
import { readLimit, shownLimit, sliderOf } from "./repositories";
import { SliderField } from "./SliderField";

interface FormProps {
  project: Project;
  setting: Setting;
  onSaved: (next: Setting, done: string) => void;
  onCancel: () => void;
}

/** One form at a time: whether it is sending, and what went wrong. */
const useAttempt = () => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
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
  return { busy, error, attempt };
};

const Buttons = ({ ready, onCancel, word = "Save" }: { ready: boolean; onCancel: () => void; word?: string }) => (
  <div className="choices">
    <button type="submit" className="action primary" disabled={!ready}>{word}</button>
    <button type="button" className="action" onClick={onCancel}>Cancel</button>
  </div>
);

const NameForm = ({ project, onSaved, onCancel }: FormProps) => {
  const [name, setName] = useState(project.name);
  const { busy, error, attempt } = useAttempt();
  const next = name.trim();
  const save = (event: FormEvent) => {
    event.preventDefault();
    attempt(async () => onSaved(await send<Setting>("/api/setup/project", { projectId: project.id, name: next }), `The project is now called ${next}.`));
  };
  return (
    <form className="form inrow" onSubmit={save}>
      {error && <p role="alert" className="notice danger">{error}</p>}
      <label>
        Name
        <input type="text" autoFocus maxLength={80} value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <p className="muted">Only the name changes. Its runs and tokens stay.</p>
      <Buttons ready={!busy && next !== "" && next !== project.name} onCancel={onCancel} />
    </form>
  );
};

const NewForm = ({ onSaved, onCancel }: Pick<FormProps, "onSaved" | "onCancel">) => {
  const [name, setName] = useState("");
  const { busy, error, attempt } = useAttempt();
  const next = name.trim();
  const save = (event: FormEvent) => {
    event.preventDefault();
    attempt(async () => onSaved(await send<Setting>("/api/setup/project/add", { name: next }), `${next} is created. Choose its model next.`));
  };
  return (
    <form className="card form" aria-label="New project" onSubmit={save}>
      <h2>New project</h2>
      {error && <p role="alert" className="notice danger">{error}</p>}
      <label>
        Name
        <input type="text" autoFocus maxLength={80} placeholder="For example: Website" value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <p className="muted">Next you choose its model and connect repositories.</p>
      <Buttons word="Create project" ready={!busy && next !== ""} onCancel={onCancel} />
    </form>
  );
};

/** Only an empty project gets here; the server refuses any other. */
const RemoveForm = ({ project, onSaved, onCancel }: FormProps) => {
  const { busy, error, attempt } = useAttempt();
  const remove = (event: FormEvent) => {
    event.preventDefault();
    attempt(async () => onSaved(await send<Setting>("/api/setup/project/remove", { projectId: project.id }), `${project.name} is deleted.`));
  };
  return (
    <form className="form inrow" aria-label={`Delete ${project.name}`} onSubmit={remove}>
      <h2>{project.name}</h2>
      {error && <p role="alert" className="notice danger">{error}</p>}
      <p>It has no repositories and no past runs. {project.keys.length ? "Its models and its stored keys are deleted with it." : project.model ? "Its model is deleted with it." : ""}</p>
      <div className="choices">
        <button type="submit" className="action primary" disabled={busy}>Yes, delete</button>
        <button type="button" className="action" autoFocus onClick={onCancel}>Keep it</button>
      </div>
    </form>
  );
};

/** The main model and, where it differs, one per step; a key for another provider opens on request. */
const ModelForm = ({ project, setting: { providers }, onSaved, onCancel }: FormProps) => {
  const stored = draftOf(project);
  const [draft, setDraft] = useState(stored);
  const [offers, setOffers] = useState<Offers>({});
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [keyOpen, setKeyOpen] = useState(!project.model);
  const [provider, setProvider] = useState(project.provider ?? providers[0]?.key ?? "");
  const [apiKey, setApiKey] = useState("");
  const [silent, setSilent] = useState<string[]>([]);
  const [added, setAdded] = useState("");
  /** Whose list of models is open. */
  const [listOpen, setListOpen] = useState("");
  const { busy, error, attempt } = useAttempt();
  const label = (key: string) => providerLabel(providers, key);
  const unchanged = JSON.stringify(draft) === JSON.stringify(stored) && !Object.keys(keys).length;
  const read = (key: string, typed?: string) => send<Offer>("/api/setup/models", { projectId: project.id, provider: key, apiKey: typed });

  // Stored keys worked before: their models are listed at once. One provider that does not answer must not hide the others.
  useEffect(() => {
    const known = providersOf(project);
    if (known.length)
      attempt(async () => {
        const answers = await Promise.all(known.map((key) => read(key).then((offer) => ({ key, offer }), () => ({ key, offer: null }))));
        setOffers(Object.fromEntries(answers.flatMap(({ key, offer }) => (offer ? [[key, offer]] : []))));
        const failed = answers.filter(({ offer }) => !offer).map(({ key }) => key);
        setSilent(failed);
        // A stored key that stopped working must be replaceable at once.
        if (failed.length) {
          setProvider(failed[0]);
          setKeyOpen(true);
        }
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const check = () =>
    attempt(async () => {
      const typed = apiKey.trim();
      const offer = await read(provider, typed || undefined);
      setOffers({ ...offers, [provider]: offer });
      if (typed) setKeys({ ...keys, [provider]: typed });
      if (!draft.main && offer.models[0]) setDraft({ ...draft, main: idOf({ provider, model: offer.models[0] }) });
      setSilent(silent.filter((key) => key !== provider));
      setAdded(`The models of ${label(provider)} are in the lists above.`);
      setApiKey("");
      setKeyOpen(false);
    });
  const save = (event: FormEvent) => {
    event.preventDefault();
    const steps = Object.fromEntries(STEPS.map((step) => [step, chosenOf(draft[step])]));
    attempt(async () =>
      onSaved(await send<Setting>("/api/setup/model", { projectId: project.id, ...chosenOf(draft.main), steps, keys }), `The models of ${project.name} are saved. They count from the next plan or change that starts.`),
    );
  };

  const total = runCost(offers, draft);
  const list = (name: keyof typeof draft) => ({
    value: draft[name], offers, providers, disabled: busy, open: listOpen === name,
    onOpen: (open: boolean) => setListOpen(open ? name : ""),
    onPick: (id: string) => setDraft({ ...draft, [name]: id }),
  });
  /** A whole run on one model; no price and not known yet are told apart by any one step. */
  const wholeRun = (id: string) => {
    const only = { main: id, plan: "", code: "", review: "" };
    return stepCost(offers, only, "code") === undefined ? undefined : runCost(offers, only);
  };

  return (
    <form className="form inrow" aria-label={`Models of ${project.name}`} onSubmit={save}>
      <strong>Models</strong>
      {error && <p role="alert" className="notice danger">{error}</p>}
      {silent.length > 0 && <p role="alert" className="notice warn">{silent.map(label).join(" and ")} did not list {silent.length > 1 ? "their" : "its"} models. Check the API key, or try again later.</p>}
      {draft.main && (
        <>
          <ModelPicker label="Main model" heading="Main model" costOf={wholeRun} {...list("main")} />
          <div className="preview" role="group" aria-label="A different model for one step">
            <div><strong>A different model for one step</strong><span className="sub">Leave a step as it is to use the main model.</span></div>
            <div className="stepgrid">
              {STEPS.map((step) => (
                <ModelPicker
                  key={step}
                  label={`${STEP_NAMES[step]} model`}
                  heading={<>{STEP_NAMES[step]} <span className="muted">{!busy && costWords(stepCost(offers, draft, step))}</span></>}
                  none="Same as the main model"
                  costOf={(id) => stepCost(offers, { ...draft, [step]: id }, step)}
                  {...list(step)}
                />
              ))}
            </div>
            {total !== null && <p className="split total"><span className="muted">A run like this project's last ones</span><strong>about {dollars(total)}</strong></p>}
          </div>
        </>
      )}
      <div role="status">{busy && !draft.main ? <p className="muted">Reading the models…</p> : added && <p className="muted">{added}</p>}</div>
      {keyOpen ? (
        <div className="preview">
          <label>
            Provider
            <select value={provider} disabled={busy} onChange={(event) => { setProvider(event.target.value); setApiKey(""); }}>
              {providers.map((item) => <option key={item.key} value={item.key}>{item.label}{project.keys.includes(item.key) ? " (key stored)" : ""}</option>)}
            </select>
          </label>
          <label>
            API key
            <input type="password" autoComplete="off" disabled={busy} value={apiKey} placeholder={project.keys.includes(provider) ? "A key is stored. Leave empty to keep it." : ""} onChange={(event) => setApiKey(event.target.value)} />
          </label>
          <span className="sub">Stored encrypted on your server and never shown again. Its models then appear in the lists.</span>
          <button type="button" className="action" disabled={busy || !provider} onClick={check}>Check key</button>
        </div>
      ) : (
        <button type="button" className="textlink" onClick={() => { setKeyOpen(true); setAdded(""); }}>Add another provider, or change a key</button>
      )}
      {draft.main && <p className="muted">New plans and new changes use these models.</p>}
      <Needed missing={busy ? [] : apiKey.trim() || !draft.main ? ["the API key, checked with Check key"] : []} />
      <Buttons ready={!busy && !!draft.main && !apiKey.trim() && !unchanged} onCancel={onCancel} />
    </form>
  );
};

const LimitForm = ({ project, setting, onSaved, onCancel }: FormProps) => {
  const own = project.monthlyTokens;
  const [monthly, setMonthly] = useState(own !== null);
  const [text, setText] = useState(shownLimit(ALLOWANCE_KIND, own ?? ALLOWANCE.standard));
  const { busy, error, attempt } = useAttempt();
  const limit = { ...ALLOWANCE, own };
  const read = readLimit(ALLOWANCE_KIND, limit, text);
  // There is no default to fall back to: an empty box is not an allowance.
  const wrong = text.trim() ? read.error : "Enter how many million tokens a month.";
  const value = read.value ?? ALLOWANCE.standard;
  const unchanged = monthly ? !wrong && value === own : own === null;
  const { month } = project;

  const save = (event: FormEvent) => {
    event.preventDefault();
    attempt(async () =>
      onSaved(
        await send<Setting>("/api/setup/project", { projectId: project.id, monthlyTokens: monthly ? value : null }),
        monthly ? `${project.name} may now use ${compact(value)} tokens a month. Runs created before this keep their own limit too.` : `Each new run of ${project.name} now has its own token limit.`,
      ),
    );
  };
  const choice = (chosen: boolean, name: string, words: string) => (
    <label className="option">
      <input type="radio" name={`limit-${project.id}`} checked={monthly === chosen} onChange={() => setMonthly(chosen)} />
      <span>{name}<span className="sub">{words}</span></span>
    </label>
  );

  return (
    <form className="form inrow" aria-label={`Token limit of ${project.name}`} onSubmit={save}>
      {error && <p role="alert" className="notice danger">{error}</p>}
      <fieldset className="options" aria-label="How tokens are limited">
        {choice(true, "Monthly allowance", "All runs of the project share one total. No run is stopped for being large.")}
        {choice(false, "Limit each run", "A run stops at its own limit. There is no total for the month.")}
      </fieldset>
      {monthly ? (
        <>
          <SliderField
            id={`allowance-${project.id}`}
            label="Tokens a month"
            field="Tokens a month, in millions"
            unit="million"
            text={text}
            value={value}
            wrong={wrong}
            {...sliderOf(ALLOWANCE_KIND, limit)}
            spoken={(amount, short) => (short ? compact(amount) : `${shownLimit(ALLOWANCE_KIND, amount)} million`)}
            help={[month.costPerMillion !== null && `About ${dollars((month.costPerMillion * value) / 1_000_000)} a month on its models now, going by its own runs.`, month.lastTokens > 0 && `Last month it used ${compact(month.lastTokens)}.`].filter(Boolean).join(" ")}
            onText={setText}
            onPick={(amount) => setText(shownLimit(ALLOWANCE_KIND, amount))}
          />
          {!wrong && (
            <div className="preview">
              <span className="sub">With this allowance</span>
              <Allowance month={month} max={value} resetsAt={setting.limits.monthResetsAt} label="Tokens used this month, with this allowance" />
            </div>
          )}
          <p className="muted">When it is used up, runs already going finish and new ones wait. You can raise it at any time.</p>
        </>
      ) : (
        <p className="muted">Each run stops at {compact(setting.limits.run)} tokens, or at the limit its repository sets.</p>
      )}
      <Buttons ready={!busy && !(monthly && wrong) && !unchanged} onCancel={onCancel} />
      {unchanged && <p className="muted">Nothing is changed yet. Change the limit above, or Cancel.</p>}
    </form>
  );
};

interface MoveProps {
  repository: Project["repositories"][number];
  project: Project;
  others: Project[];
  onSaved: FormProps["onSaved"];
  onCancel: () => void;
}

const MoveForm = ({ repository, project, others, onSaved, onCancel }: MoveProps) => {
  const [target, setTarget] = useState("");
  const { busy, error, attempt } = useAttempt();
  const to = others.find((item) => item.id === target);
  const move = (event: FormEvent) => {
    event.preventDefault();
    attempt(async () => onSaved(await send<Setting>("/api/setup/repositories/move", { repositoryId: repository.id, projectId: target }), `${repository.name} is now in ${to?.name}.`));
  };
  return (
    <form className="form inrow preview" aria-label={`Move ${repository.name}`} onSubmit={move}>
      {error && <p role="alert" className="notice danger">{error}</p>}
      <label>
        Move to
        <select value={target} disabled={busy} autoFocus onChange={(event) => setTarget(event.target.value)}>
          <option value="">Choose a project</option>
          {others.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      <p className="muted">
        Its ticket source and GitHub connection go with it. {to ? `From its next run it uses the model and tokens of ${to.name}. Tokens it used this month stay counted in ${project.name}.` : "Tokens it used this month stay counted in this project."}
      </p>
      {to && !to.model && <p className="notice warn">{to.name} has no model yet, so tickets cannot start there.</p>}
      <Buttons word="Move repository" ready={!busy && !!to} onCancel={onCancel} />
    </form>
  );
};

const FORMS = { name: NameForm, remove: RemoveForm, model: ModelForm, limit: LimitForm };
/** `project` is the repository's id when one is being moved. */
type Editing = { project: string; form: keyof typeof FORMS | "new" | "move" } | null;

export const ProjectsScreen = () => {
  const { data: read, error } = useRead<Setting>("/api/setup/model", null);
  const [saved, setSaved] = useState<Setting>();
  const [editing, setEditing] = useState<Editing>(null);
  const [done, setDone] = useState("");
  const setting = saved ?? read;
  const projects: Project[] = setting?.projects.length
    ? setting.projects
    : [{ name: "default", empty: false, repositories: [], provider: null, model: null, steps: { plan: null, code: null, review: null }, keys: [], monthlyTokens: null, month: { tokens: 0, cost: null, lastTokens: 0, costPerMillion: null } }];
  const first = !projects.some((project) => project.model);

  const saveAs = (next: Setting, words: string) => {
    setSaved(next);
    setEditing(null);
    setDone(words);
  };
  const start = (next: Editing) => {
    setEditing(next);
    setDone("");
  };

  return (
    <main className="narrow">
      <p className="crumbs"><a href="#/setup">← Setup</a></p>
      <div className="split pagehead">
        <div>
          <h1>Projects</h1>
          <p className="muted">Repositories in a project share its models and its tokens.</p>
        </div>
        {/* On a new install the first project comes with the first model. */}
        {!!setting?.projects.length && <button type="button" className="action" onClick={() => start({ project: "", form: "new" })}>New project</button>}
      </div>
      {error && <p role="alert" className="notice danger">{error}</p>}
      <div role="status">{done && <p className="notice ok">{done}</p>}</div>
      {!setting && !error && <p className="muted">Reading…</p>}
      {editing?.form === "new" && <NewForm onSaved={saveAs} onCancel={() => setEditing(null)} />}
      {setting &&
        projects.map((project) => {
          const key = project.id ?? "";
          const own = STEPS.filter((step) => project.steps[step]);
          const open = (form: keyof typeof FORMS) => () => start({ project: key, form });
          /** What is stored, or its form while it is being changed. */
          const part = (form: keyof typeof FORMS, shown: ReactNode) => {
            if (editing?.project !== key || editing.form !== form) return shown;
            const Form = FORMS[form];
            return (
              <Form
                project={project}
                setting={setting}
                onCancel={() => setEditing(null)}
                onSaved={(next, words) => {
                  // The first model is a step of the setup, which goes on.
                  if (first && form === "model") return void (window.location.hash = "#/setup");
                  saveAs(next, words);
                }}
              />
            );
          };
          return (
            <section key={key} className="card project" aria-label={`Project ${project.name}`}>
              {part(
                editing?.form === "remove" ? "remove" : "name",
                <div className="split">
                  <h2>{project.name}</h2>
                  {project.id && (
                    <div className="links">
                      <button type="button" className="textlink" aria-label={`Rename ${project.name}`} onClick={open("name")}>Rename</button>
                      {project.empty && <button type="button" className="textlink" aria-label={`Delete ${project.name}`} onClick={open("remove")}>Delete</button>}
                    </div>
                  )}
                </div>,
              )}
              <div className="part">
                <div className="split"><strong>Repositories</strong><a href={`#/setup/github${project.id ? `/${project.id}` : ""}`}>Connect a repository</a></div>
                {project.repositories.map((repository) => {
                  const moving = editing?.form === "move" && editing.project === repository.id;
                  return (
                    <div key={repository.id} className="repo">
                      <span>{repository.name}</span>
                      {/* With one project there is nowhere to move it. */}
                      {projects.length > 1 && !moving && (repository.busy ? <span className="sub">A run has not ended</span> : <button type="button" className="action" aria-label={`Move ${repository.name} to another project`} onClick={() => start({ project: repository.id, form: "move" })}>Move</button>)}
                      {moving && <MoveForm repository={repository} project={project} others={projects.filter((item) => item !== project)} onSaved={saveAs} onCancel={() => setEditing(null)} />}
                    </div>
                  );
                })}
                {!project.repositories.length && <span className="muted">{projects.length > 1 ? "No repository yet. Connect one, or move one here from another project." : "No repository yet."}</span>}
              </div>
              <div className="part">
                {part(
                  "model",
                  <div className="split">
                    <div>
                      <strong>{project.model ? "Models" : "Model"}</strong>
                      {project.model ? (
                        <>
                          <div>{project.model}</div>
                          <span className="sub">{providerLabel(setting.providers, project.provider)}, {project.provider && project.keys.includes(project.provider) ? "key stored" : "the server's key"}{own.length ? ". Used for every step not listed here." : ""}</span>
                          {own.map((step) => <div key={step} className="stepmodel"><span className="chip accent">{STEP_NAMES[step]}</span> {project.steps[step]!.model}</div>)}
                        </>
                      ) : (
                        <div><span className="chip warn">No model yet</span> <span className="muted">Its tickets cannot start</span></div>
                      )}
                    </div>
                    <button type="button" className={project.model ? "action" : "action primary"} aria-label={`${project.model ? "Change the models" : "Choose the model"} of ${project.name}`} onClick={open("model")}>
                      {project.model ? "Change models" : "Choose a model"}
                    </button>
                  </div>,
                )}
              </div>
              {project.id && (
                <div className="part">
                  {editing?.project === key && editing.form === "limit" && <strong>Tokens</strong>}
                  {part(
                    "limit",
                    <>
                      <div className="split">
                        <strong>Tokens</strong>
                        <button type="button" className="action" aria-label={`Change the token limit of ${project.name}`} onClick={open("limit")}>Change limit</button>
                      </div>
                      {project.monthlyTokens ? (
                        <Allowance month={project.month} max={project.monthlyTokens} resetsAt={setting.limits.monthResetsAt} label={`Tokens ${project.name} used this month`} />
                      ) : (
                        <span className="muted">Each run up to {compact(setting.limits.run)} tokens, or the limit its repository sets. {compact(project.month.tokens)} used this month, with no monthly limit.</span>
                      )}
                    </>,
                  )}
                </div>
              )}
            </section>
          );
        })}
      {setting && setting.limits.day > 0 && (
        <p className="muted">
          All projects together also stop at {compact(setting.limits.day)} tokens a day ({compact(setting.limits.usedToday)} used today). That limit is set on the server and starts again at {new Date(setting.limits.resetsAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.
        </p>
      )}
    </main>
  );
};
