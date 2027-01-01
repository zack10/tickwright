import { useEffect, useState } from "react";
import { dollars } from "../cost/cost";
import type { Setting } from "../shared/allowance";
import { RunModels, send, useRead } from "../shared/api";
import { chosenOf, draftOf, idOf, Offer, Offers, providersOf, runCost, runDraft, Step, STEP_NAMES, stepCost } from "../setup/models";
import { costWords, ModelPicker } from "../setup/ModelPicker";
import type { Run } from "./model";

/** From this many times the cost of the project's own models, the form says so. */
const DEAR = 2;
const AHEAD: Record<string, string> = { plan: "The new plan", "code,review": "Coding and review", "plan,code,review": "The whole run" };

interface Props {
  run: Run;
  /** What the decision starts: a new plan, the change, or all of it. */
  steps: Step[];
  /** The models of this run as chosen now; a step without one uses the project's. */
  own: RunModels;
  onChange: (own: RunModels) => void;
}

/** The models the next steps of one run use: a short list that opens to a choice per step. Nothing needs to be chosen. */
export const ModelsForRun = ({ run, steps, own, onChange }: Props) => {
  const { data: setting } = useRead<Setting>("/api/setup/model", null);
  const [opened, setOpened] = useState(false);
  const [offers, setOffers] = useState<Offers>();
  /** Whose list of models is open. */
  const [listOpen, setListOpen] = useState<Step>();
  // By its repository: a retry runs in the project the repository is in now.
  const project = setting?.projects.find((item) => item.repositories.some((repository) => repository.id === run.repositoryId));

  useEffect(() => {
    if (!project) return;
    let stopped = false;
    const read = (provider: string) => send<Offer>("/api/setup/models", { projectId: project.id, provider }).then((offer) => [[provider, offer] as const], () => []);
    Promise.all(providersOf(project).map(read)).then((answers) => !stopped && setOffers(Object.fromEntries(answers.flat())));
    return () => {
      stopped = true;
    };
  }, [project]);

  if (!setting || !project?.model) return null;
  const standard = draftOf(project);
  const draft = runDraft(standard, own);
  const total = offers ? runCost(offers, draft, steps) : null;
  const usual = offers ? runCost(offers, standard, steps) : null;
  const times = total && usual ? Math.round(total / usual) : 0;
  const nameOf = (id: string) => chosenOf(id)?.model ?? "";
  const projectsOwn = (step: Step) => standard[step] || standard.main;

  return (
    <div className="runmodels" role="group" aria-label="Models for this run">
      <div className="split">
        <strong>Models for this run</strong>
        {!opened && <button type="button" className="textlink" aria-expanded={false} onClick={() => setOpened(true)}>Change</button>}
      </div>
      {steps.map((step) =>
        opened ? (
          <ModelPicker
            key={step}
            label={`${STEP_NAMES[step]} model for this run`}
            heading={<>{STEP_NAMES[step]} <span className="muted">{offers && costWords(stepCost(offers, draft, step))}</span></>}
            value={idOf(own[step] ?? null)}
            none={`${nameOf(projectsOwn(step))} (project's model)`}
            offers={offers ?? {}}
            providers={setting.providers}
            costOf={(id) => stepCost(offers ?? {}, { ...draft, [step]: id }, step)}
            disabled={!offers}
            open={listOpen === step}
            onOpen={(open) => setListOpen(open ? step : undefined)}
            // Found by its name, the project's model is still the project's: nothing is chosen for this run.
            onPick={(id) => onChange({ ...own, [step]: id === projectsOwn(step) ? null : chosenOf(id) })}
          />
        ) : (
          <div key={step} className="split">
            <span className="muted">{STEP_NAMES[step]}</span>
            <span><strong>{nameOf(draft[step])}</strong> {own[step] ? <span className="chip accent">for this run</span> : <span className="muted">(project)</span>}</span>
          </div>
        ),
      )}
      {total !== null && (
        <div className="split total">
          <span className="muted">{AHEAD[steps.join()]}</span>
          <strong className={times >= DEAR ? "dear" : undefined}>about {dollars(total)}</strong>
        </div>
      )}
      {times >= DEAR && <span className="dear">About {times} times the cost of the project's own models.</span>}
      {opened && <span className="muted">Only for this run and its feedback rounds. The project keeps its own models. The cost goes by this project's last runs.</span>}
      {opened && steps.some((step) => own[step]) && <button type="button" className="textlink" onClick={() => onChange(Object.fromEntries(Object.entries(own).filter(([step]) => !steps.includes(step as Step))))}>Use the project's models</button>}
    </div>
  );
};

const STEP_LABEL: Record<string, string> = { ...STEP_NAMES, setup: "Environment" };

/** Which model did each step of a run and what it cost; while the run goes on, also the model of a step still to come. */
export const ModelsUsed = ({ steps, ended }: { steps: Run["steps"]; ended: boolean }) => {
  const used = steps.flatMap((step) => step.used);
  const tokens = used.reduce((total, row) => total + row.tokens, 0);
  // Unknown rather than too low when one of them has no price.
  const cost = used.reduce<number | null>((total, row) => (total === null || row.cost === null ? null : total + row.cost), 0);
  const lines = steps.flatMap(({ step, now, chosen, used: models }) => {
    const mark = (model: { provider: string; model: string }) => idOf(chosen) === idOf(model);
    if (models.length) return models.map((row) => ({ step, model: row.model, words: row.cost === null ? "no known price" : dollars(row.cost), own: mark(row) }));
    return now && !ended ? [{ step, model: now.model, words: "not yet", own: mark(now) }] : [];
  });
  if (!lines.length) return null;
  return (
    <>
      <h2 className="label">Models of this run</h2>
      <div className="modelsused">
        {lines.map(({ step, model, words, own }) => (
          <div key={`${step}-${model}`} className="split">
            <span><span className="sub">{STEP_LABEL[step] ?? step}</span><strong>{model}</strong></span>
            <span className="right">{words}{own && <span className="chip accent">for this run</span>}</span>
          </div>
        ))}
        {tokens > 0 && <div className="split"><span className="muted">{tokens.toLocaleString("en")} tokens{ended ? "" : " so far"}</span><strong>{cost === null ? "" : dollars(cost)}</strong></div>}
      </div>
    </>
  );
};
