/**
 * The questions of a plan only the person can settle, each with choices. The
 * plan cannot be approved while one is open, since nothing can be asked once
 * the run has started: a ticket whose "every" could not be met was found out
 * after a dollar of work (725cdd76, 2026-12-26).
 */
export interface PlanDecision {
  question: string;
  options: Array<{ answer: string; leadsTo: string }>;
  /** Number of the option the plan is written for, from 1. */
  recommended: number;
}

/** One per question, in order: an option's number (from 1), or the person's own words. */
export type DecisionAnswers = Array<number | string | null | undefined>;

export const MAX_DECISIONS = 3;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 4;
const ANSWERS_HEADING = "Answers to the plan's questions:";

const line = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");

const decisionOf = (value: unknown): PlanDecision | null => {
  const entry = value as { question?: unknown; options?: unknown; recommended?: unknown } | null;
  const question = line(entry?.question);
  const options = (Array.isArray(entry?.options) ? entry.options : []).map((option) => ({ answer: line(option?.answer), leadsTo: line(option?.leadsTo) }));
  const recommended = Number(entry?.recommended);
  const usable = question && options.length >= MIN_OPTIONS && options.length <= MAX_OPTIONS && options.every((option) => option.answer) && Number.isInteger(recommended) && recommended >= 1 && recommended <= options.length;
  return usable ? { question, options, recommended } : null;
};

/** The questions a person can answer, and the text of those that cannot be asked as given (no choices, or past the limit). */
export const readDecisions = (value: unknown) => {
  const given = Array.isArray(value) ? value : [];
  const usable = given.map(decisionOf);
  const decisions = usable.filter((decision): decision is PlanDecision => decision !== null).slice(0, MAX_DECISIONS);
  const unasked = given.filter((_, index) => !usable[index] || !decisions.includes(usable[index])).map((entry) => line((entry as { question?: unknown } | null)?.question));
  return { decisions, unasked };
};

export const optionLetter = (index: number) => String.fromCharCode(97 + index);

/** A question and its choices, as the ticket and the planner read them. */
export const describeDecision = ({ question, options, recommended }: PlanDecision, index: number) =>
  [
    `${index + 1}. ${question}`,
    ...options.map((option, at) => `   ${optionLetter(at)}) ${option.answer}${option.leadsTo ? `: ${option.leadsTo}` : ""}${at + 1 === recommended ? " (recommended)" : ""}`),
  ].join("\n");

/**
 * What the answers come to: the questions still open, whether the plan has to
 * be written again (it is written for the recommended options, so any other
 * answer makes its examples wrong), and the answers as the agent reads them.
 */
export const settleDecisions = (decisions: PlanDecision[], answers: DecisionAnswers) => {
  const chosen = decisions.map(({ options }, index) => {
    const answer = answers[index];
    if (typeof answer === "string") return line(answer);
    const option = typeof answer === "number" ? options[answer - 1] : undefined;
    return option ? `${option.answer}${option.leadsTo ? ` (${option.leadsTo})` : ""}` : "";
  });
  return {
    open: decisions.filter((_, index) => !chosen[index]),
    replan: decisions.some(({ recommended }, index) => answers[index] !== recommended),
    text: decisions.length ? [ANSWERS_HEADING, ...decisions.map(({ question }, index) => `- ${question} → ${chosen[index]}`)].join("\n") : "",
  };
};

/** The answers given on earlier versions of a plan, oldest approval first; a later answer to the same question wins. */
export const earlierAnswers = (comments: Array<string | null>) => {
  const answered = new Map<string, string>();
  for (const comment of comments) {
    if (!comment?.startsWith(ANSWERS_HEADING)) continue;
    for (const entry of comment.split("\n\n")[0].split("\n").slice(1)) {
      const text = entry.replace(/^- /, "");
      answered.set(text.split(" → ")[0], text);
    }
  }
  return [...answered.values()];
};

/** The answers in a ticket reply such as "1b 2a" or "1: my own words", and what else it says. */
export const answersIn = (text: string, count: number) => {
  const answers: DecisionAnswers = Array(count).fill(null);
  const rest: string[] = [];
  const isQuestion = (number: string) => Number(number) >= 1 && Number(number) <= count;
  for (let said of text.split(/\r?\n/)) {
    const own = /^\s*(\d+)\s*[:.)]\s*(\S.*)$/.exec(said);
    if (own && isQuestion(own[1])) {
      const letter = /^([a-d])[.)]?$/i.exec(own[2].trim());
      answers[Number(own[1]) - 1] = letter ? letter[1].toLowerCase().charCodeAt(0) - 96 : own[2].trim();
      continue;
    }
    for (let pick = /^\s*(\d+)\s*([a-d])\b[\s,;.]*/i.exec(said); pick && isQuestion(pick[1]); pick = /^\s*(\d+)\s*([a-d])\b[\s,;.]*/i.exec(said)) {
      answers[Number(pick[1]) - 1] = pick[2].toLowerCase().charCodeAt(0) - 96;
      said = said.slice(pick[0].length);
    }
    if (said.trim()) rest.push(said.trim());
  }
  return { answers, rest: rest.join("\n") || undefined };
};
