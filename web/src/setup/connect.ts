/** The answer a connect popup posted: the bare value, or an object holding it under `key` or an `error`. Trello's docs do not show which. */
export const posted = (data: unknown, key: string): { value?: string; error?: string } => {
  if (typeof data === "string") return data ? { value: data } : { error: "nothing was sent back" };
  const fields = (data ?? {}) as Record<string, unknown>;
  if (typeof fields.error === "string" && fields.error) return { error: fields.error };
  return typeof fields[key] === "string" && fields[key] ? { value: fields[key] as string } : { error: "nothing was sent back" };
};
