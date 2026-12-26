import { useEffect, useRef, useState } from "react";
import { Answer, answersState, isAnswered, PlanQuestion } from "./model";

/** The questions a plan cannot start without, one at a time, then every answer together before the person decides. */
export const Questions = ({ id, questions, answers, onAnswer, onDone }: { id: string; questions: PlanQuestion[]; answers: Answer[]; onAnswer: (index: number, answer: Answer) => void; onDone: () => void }) => {
  const { open, replans } = answersState(questions, answers);
  // Opens on the first question without an answer; past the last one is the check of them all.
  const [at, setAt] = useState(() => (open ? questions.findIndex((_, index) => !isAnswered(answers[index])) : questions.length));
  const card = useRef<HTMLElement>(null);
  const shown = useRef(at);
  // The next question replaces this one in place, so focus follows it, or a keyboard or screen reader stays on the old button.
  useEffect(() => {
    if (shown.current !== at) card.current?.focus();
    shown.current = at;
  }, [at]);

  if (at >= questions.length)
    return (
      <section ref={card} tabIndex={-1} className="decision ask" aria-label="Your answers">
        <div className="head">
          <h2>Your answers</h2>
          <span className={`chip ${open ? "warn" : "ok"}`}>{open ? `${open} still open` : "All answered"}</span>
        </div>
        <p className="sub">{replans ? "Your answers change the plan: the agent rewrites it, then asks you to approve it." : "Check them, then approve the plan to start the run."}</p>
        <ul>
          {questions.map(({ question, options }, index) => {
            const answer = answers[index];
            return (
              <li key={index}>
                <span>
                  <span className="sub">{question}</span>
                  <strong>{!isAnswered(answer) ? "Not answered yet" : typeof answer === "number" ? options[answer - 1]?.answer : answer}</strong>
                </span>
                <button type="button" aria-label={`Change your answer to: ${question}`} onClick={() => setAt(index)}>Change</button>
              </li>
            );
          })}
        </ul>
        <button type="button" className="submit primary go" onClick={onDone}>Go to your decision</button>
      </section>
    );

  const { question, options, recommended } = questions[at];
  const answer = answers[at] ?? null;
  const own = typeof answer === "string";
  const name = `question-${id}-${at}`;
  return (
    <section ref={card} tabIndex={-1} className="decision ask" aria-label={`Question ${at + 1} of ${questions.length}`}>
      <div className="head">
        <h2>Question {at + 1} of {questions.length}</h2>
        <span className="chip warn">Answer before it starts</span>
      </div>
      <p className="sub">The agent cannot ask once it has started.</p>
      <fieldset key={at}>
        <legend>{question}</legend>
        {options.map((option, index) => (
          <label key={index} className={`opt${answer === index + 1 ? " on" : ""}`}>
            <input type="radio" name={name} checked={answer === index + 1} onChange={() => onAnswer(at, index + 1)} />
            <span>
              <strong>{option.answer}</strong>
              {index + 1 === recommended && <> <span className="chip accent">Recommended</span></>}
              {option.leadsTo && <span className="sub">{option.leadsTo}</span>}
            </span>
          </label>
        ))}
        <label className={`opt${own ? " on" : ""}`}>
          <input type="radio" name={name} checked={own} onChange={() => onAnswer(at, "")} />
          <span>
            <strong>Something else</strong>
            <span className="sub">Answer in your own words. The agent rewrites the plan for it, then asks you to approve.</span>
          </span>
        </label>
        {own && <textarea rows={2} maxLength={1000} autoFocus aria-label={`Your answer to: ${question}`} value={answer} onChange={(event) => onAnswer(at, event.target.value)} />}
      </fieldset>
      <div className="buttons">
        <button type="button" disabled={at === 0} onClick={() => setAt(at - 1)}>Back</button>
        <button type="button" className="primary" disabled={!isAnswered(answer)} onClick={() => setAt(at + 1)}>{at + 1 < questions.length ? "Next" : "Check my answers"}</button>
      </div>
    </section>
  );
};
