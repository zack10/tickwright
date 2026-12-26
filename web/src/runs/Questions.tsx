import { PlanQuestion } from "./model";

/** What the person has picked for one question: an option's number (from 1), or their own words. */
export type Answer = number | string | null;

export const isAnswered = (answer: Answer | undefined) => (typeof answer === "string" ? answer.trim() !== "" : answer != null);

/** The questions a plan cannot start without, each with its choices and room for another answer. */
export const Questions = ({ id, questions, answers, onAnswer }: { id: string; questions: PlanQuestion[]; answers: Answer[]; onAnswer: (index: number, answer: Answer) => void }) => (
  <div className="questions">
    <p className="sub">The agent cannot ask once it has started. Pick an answer for each, or write your own.</p>
    {questions.map(({ question, options, recommended }, index) => {
      const answer = answers[index] ?? null;
      const own = typeof answer === "string";
      return (
        <fieldset key={index}>
          <legend>
            {questions.length > 1 && `${index + 1}. `}
            {question}
          </legend>
          {options.map((option, at) => (
            <label key={at} className={`opt${answer === at + 1 ? " on" : ""}`}>
              <input type="radio" name={`question-${id}-${index}`} checked={answer === at + 1} onChange={() => onAnswer(index, at + 1)} />
              <span>
                <strong>{option.answer}</strong>
                {at + 1 === recommended && <> <span className="chip accent">Recommended</span></>}
                {option.leadsTo && <span className="sub">{option.leadsTo}</span>}
              </span>
            </label>
          ))}
          <label className={`opt${own ? " on" : ""}`}>
            <input type="radio" name={`question-${id}-${index}`} checked={own} onChange={() => onAnswer(index, "")} />
            <span>
              <strong>Something else</strong>
              <span className="sub">Answer in your own words</span>
            </span>
          </label>
          {own && <textarea rows={2} maxLength={1000} autoFocus aria-label={`Your answer to: ${question}`} value={answer} onChange={(event) => onAnswer(index, event.target.value)} />}
        </fieldset>
      );
    })}
  </div>
);
