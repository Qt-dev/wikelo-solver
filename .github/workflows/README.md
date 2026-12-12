# Data-sync configuration

The jobs run on GitHub-hosted runners. The dedicated `wikelo-sync-scheduler` Cloudflare Worker dispatches both workflows on `master` so scheduling continues during periods of repository inactivity.

- Actions secret `WIKELO_IMPORT_SECRET`: the same value used by the deployed Worker.
- Actions variable `WIKELO_SYNC_ORIGIN`: the HTTPS origin for this app, without a trailing slash (for example `https://site.<account>.workers.dev`).
- Actions secrets `UEX_HEALTHCHECK_URL` and `SCUNPACKED_HEALTHCHECK_URL`: the HTTPS success-ping URL for each Healthchecks.io check. Configure the checks in UTC with the cron expressions below and a 60-minute grace period. Enable email notifications to the maintainer.

| Job | UTC cron |
| --- | --- |
| Refresh UEX prices | `15 */6 * * *` |
| Sync SCUnpacked Wikelo data | `30 3 * * *` |

## Restore and cut over

1. Re-enable both workflows in GitHub Actions if disabled. Use **Run workflow** on `master` and confirm each signed request succeeds. To recover a missed sync after cutover, use the same manual trigger.
2. Create a fine-grained GitHub token limited to `Qt-dev/wikelo-solver` with **Actions: Read and write**. Set its expiration and schedule a rotation before that date.
3. Configure both Healthchecks secrets and land the workflow changes on `master` before turning on the Cloudflare schedules. Test a missed-ping alert with a temporary Healthchecks check using the same notification channel.
4. Deploy the dedicated Worker with `npx wrangler deploy --config wrangler.sync-scheduler.jsonc` and set its token interactively with `npx wrangler secret put GITHUB_DISPATCH_TOKEN --config wrangler.sync-scheduler.jsonc`. Use the same `secret put` command to rotate the token and revoke the old token after checking that dispatch still works.
5. Check Cloudflare Workers Logs for accepted dispatches, GitHub Actions for successful production runs, and Healthchecks for a success ping from each job. A missing ping can indicate a missed dispatch, a failed job, or a failed ping. Compare the three records to locate the failure.
