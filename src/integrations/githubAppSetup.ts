// What the setup page needs from GitHub: registering the app from a manifest, and what it is installed on.
import axios from "axios";
import { appCredentials, signAppJwt } from "./githubApp";

const API = "https://api.github.com";
const headers = (token?: string) => ({
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
});

/** What the app is allowed to do, each for a call githubApp.ts or the GitHub Issues tracker makes. */
export const APP_PERMISSIONS = { contents: "write", pull_requests: "write", issues: "write", checks: "read", actions: "read", metadata: "read" };

/** The manifest of the app the page offers to create; the page adds its own address as redirect_url and setup_url. No webhook: everything is polled. */
export const appManifest = (suffix: string) => ({
  name: `Tickwright ${suffix}`,
  url: "https://github.com/zack10/tickwright",
  public: false,
  default_permissions: APP_PERMISSIONS,
});

/** Trades the one-time code GitHub sent the browser back with for the new app's id and private key. */
export const convertManifestCode = async (code: string) => {
  const { data } = await axios.post<{ id: number; pem: string }>(`${API}/app-manifests/${encodeURIComponent(code)}/conversions`, {}, { headers: headers(), timeout: 15000 });
  return { appId: String(data.id), privateKey: data.pem };
};

/** The app a key belongs to; fails when GitHub does not accept the key. */
export const appInfo = async (appId: string, privateKey: string) => {
  const { data } = await axios.get<{ name: string; html_url: string }>(`${API}/app`, { headers: headers(signAppJwt(appId, privateKey)), timeout: 15000 });
  return { name: data.name, installUrl: `${data.html_url}/installations/new` };
};

export interface InstalledRepository {
  installationId: string;
  owner: string;
  name: string;
  defaultBranch: string;
}

/** Every repository the app's installations give it access to. */
export const installationRepositories = async (): Promise<InstalledRepository[]> => {
  const app = await appCredentials();
  if (!app) return [];
  const appToken = signAppJwt(app.appId, app.privateKey);
  // shortcut: the first 100 installations and 300 repositories of each; page further when someone has more.
  const { data: installations } = await axios.get<Array<{ id: number }>>(`${API}/app/installations`, { headers: headers(appToken), params: { per_page: 100 }, timeout: 15000 });
  const found: InstalledRepository[] = [];
  for (const installation of installations) {
    const installationId = String(installation.id);
    const { data: access } = await axios.post<{ token: string }>(`${API}/app/installations/${installationId}/access_tokens`, {}, { headers: headers(appToken), timeout: 15000 });
    for (let page = 1; page <= 3; page++) {
      const { data } = await axios.get<{ repositories: Array<{ name: string; default_branch: string; owner: { login: string } }> }>(`${API}/installation/repositories`, {
        headers: headers(access.token),
        params: { per_page: 100, page },
        timeout: 15000,
      });
      found.push(...data.repositories.map((item) => ({ installationId, owner: item.owner.login, name: item.name, defaultBranch: item.default_branch })));
      if (data.repositories.length < 100) break;
    }
  }
  return found.sort((a, b) => `${a.owner}/${a.name}`.localeCompare(`${b.owner}/${b.name}`));
};
