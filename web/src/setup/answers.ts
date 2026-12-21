const names = (text: string) =>
  text
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean)
    .sort();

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
