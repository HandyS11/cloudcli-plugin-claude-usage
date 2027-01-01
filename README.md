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
- **Time zone picker** — reset times (`HH:MM`, with the date when it is not
  today) and the history's day boundaries follow the browser's time zone by
  default. Type part of a zone name in the header (`berlin`, `new york`) to pick
  another; clear it and press Enter to follow the browser again. The choice is
  remembered per browser.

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
  is expired (Claude Code renews it only while it runs) it asks you to send Claude
  a message. When there is no reading to show, the answer is still a 200 with the
  reason in `error`, because the host hides the body of error answers. The plan
  badge shows the plan's display name (e.g. "Ultra") from
  `https://api.anthropic.com/api/oauth/profile`
  (cached 1 hour per token), since the credentials file only holds internal codes
  like `max` / `max_20x`; those codes are the fallback and the badge's hover text.
- `GET /history?days=30&tz=Asia/Shanghai` — parses local session transcripts,
  including those of their subagents (deduped by message id), and aggregates tokens and
  estimated cost by day, model, and project. Days are calendar dates in `tz` (an IANA zone). When it is
  omitted or unknown to the server's Node, days are UTC dates; the response's
  `timeZone` says which zone was used, and the tab notes a fallback. What was read is kept in
  `~/.cache/cloudcli-claude-usage/`, so after a restart only new lines are parsed. The file
  there holds transcript paths, message ids, models, times, token counts and hashes that tell
  whether a transcript was rewritten, but no message text, and can be deleted at any time.
  (`$XDG_CACHE_HOME` replaces `~/.cache` only when you run the server yourself: CloudCLI does not
  pass it on to plugins.) Costs use a bundled price table; unknown models show "—".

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

Live plan limits are not available for this sign-in: the usage endpoint
answers setup tokens with HTTP 429. The token is only detected, never sent:
the live section says the limits aren't available for a setup-token sign-in
(instead of "No Claude Code credentials found"), and the history works as usual.

## Development

```bash
npm install
npm test        # tsc + node --test dist/
npm run lint    # ESLint + typescript-eslint + sonarjs rules
npm run dev     # tsc --watch
```

## License

MIT
