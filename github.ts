import type { AppConfig } from "./types.js";

const GITHUB_API = "https://api.github.com";

function ghHeaders(token: string): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "github-telegram-ai-agent-render",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

export async function exchangeCodeForToken(
  code: string,
  redirectUri: string,
  config: AppConfig
): Promise<string> {
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      client_id: config.githubClientId,
      client_secret: config.githubClientSecret,
      code,
      redirect_uri: redirectUri,
    }),
  });
  const data = (await res.json()) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || "Failed to exchange OAuth code");
  }
  return data.access_token;
}

export async function getGitHubUser(token: string): Promise<{ login: string }> {
  const res = await fetch(`${GITHUB_API}/user`, { headers: ghHeaders(token) });
  if (!res.ok) throw new Error(`Failed to fetch GitHub user: ${res.status}`);
  return (await res.json()) as { login: string };
}

export async function getDefaultBranch(token: string, repo: string): Promise<string> {
  const res = await fetch(`${GITHUB_API}/repos/${repo}`, { headers: ghHeaders(token) });
  if (!res.ok) throw new Error(`Repository not accessible (${repo}): ${res.status}`);
  const data = (await res.json()) as { default_branch: string };
  return data.default_branch;
}

async function getBranchSha(token: string, repo: string, branch: string): Promise<string> {
  const res = await fetch(
    `${GITHUB_API}/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`,
    { headers: ghHeaders(token) }
  );
  if (!res.ok) throw new Error(`Branch not found (${branch}): ${res.status}`);
  const data = (await res.json()) as { object: { sha: string } };
  return data.object.sha;
}

export async function createBranch(
  token: string,
  repo: string,
  baseBranch: string,
  newBranch: string
): Promise<void> {
  const baseSha = await getBranchSha(token, repo, baseBranch);
  const res = await fetch(`${GITHUB_API}/repos/${repo}/git/refs`, {
    method: "POST",
    headers: { ...ghHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({ ref: `refs/heads/${newBranch}`, sha: baseSha }),
  });
  if (!res.ok) {
    throw new Error(`Failed to create branch ${newBranch}: ${res.status} ${await res.text()}`);
  }
}

async function getExistingFileSha(
  token: string,
  repo: string,
  filePath: string,
  branch: string
): Promise<string | undefined> {
  const cleanPath = filePath.replace(/^\/+/, "");
  const res = await fetch(
    `${GITHUB_API}/repos/${repo}/contents/${cleanPath}?ref=${encodeURIComponent(branch)}`,
    { headers: ghHeaders(token) }
  );
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`Failed checking file ${cleanPath}: ${res.status}`);
  const data = (await res.json()) as { sha?: string };
  return data.sha;
}

export async function upsertFile(params: {
  token: string;
  repo: string;
  path: string;
  content: string;
  message: string;
  branch: string;
}): Promise<{ htmlUrl: string; commitSha: string }> {
  const cleanPath = params.path.replace(/^\/+/, "");
  const sha = await getExistingFileSha(params.token, params.repo, cleanPath, params.branch);

  const res = await fetch(`${GITHUB_API}/repos/${params.repo}/contents/${cleanPath}`, {
    method: "PUT",
    headers: { ...ghHeaders(params.token), "Content-Type": "application/json" },
    body: JSON.stringify({
      message: params.message,
      content: Buffer.from(params.content, "utf8").toString("base64"),
      branch: params.branch,
      ...(sha ? { sha } : {}),
    }),
  });

  if (!res.ok) {
    throw new Error(`Failed to commit ${cleanPath}: ${res.status} ${await res.text()}`);
  }

  const data = (await res.json()) as {
    content: { html_url: string };
    commit: { sha: string };
  };
  return { htmlUrl: data.content.html_url, commitSha: data.commit.sha };
}

export async function createPullRequest(params: {
  token: string;
  repo: string;
  head: string;
  base: string;
  title: string;
  body: string;
}): Promise<string> {
  const res = await fetch(`${GITHUB_API}/repos/${params.repo}/pulls`, {
    method: "POST",
    headers: { ...ghHeaders(params.token), "Content-Type": "application/json" },
    body: JSON.stringify({
      title: params.title,
      head: params.head,
      base: params.base,
      body: params.body,
    }),
  });
  if (!res.ok) {
    throw new Error(`Failed to open PR: ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { html_url: string };
  return data.html_url;
}
