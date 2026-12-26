import { ReactNode, useMemo, useState } from "react";
import { Icon } from "../shared/Icon";
import { CodeLines } from "./DiffView";
import { callOutcome, callsSummary, describeCall, editLines, exampleOf, Fact, isEmpty, isObject, layOut, planParts, questionLine, PlanVersion, readLines, Review, Step, ToolCall, wordsOf } from "./model";
import { LineChange, RiskChip } from "./PlanView";

/** Text a model or a repository wrote, with what it put between backticks set as code. */
const Text = ({ children }: { children: string }) => <>{children.split(/`([^`\n]+)`/).map((part, index) => (index % 2 ? <code key={index}>{part}</code> : part))}</>;

const isPlain = (value: unknown) => typeof value !== "object" || value === null;

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** On a phone each row is a card, and each cell carries its column's name. */
const Table = ({ head, rows }: { head: string[]; rows: ReactNode[][] }) => (
  <div className="tablewrap">
    <table className="cards">
      <thead>
        <tr>
          {head.map((name) => (
            <th key={name} scope="col">
              {name}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => (
          <tr key={index}>
            {row.map((cell, at) => (at ? <td key={at} data-label={capital(head[at])}>{cell}</td> : <th key={at} scope="row" data-label={capital(head[at])}>{cell}</th>))}
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

/** Any stored value in readable form, so a step this page has no design for never shows JSON. */
const Value = ({ value }: { value: unknown }): ReactNode => {
  if (isEmpty(value)) return <span className="muted">None</span>;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return value.toLocaleString("en");
  if (Array.isArray(value)) {
    if (value.length === 1) return <Value value={value[0]} />;
    return (
      <ul>
        {value.map((item, index) => (
          <li key={index}>
            <Value value={item} />
          </li>
        ))}
      </ul>
    );
  }
  if (isObject(value))
    return (
      <dl>
        {Object.entries(value).map(([key, item]) => (
          <div key={key} style={{ display: "contents" }}>
            <dt>{wordsOf(key)}</dt>
            <dd>
              <Value value={item} />
            </dd>
          </div>
        ))}
      </dl>
    );
  return <Text>{String(value)}</Text>;
};

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section>
    <h3>{title}</h3>
    {children}
  </section>
);

/** Lines the plan changes, each as in the Plan tab: the old one above the new. */
const LineChanges = ({ changes }: { changes: ReturnType<typeof planParts>["dependencyChanges"] }) => (
  <div className="linechanges">
    {changes.map((change) => (
      <LineChange key={change.note} {...change} />
    ))}
  </div>
);

/** Records with the same few plain fields as one table, any others one table each; a long list numbered, or as files. */
const Apart = ({ fact }: { fact: Fact }) => {
  const items = fact.value as unknown[];
  if (isPaths(fact)) return <Files paths={fact.value} />;
  if (!items.some(isObject)) return <Numbered items={items.map((item) => <Value value={item} />)} />;
  const columns = [...new Set(items.filter(isObject).flatMap(Object.keys))];
  if (columns.length <= 5 && items.every((item) => isObject(item) && Object.values(item).every(isPlain)))
    return <Table head={columns.map(wordsOf)} rows={(items as Array<Record<string, unknown>>).map((item) => columns.map((key) => (isEmpty(item[key]) ? "" : <Value value={item[key]} />)))} />;
  return <Numbered items={items.map((item) => (isObject(item) ? <Fields facts={factsFrom(item)} /> : <Value value={item} />))} />;
};

const factsFrom = (fields: Record<string, unknown>): Fact[] => Object.entries(fields).map(([key, value]) => ({ name: wordsOf(key), value }));

/** Stored fields as one table, name beside value, then what needs a table or a list of its own. */
const Fields = ({ facts }: { facts: Fact[] }) => {
  const { groups, apart } = layOut(facts);
  return (
    <>
      {groups.length > 0 && (
        <div className="tablewrap">
          <table className="fields">
            {groups.map((group) => (
              <tbody key={group.title}>
                {group.title && (
                  <tr>
                    <th colSpan={2} scope="rowgroup">{group.title}</th>
                  </tr>
                )}
                {group.rows.map((row) => (
                  <tr key={row.name}>
                    <th scope="row">{row.name}</th>
                    <td><Value value={row.value} /></td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>
      )}
      {apart.map((fact) => (
        <Section key={fact.name} title={fact.name}>
          <Apart fact={fact} />
        </Section>
      ))}
    </>
  );
};

const FoldAway = ({ title, children }: { title: string; children: ReactNode }) => {
  const [open, setOpen] = useState(false);
  return (
    <div className="foldaway">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="fold">
          <Icon name="chevron" />
        </span>
        {title}
      </button>
      {open && children}
    </div>
  );
};

const Lines = ({ items, mark }: { items: string[]; mark?: "check" | "cross" }) => (
  <ul className={mark && "marked"}>
    {items.map((item, index) => (
      <li key={index}>
        {mark && (
          <span className={`mark ${mark === "cross" ? "danger" : ""}`}>
            <Icon name={mark} size={14} width={2.8} />
          </span>
        )}
        <span>
          <Text>{item}</Text>
        </span>
      </li>
    ))}
  </ul>
);

const Numbered = ({ items }: { items: ReactNode[] }) => (
  <ol className="numbered">
    {items.map((item, index) => (
      <li key={index}>{item}</li>
    ))}
  </ol>
);

const Files = ({ paths }: { paths: string[] }) => (
  <ul className="files">
    {paths.map((path) => (
      <li key={path}>
        <Icon name="file" />
        <span>
          <strong>{path.split("/").pop()}</strong>
          {path.includes("/") && <span className="sub">{path.slice(0, path.lastIndexOf("/"))}</span>}
        </span>
      </li>
    ))}
  </ul>
);

const PlanReport = ({ plan }: { plan: PlanVersion }) => {
  const parts = planParts(plan);
  const examples = parts.examples.map((line) => ({ line, example: exampleOf(line) }));
  const changes = examples.flatMap(({ example }) => (example && !example.same ? [example] : []));
  const same = examples.filter(({ example }) => example?.same).map(({ line }) => line);
  const other = examples.filter(({ example }) => !example).map(({ line }) => line);
  return (
    <>
      <p className="lead">
        <Text>{parts.summary}</Text>
      </p>
      {parts.risk && (
        <div>
          <RiskChip risk={parts.risk} />
        </div>
      )}
      {parts.decisions.length > 0 && <Section title="Questions to answer before it starts"><Lines items={parts.decisions.map(questionLine)} /></Section>}
      {parts.answered.length > 0 && <Section title="What you already answered"><Lines items={parts.answered} /></Section>}
      {parts.questions.length > 0 && <Section title="Worth knowing"><Lines items={parts.questions} /></Section>}
      {changes.length > 0 && (
        <Section title={`What will change (${changes.length} ${changes.length === 1 ? "example" : "examples"})`}>
          <Table
            head={["Given", "Now", "After"]}
            rows={changes.map(({ given, now, after, added }) => [
              <Text>{given}</Text>,
              <Text>{now}</Text>,
              added ? (
                <code>
                  {after.slice(1, -1 - added.length)}
                  <ins>{added}</ins>
                </code>
              ) : (
                <Text>{after}</Text>
              ),
            ])}
          />
        </Section>
      )}
      {same.length > 0 && <Section title="What must stay the same"><Lines items={same} mark="check" /></Section>}
      {other.length > 0 && <Section title={changes.length || same.length ? "Also expected" : "What it should do"}><Lines items={other} /></Section>}
      {parts.files.length > 0 && <Section title="Files it expects to change"><Files paths={parts.files} /></Section>}
      {parts.testedBy.length > 0 && <Section title="Existing tests of that code"><Lines items={parts.testedBy} /></Section>}
      {parts.testsToChange.length > 0 && <Section title="Existing tests it needs to change"><LineChanges changes={parts.testsToChange} /></Section>}
      {parts.dependencyChanges.length > 0 && <Section title="Dependency lines it changes"><LineChanges changes={parts.dependencyChanges} /></Section>}
      {parts.tests.length > 0 && <Section title="How it will be tested"><Lines items={parts.tests} /></Section>}
      {parts.requirements.length > 0 && (
        <FoldAway title={`The ticket's requirements (${parts.requirements.length})`}>
          <Numbered items={parts.requirements.map((line) => <Text>{line}</Text>)} />
        </FoldAway>
      )}
    </>
  );
};

const ReviewReport = ({ review, failed }: { review: Review; failed: boolean }) => (
  <>
    <p className="lead">{review.summary ? <Text>{review.summary}</Text> : failed ? "The reviewer sent the change back." : "The reviewer accepted the change."}</p>
    {review.missing.length > 0 && <Section title="Cases without a test"><Lines items={review.missing} mark="cross" /></Section>}
    {review.issues.length > 0 && <Section title="What it objected to"><Lines items={review.issues} mark="cross" /></Section>}
    {review.checks.length > 0 && (
      <Section title="What the reviewer checked">
        <Table
          head={["Question", "Answer", "Why"]}
          rows={review.checks.map((check) => [check.question, <span className={`chip ${check.tone}`}>{check.answer}</span>, <Text>{check.evidence}</Text>])}
        />
      </Section>
    )}
    {review.suggestions.length > 0 && <Section title="Suggestions, not blocking"><Lines items={review.suggestions} /></Section>}
  </>
);

const HEAD = 2;
const TAIL = 14;

/** A command as a terminal shows it: its verdict and last lines, where a failure is told, and the rest when asked for. */
const Terminal = ({ output }: { output: string }) => {
  const [whole, setWhole] = useState(false);
  const lines = output.trimEnd().split("\n");
  const cut = !whole && lines.length > HEAD + TAIL + 1;
  const shown = cut ? [...lines.slice(0, HEAD), "…", ...lines.slice(-TAIL)] : lines;
  const tone = (line: string, index: number) => (index >= HEAD ? undefined : /(^|: )PASSED$/.test(line) ? "ok" : /(^|: )(FAILED \(|TIMED OUT)/.test(line) ? "danger" : undefined);
  return (
    <>
      <pre className="terminal">
        {shown.map((line, index) => (
          <span key={index} className={tone(line, index)}>
            {line}
            {"\n"}
          </span>
        ))}
      </pre>
      {cut && (
        <div>
          <button type="button" className="textbutton" onClick={() => setWhole(true)}>
            Show all {lines.length} lines
          </button>
        </div>
      )}
    </>
  );
};

const ICONS: Record<string, "file" | "search" | "edit" | "terminal" | "list" | "flag"> = { read_file: "file", list_files: "list", search_code: "search", edit_file: "edit", run_command: "terminal", run_check: "terminal", compare_versions: "terminal" };

const CallBody = ({ call, edit }: { call: ToolCall; edit: ReturnType<typeof editLines> }) => {
  const path = typeof call.input?.path === "string" ? call.input.path : "";
  const output = call.output ?? "";
  const read = useMemo(() => (call.name === "read_file" ? readLines(output) : null), [call.name, output]);
  const known = call.name in ICONS && !(call.name === "edit_file" && !edit);
  return (
    <div className="body">
      {path && <span className="sub mono">{path}</span>}
      {!known && call.input && <Fields facts={factsFrom(call.input).filter((fact) => fact.name !== "path")} />}
      {edit && <CodeLines path={path} lines={edit} />}
      {read ? <CodeLines path={path} lines={read} /> : call.name in ICONS && call.name !== "edit_file" ? <Terminal output={output || "Nothing yet."} /> : output && !(edit && call.status === "COMPLETED") && <p>{output}</p>}
      {call.truncated && <span className="sub">The stored output is cut.</span>}
    </div>
  );
};

const Call = ({ call, number }: { call: ToolCall; number: number }) => {
  const [open, setOpen] = useState(false);
  const outcome = callOutcome(call);
  const { verb, what, note } = describeCall(call);
  const edit = useMemo(() => (call.name === "edit_file" ? editLines(call.input) : null), [call.name, call.input]);
  const count = (type: string) => edit?.filter((line) => line.type === type).length;
  return (
    <div className="call">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="n">{number}</span>
        <Icon name={ICONS[call.name] ?? "flag"} />
        <span className="says">
          <strong>{verb}</strong> {what}
        </span>
        {note && <span className="muted">{note}</span>}
        {edit && (
          <span className="changed">
            <span className="plus">+{count("add")}</span> <span className="minus">−{count("del")}</span>
          </span>
        )}
        {outcome && <span className={`chip ${outcome.tone}`}>{outcome.label}</span>}
        <span className="fold">
          <Icon name="chevron" />
        </span>
      </button>
      {open && <CallBody call={call} edit={edit} />}
    </div>
  );
};

const Calls = ({ calls }: { calls: ToolCall[] }) => {
  const lastCheck = calls.filter((call) => call.name === "run_check").map(callOutcome).pop();
  return (
    <section>
      <p className="tally">
        {callsSummary(calls)}
        {lastCheck && <> The last check: <span className={`chip ${lastCheck.tone}`}>{lastCheck.label}</span></>}
      </p>
      {calls.map((call, index) => (
        <Call key={call.id} call={call} number={index + 1} />
      ))}
    </section>
  );
};

const isPaths = (fact: Fact): fact is { name: string; value: string[] } => /files$/.test(fact.name) && Array.isArray(fact.value) && fact.value.every((item) => typeof item === "string");

/** One step of a run, as a page to read: what it decided or found first, then the calls it made, ids and versions last. */
export const StepView = ({ step, read }: { step: Step; read: boolean }) => (
  <div className="step">
    {step.plan && <PlanReport plan={step.plan} />}
    {step.review && <ReviewReport review={step.review} failed={step.tone === "danger"} />}
    {step.facts.length > 0 && <Fields facts={step.facts} />}
    {step.calls && step.calls.length > 0 && (step.review ? <FoldAway title={`What the reviewer looked at (${step.calls.length} calls)`}><Calls calls={step.calls} /></FoldAway> : <Calls calls={step.calls} />)}
    {step.calls && !step.calls.length && !step.review && <p className="muted">{read ? "No tool call yet." : "Reading the tool calls…"}</p>}
    {!step.plan && !step.review && !step.calls && !step.facts.length && <p className="muted">Nothing more was recorded for this step.</p>}
    {step.technical.length > 0 && (
      <FoldAway title="Technical details">
        <Fields facts={step.technical} />
      </FoldAway>
    )}
  </div>
);
