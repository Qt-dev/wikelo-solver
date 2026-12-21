const workflowsByCron = new Map([
  ["15 */6 * * *", "refresh-uex.yml"],
  ["30 3 * * *", "sync-scunpacked.yml"],
]);

export default {
  async scheduled({ cron }, env) {
    const workflow = workflowsByCron.get(cron);
    if (!workflow) throw new Error(`Unrecognized sync schedule: ${cron}`);
    if (!env.GITHUB_DISPATCH_TOKEN) throw new Error("GITHUB_DISPATCH_TOKEN is required.");

    const response = await fetch(
      `https://api.github.com/repos/Qt-dev/wikelo-solver/actions/workflows/${workflow}/dispatches`,
      {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
          "Content-Type": "application/json",
          "User-Agent": "wikelo-sync-scheduler",
          "X-GitHub-Api-Version": "2026-03-10",
        },
        body: JSON.stringify({ ref: "master" }),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      },
    );

    if (!response.ok) {
      throw new Error(`GitHub dispatch for ${workflow} failed (HTTP ${response.status}).`);
    }
    console.info(`GitHub accepted dispatch for ${workflow}.`);
  },
};
