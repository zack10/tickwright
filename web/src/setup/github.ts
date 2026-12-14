/** What GitHub sent the browser back with. A code counts only with the state this tab made up: else another site could hand the page its own app. */
export const fromGithub = (search: string, state: string | null) => {
  const params = new URLSearchParams(search);
  const code = params.get("code");
  if (code) return state && params.get("state") === state ? { code } : { refused: true as const };
  return {};
};

/** Where the manifest form posts: a personal account and an organization have different pages. */
export const newAppUrl = (organization: string, state: string) =>
  `https://github.com/${organization ? `organizations/${encodeURIComponent(organization)}/` : ""}settings/apps/new?state=${encodeURIComponent(state)}`;
