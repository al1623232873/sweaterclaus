# SweaterClaus ’97

Fly.io Hack-mas 2026 · Ugliest Sweater Prize entry

Enter a public GitHub `owner/repo` to get Santa’s roast, ten engineering checks, a remediation checklist and a downloadable 880 × 620 Fair Isle sweater. Turn the ugliness dial up to 11. Snow is optional. The Web Audio music box starts muted.

## Run locally

Use Node.js 24+ or Node.js 22.16+ on the 22.x line with built-in `node:sqlite` and npm. From the project root, run `npm ci`, `npm run build` and `npm start`. Open [localhost:8080](http://127.0.0.1:8080). Set `SWEATER_MODE=demo` for guaranteed offline fixtures. With no configuration, discovery runs automatically and the server binds to loopback.

- `auto` discovers GitHub and Box independently. `live` also requires an operator key even when discovery finds no gateways. Only audits sourced from live GitHub can produce real writes. With Box alone, live Box is a read-only preview. If a provider change conflicts with an active approval, repeat **Sync** after the write finishes.
- Demo audits are deterministic simulations for any valid slug. The three seeded examples score 92, 88 and 54. A live audit reads public metadata, root entries, workflows, up to 10 commits, one page of open issues excluding PRs, five releases and up to 64 KiB of README. GitHub’s open-item total can include PRs.
- Scoring weights are README 10, license 10, CI 12, tests 12, security 12, commits 10, releases 8, issues 8, onboarding 8 and zero-secret hygiene 10. The thresholds for Borderline, Nice List and Extra Nice are 45, 65 and 85. These are sampled signals. Repository contents and license terms still need review.

## Run on Fly Sprites 2

Place the project in `/home/sprite/sweaterclaus` on your Sprite. Grant the Sprite access to the GitHub and Box connectors in the Fly dashboard. Review their access policies and limit writes to your chosen destinations. See [Fly’s connector guide](https://docs.fly.io/sprites/sprites-2/connectors) and [service instructions](https://docs.fly.io/sprites/sprites-2/move-from-sprites-1).

Inside the Sprite, run these commands. Review `.env` before starting, especially `GITHUB_TARGET_REPO` and `BOX_WATCH_FOLDER_ID`. The example enables public read-only audits and binds to `0.0.0.0:8080`.

```sh
cd /home/sprite/sweaterclaus
npm ci
npm run build
cp -n .env.example .env
sprite-env connectors find github
sprite-env connectors find box
sprite-env services create http --http-port 8080 --restart always -- /bin/sh -lc 'cd /home/sprite/sweaterclaus && npm start'
```

To publish the [Sprite’s short URL](https://docs.fly.io/sprites/concepts/services), substitute your organization slug and run this from your authenticated workstation.

```sh
flyctl sprites config update -o <org> sweaterclaus --url-auth public
```

## Public access and approvals

- The app reads `connector.gateway_base_url` from connected responses or validated `GITHUB_GATEWAY_BASE_URL` and `BOX_GATEWAY_BASE_URL` overrides. The gateway supplies OAuth outside the VM. Clients never send `Authorization` or follow redirects. The startup guard checks the environment, `.env`, `.env.local`, `.env.production` and `box_config.json`.
- `SWEATER_PUBLIC_VIEW=1` allows six visitor audits per client address and 30 total per minute per server. On Sprites the limiter uses a valid `fly-client-ip`. Otherwise it uses the socket address. Authenticated operators bypass both limits. Audits only read from GitHub. Audited slugs, results, proposed payloads and ledger details are public. The 15 custom slots evict the oldest repository without an active write. Completed decisions survive refreshes and eviction.
- For live, public-view or public-host writes, read `data/operator.key` privately on the Sprite and enter it under **Approval Stockings**. The browser holds it in memory and sends `x-sweaterclaus-key` to the app. Approve, reject, sync and demo reset require it. Local private demo mode allows keyless simulation. Reset is limited to demo mode.
- Review each destination. Approval opens an issue in `GITHUB_TARGET_REPO` (default `al1623232873/ops-compliance`) or uploads an SVG and Markdown receipt under `SweaterClaus-Receipts/` in `BOX_WATCH_FOLDER_ID` (default `0`). Both archive files contain the action ID. Retries keep the original audit and skip completed uploads. The dashboard download uses the displayed audit version. Refresh the page if a newer audit has replaced it.
- Keep `SWEATER_DATA_DIR` on durable disk outside the web root. The durable state set consists of `state.json`, `audit-ledger.ndjson` and `audit-ledger.hwm.json`. Back them up together with workers stopped and preserve any pending `tx.journal.json` for recovery. **Re-Verify** checks the SHA-256 chain and high-water mark. Keep a trusted external backup to detect coordinated rollback.
- Workers serialize disk changes through a SQLite transaction in `.sweaterclaus.lock.sqlite`. Use a filesystem with SQLite locking support. During the 60-second claim, writes may start only in the first 45 seconds. All workers, including threads sharing a PID, honor the full 75-second recovery window. Sync replaces untouched drafts when gateways change. Attempted actions retain their original gateway and target. Repository labels identify the saved data source even if workers discover different connectors.
- The ledger stores the frozen proposal once per action, its SHA-256 payload hash, and subsequent decisions and receipts. Restoring an older snapshot recovers missing actions and retires stale drafts for the same repository, action kind and live/demo mode. A demo reset clears simulated decisions from the active queue and preserves live history.
- For legacy ledgers without embedded proposal snapshots, upgrade with the matching `state.json` before attempting rollback recovery.
- Timeouts, missing or mismatched receipt IDs and interrupted writes with unknown outcomes become **uncertain**. Check the remote destination first. Choose **Reject** to close the action or **Confirm retry** to try again. The API requires `{"confirmUncertainRetry":true}` for that retry.

## Verify

Run `npm run typecheck`, `npm test`, `npm run build` and `npm run verify:e2e`. The last step needs Python 3 with Playwright and Chrome, Edge or Playwright Chromium installed. It uses a temporary demo directory, port 18086, both viewport sizes and every dial level. Four PNGs land in `artifacts/`.

MIT · Music box adapted from J. Pierpont’s public-domain [The One Horse Open Sleigh](https://www.loc.gov/item/2023812429/) (Oliver Ditson, 1857), Library of Congress, Music Division.
