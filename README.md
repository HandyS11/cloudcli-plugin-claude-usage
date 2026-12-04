<div align="center">
  <img src="https://raw.githubusercontent.com/siteboon/claudecodeui/main/public/logo.svg" alt="CloudCLI" width="64" height="64">
  <h1>Claude Usage</h1>
  <p>A Claude Code usage plugin for <a href="https://cloudcli.ai">CloudCLI Cloud</a> and <a href="https://github.com/siteboon/claudecodeui">CloudCLI UI</a></p>
</div>

<p align="center">
  <a href="https://cloudcli.ai">CloudCLI Cloud</a> · <a href="https://discord.gg/buxwujPNRE">Discord</a> · <a href="https://github.com/siteboon/claudecodeui/issues">Bug Reports</a> · <a href="https://cloudcli.ai/docs/plugin-overview">Plugin Docs</a>
</p>

<p align="center">
  <a href="https://cloudcli.ai"><img src="https://img.shields.io/badge/☁️_CloudCLI_Cloud-Try_Now-0066FF?style=for-the-badge" alt="CloudCLI Cloud"></a>
  <a href="https://discord.gg/buxwujPNRE"><img src="https://img.shields.io/badge/Discord-Join%20Community-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Join our Discord"></a>
</p>

---

![Claude Usage plugin running in a CloudCLI tab: plan-limit gauges, 30-day token chart, and per-model/per-project cost breakdowns](banner.png)

# Claude Usage — CloudCLI Plugin

Shows the current usage of Claude Code in a CloudCLI tab:

- **Live plan limits** — session (5h window), weekly, and per-model utilization
  gauges with severity coloring and reset countdowns, straight from the same
  endpoint that powers Claude Code's `/usage` screen. Auto-refreshes every
  5 minutes (the endpoint is strictly rate-limited, see below).
- **30-day history** — daily token bar chart, totals (tokens / estimated cost /
  sessions), and per-model / per-project breakdowns, parsed locally from
  `~/.claude/projects/**/*.jsonl` transcripts.

## Installation

Open **Settings > Plugins** in CloudCLI UI, paste this repository's URL, and
click **Install**. Or manually:

```bash
git clone https://github.com/HandyS11/cloudcli-plugin-claude-usage.git ~/.claude-code-ui/plugins/claude-usage
cd ~/.claude-code-ui/plugins/claude-usage
npm install && npm run build
```

## How it works

The backend subprocess (`dist/server.js`) exposes two endpoints via the host's
RPC proxy:

- `GET /live` — reads the OAuth token from `~/.claude/.credentials.json` and
  calls `https://api.anthropic.com/api/oauth/usage` (cached 5 minutes). It never
  writes to the credentials file and never uses the refresh token; if the token
  is expired it asks you to run `claude` to refresh it. The plan badge shows the
  plan's display name (e.g. "Ultra") from `https://api.anthropic.com/api/oauth/profile`
  (cached 1 hour per token), since the credentials file only holds internal codes
  like `max` / `max_20x`; those codes are the fallback and the badge's hover text.
- `GET /history?days=30` — parses local session transcripts (deduped by message
  id, cached by file mtime) and aggregates tokens and estimated cost by day,
  model, and project. Costs use a bundled price table; unknown models show "—".

Both sections fail independently — no credentials still shows history, and
vice-versa.

> **Note:** the usage endpoint is unofficial and may change; the live section
> degrades gracefully if it does.

### Rate limiting

The usage endpoint allows only a handful of requests per window, and that
budget is shared with Claude Code's own `/usage` screen and statusline (see
[anthropics/claude-code#30930](https://github.com/anthropics/claude-code/issues/30930)).
To stay well under it, the plugin:

- calls the endpoint at most once every 5 minutes, no matter how many tabs are
  open or how often you click refresh (concurrent requests share one call);
- on HTTP 429 honors `Retry-After` when present, otherwise backs off
  5 → 10 → 20 → 40 → 60 minutes between attempts;
- keeps showing the last good reading (marked as stale, with the reason) while
  it waits, instead of blanking the gauges.

### Signing in with a setup token

Servers and containers often sign Claude Code in with `CLAUDE_CODE_OAUTH_TOKEN`
(a long-lived token from `claude setup-token`) and have no
`~/.claude/.credentials.json`. When that file is missing, the plugin looks for the
token in:

1. its own environment;
2. `env.CLAUDE_CODE_OAUTH_TOKEN` in `$CLAUDE_CONFIG_DIR/settings.json`
   (default `~/.claude/settings.json`). CloudCLI starts plugin servers without
   the variable, so if you only pass it to the CloudCLI process, add it there too.

The value `empty` counts as unset. If the credentials file exists, it is used
as before and the token is ignored.

The usage endpoint answers setup tokens with HTTP 429 every time, so with a
token the plugin sends a minimal Messages API request instead (Haiku,
`max_tokens: 1`) and reads the `anthropic-ratelimit-unified-5h-*` and `-7d-*`
response headers. This request goes through the same 5-minute cache and 429
backoff as above, and each one uses a few tokens of your plan. Like the usage
endpoint, a 5xx answer (e.g. 529 overloaded) is retried after 30 seconds.

Limitations with a setup token:

- only the **Session (5h)** and **Weekly (all models)** gauges are shown; the
  headers carry no per-model weekly limits;
- there is no plan badge: a setup token carries no plan information, and the
  profile endpoint is not called for it (setup tokens are scoped to inference);
- the request names a fixed model (`claude-haiku-5-5`, in `src/oauth-token.ts`);
  once that model is retired the gauges show an HTTP error until it is updated.

## Development

```bash
npm install
npm test        # tsc + node --test dist/
npm run lint    # ESLint + typescript-eslint + sonarjs rules
npm run dev     # tsc --watch
```

## License

MIT
