const repositoryId = 237606487;
const installedRepositoryId = 1359135665;
const pullRequestUrl = "https://api.github.com/repos/PhilBarnett/BmIdempiere/pulls/29";

// The existing App key stays in Business MCP. The staging coordinator receives
// only the fixed public PR fields and safe provider diagnostics, never a token.
// Mint only for the already-selected MCP repository. GitHub installations also
// include read-only public repository access; do not add BmIdempiere with write permissions.
export async function readCurtainGithubPullRequest(
	createJwt: () => Promise<string>,
	installationId: string,
	fetcher: typeof fetch = fetch,
) {
	if (installationId !== "160530258") throw new Error("Unexpected Blindmotion GitHub installation");
	const headers = (token: string) => ({
		Authorization: "Bearer " + token,
		Accept: "application/vnd.github+json",
		"User-Agent": "Blindmotion-Curtain-Readiness",
		"X-GitHub-Api-Version": "2022-11-28",
	});
	const issued = await fetcher("https://api.github.com/app/installations/" + installationId + "/access_tokens", {
		method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000),
		headers: { ...headers(await createJwt()), "Content-Type": "application/json" },
		body: JSON.stringify({ repository_ids: [installedRepositoryId], permissions: { pull_requests: "read" } }),
	});
	if (!issued.ok) throw new Error("Blindmotion GitHub App cannot issue existing-installation read-only access (HTTP " + issued.status + ")");
	const credential = await issued.json() as { token?: string };
	if (!credential.token) throw new Error("GitHub App read-only token issuance unconfirmed");
	const response = await fetcher(pullRequestUrl, {
		method: "GET", redirect: "manual", signal: AbortSignal.timeout(15000), headers: headers(credential.token),
	});
	const diagnostics: Record<string, string> = {};
	for (const name of ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "retry-after", "x-github-request-id"]) {
		const value = response.headers.get(name);
		if (value && /^[A-Za-z0-9:_.-]{1,100}$/.test(value)) diagnostics[name] = value;
	}
	let record = null;
	if (response.ok) {
		const data = await response.json() as any;
		if (data.html_url !== "https://github.com/PhilBarnett/BmIdempiere/pull/29" || data.number !== 29 ||
			typeof data.draft !== "boolean" || typeof data.merged !== "boolean" ||
			!['open', 'closed'].includes(data.state) || !/^[a-f0-9]{40}$/.test(data.head?.sha)) {
			throw new Error("Authenticated curtain PR identity or state unconfirmed");
		}
		record = { html_url: data.html_url, number: 29, state: data.state, draft: data.draft,
			merged: data.merged, head: { sha: data.head.sha } };
	}
	return { authentication: "github_app_installation", repositoryId, checkedAt: new Date().toISOString(),
		status: response.status, headers: diagnostics, record };
}
