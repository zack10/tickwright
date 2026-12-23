const names = (text: string) =>
  text
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean)
    .sort();

/** Continue asks the tracker again: only once the first question is answered, and an answer is new since `asked`. Later ones may stay empty (Trello's key alone brings its Connect button). */
export const canContinue = (fields: Array<{ key: string }>, empty: Array<{ key: string }>, values: Record<string, string | string[]>, asked: Record<string, string | string[]>) =>
  empty[0] !== fields[0] && snapshot(values, "") !== snapshot(asked, "");

/** A form's answers as one string that ignores order, so the same choices made again compare equal. */
export const snapshot = (values: Record<string, string | string[]>, approvers: string, taskTypes: Record<string, string> = {}) =>
  JSON.stringify([
    Object.entries(values)
      .filter(([, value]) => value.length)
      .map(([key, value]) => [key, Array.isArray(value) ? [...value].sort() : value])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
    names(approvers),
    Object.entries(taskTypes)
      .map(([type, labels]) => [type, names(labels)])
      .filter(([, labels]) => labels.length)
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  ]);
