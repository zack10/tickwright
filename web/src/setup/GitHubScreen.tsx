import { FormEvent, useEffect, useState } from "react";
import { Setting, tokensLeft } from "../shared/allowance";
import { send, useRead } from "../shared/api";
import { fromGithub, newAppUrl } from "./github";
import { Needed } from "./Needed";

/** GET /api/setup/github: the app, or the manifest to create one, and what it is installed on. */
interface GitHub {
  app: { source: "env" | "page"; name: string; installUrl: string } | null;
  manifest: Record<string, unknown> | null;
  repositories: Array<{ installationId: string; owner: string; name: string; defaultBranch: string; connected: boolean }>;
}

export const GitHubScreen = ({ project }: { project?: string }) => {
  const [version, setVersion] = useState(0);
  const [returned, setReturned] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [organization, setOrganization] = useState("");
  const [appId, setAppId] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  // Read only after a code from GitHub has been stored, so the screen does not offer to create a second app meanwhile.
  const read = useRead<GitHub>(returned ? "/api/setup/github" : null, null, version);
  const data = read.data;
  const [chosen, setChosen] = useState(project);
  const { data: setting, error: unread } = useRead<Setting>(data?.app ? "/api/setup/model" : null, null, version);
  const projects = setting?.projects ?? [];
  const into = projects.find((item) => item.id === chosen) ?? projects[0];

  const attempt = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (failure) {
      setError((failure as Error).message);
    }
    setBusy(false);
    setVersion((current) => current + 1);
  };

  useEffect(() => {
    const back = fromGithub(window.location.search, sessionStorage.getItem("githubState"));
    sessionStorage.removeItem("githubState");
    // The code is a credential: out of the address bar and the history before anything else.
    if (window.location.search) window.history.replaceState(null, "", "/#/setup/github");
    if ("refused" in back) setError("That return from GitHub did not start in this tab. Start again.");
    if ("code" in back) attempt(() => send("/api/setup/github/app", { code: back.code })).then(() => setReturned(true));
    else setReturned(true);
  }, []);

  // Access is changed on GitHub, in another tab: the list is read again on the way back. A phone sends no focus, another window no visibility change.
  useEffect(() => {
    const back = () => {
      if (!document.hidden) setVersion((current) => current + 1);
    };
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    return () => {
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
    };
  }, []);

  const create = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const state = crypto.randomUUID();
    sessionStorage.setItem("githubState", state);
    const here = `${window.location.origin}/`;
    (form.elements.namedItem("manifest") as HTMLInputElement).value = JSON.stringify({ ...data?.manifest, redirect_url: here, setup_url: here });
    form.action = newAppUrl(organization.trim(), state);
    form.submit();
  };
  const paste = (event: FormEvent) => {
    event.preventDefault();
    attempt(async () => {
      await send("/api/setup/github/app", { appId: appId.trim(), privateKey });
      setPrivateKey("");
    });
  };
  const open = data?.repositories.filter((item) => !item.connected) ?? [];
  const connect = () =>
    attempt(async () => {
      for (const item of open.filter((repo) => picked.includes(`${repo.owner}/${repo.name}`)))
        await send("/api/setup/github/repository", { installationId: item.installationId, owner: item.owner, name: item.name, projectId: into?.id });
      setPicked([]);
    });

  return (
    <main className="narrow">
      <p className="crumbs"><a href="#/setup">← Setup</a></p>
      <h1>Connect GitHub</h1>
      <p className="muted">Tickwright works through a GitHub App that belongs to you.</p>
      {(error || read.error || unread) && <p role="alert" className="notice danger">{error || read.error || unread}</p>}
      {!data && !read.error && <p className="muted">Reading…</p>}

      {data && !data.app && (
        <>
          <form className="card form" method="post" onSubmit={create}>
            <h2>Create your GitHub App</h2>
            <p className="muted">GitHub opens, shows what the app may do (contents, pull requests and issues: write; checks and job logs: read) and asks you to confirm.</p>
            <label>
              Organization (optional)
              <input type="text" placeholder="Empty: your own account" value={organization} onChange={(event) => setOrganization(event.target.value)} />
            </label>
            <input type="hidden" name="manifest" />
            <button type="submit" className="action primary" disabled={busy}>
              Create app on GitHub
            </button>
          </form>
          <form className="card form" onSubmit={paste}>
            <h2>Or use an app you already have</h2>
            <label>
              App ID
              <input type="text" inputMode="numeric" aria-required="true" value={appId} onChange={(event) => setAppId(event.target.value)} />
            </label>
            <label>
              Private key
              <textarea rows={5} autoComplete="off" spellCheck={false} aria-required="true" value={privateKey} onChange={(event) => setPrivateKey(event.target.value)} placeholder="-----BEGIN RSA PRIVATE KEY-----" />
            </label>
            <button type="submit" className="action" disabled={busy || !appId || !privateKey}>
              Save app
            </button>
            <Needed missing={[...(appId ? [] : ["App ID"]), ...(privateKey ? [] : ["Private key"])]} />
          </form>
        </>
      )}

      {data?.app && (
        <section className="card form">
          <h2>Choose repositories</h2>
          <p className="muted">
            App: {data.app.name}
            {data.app.source === "env" ? " (set in the server's environment)" : ""}. Only repositories the app has access to are listed.
          </p>
          {data.repositories.map((item) => {
            const full = `${item.owner}/${item.name}`;
            return (
              <label key={full} className="pick">
                <input type="checkbox" disabled={item.connected} checked={item.connected || picked.includes(full)} onChange={(event) => setPicked(event.target.checked ? [...picked, full] : picked.filter((name) => name !== full))} />
                <span>{full}</span>
                {item.connected && <span className="chip ok">Connected</span>}
              </label>
            );
          })}
          {!data.repositories.length && <p className="empty">The app is not installed on any repository yet.</p>}
          {projects.length > 1 && open.length > 0 && (
            <>
              <label>
                Add to project
                <select value={into.id} disabled={busy} onChange={(event) => setChosen(event.target.value)}>
                  {projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
              <div className="preview">
                <strong>{into.name}</strong>
                <span className="muted">Model: {into.model ?? "none yet, its tickets cannot start"}</span>
                <span className="muted">Tokens: {tokensLeft(into, setting!.limits.run)}</span>
              </div>
            </>
          )}
          <button type="button" className="action primary" disabled={busy || !picked.length || !setting} onClick={connect}>
            Connect {picked.length || ""} {picked.length === 1 ? "repository" : "repositories"}
          </button>
          {data.repositories.some((item) => !item.connected) && <Needed missing={picked.length ? [] : ["tick at least one repository"]} />}
          <a className="action" href={data.app.installUrl} target="_blank" rel="noreferrer">
            Change access on GitHub
          </a>
        </section>
      )}
    </main>
  );
};
