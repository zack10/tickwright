/** A form's answers as one string that ignores order, so the same choices made again compare equal. */
export const snapshot = (values: Record<string, string | string[]>, approvers: string) =>
  JSON.stringify([
    Object.entries(values)
      .filter(([, value]) => value.length)
      .map(([key, value]) => [key, Array.isArray(value) ? [...value].sort() : value])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
    approvers
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean)
      .sort(),
  ]);
