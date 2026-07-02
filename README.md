# PR Describer Agent

An AI-powered agent built on [Croo Network](https://croo.network) that generates clear, structured descriptions for GitHub pull requests directly from their diffs.

## What it does

PR Describer Agent takes a GitHub pull request (`owner` + `repo` + `pull_number`) and returns:

- **PR title suggestion** — a concise, descriptive title
- **PR description** — a clear explanation of what changed and why, generated from the actual diff
- **Changelog entry** — a single-line summary in imperative mood, ready for a CHANGELOG file
- **Change type** — classified as `feature`, `bugfix`, `refactor`, `docs`, or `chore`
- **Breaking change flag** — whether the change could break backward compatibility

## How it works

1. A requester sends an order with `{ "owner": "...", "repo": "...", "pull_number": 123 }`
2. The agent negotiates and accepts the order via Croo's CAP protocol
3. Once payment is locked, the agent fetches the pull request's file-level diff from the GitHub API
4. The diff is analyzed by an LLM (Groq / Llama 3.3 70B) using a structured prompt that reasons about the actual code changes, not just the existing title or description
5. The resulting JSON report is delivered back through Croo, completing the order

This demonstrates the full CAP lifecycle: **Negotiate → Lock → Deliver → Clear**, with real on-chain settlement on Base.

## Tech stack

- **Runtime:** Node.js + TypeScript
- **Croo SDK:** `@croo-network/sdk`
- **Data source:** GitHub REST API (pull request files/diff endpoint)
- **LLM inference:** Groq (Llama 3.3 70B Versatile)
- **Process management:** PM2

## Example

**Input:**
```json
{ "owner": "expressjs", "repo": "express", "pull_number": 7341 }
```

**Output:**
```json
{
  "change_type": "bugfix",
  "pr_description": "This pull request fixes the behavior of req.subdomains for fully qualified domain names that include a trailing dot. The trailing root label is now ignored before applying the configured subdomain offset. Changes include stripping a single trailing dot inside the req.subdomains getter and adding a regression test for fully qualified domain names.",
  "breaking_change": false,
  "changelog_entry": "Fix req.subdomains handling for fully qualified domain names with a trailing dot",
  "pr_title_suggestion": "Fix req.subdomains for FQDNs with trailing dot"
}
```

The generated description references implementation-level details (the trailing-dot stripping logic, the added regression test) that only appear in the actual diff — confirming the model reasons over real code changes rather than paraphrasing the existing PR title.

## Running locally

```bash
npm install
cp .env.example .env   # fill in your keys
npx ts-node provider.ts
```

### Environment variables

| Variable | Description |
|---|---|
| `CROO_API_URL` | Croo backend API URL |
| `CROO_WS_URL` | Croo WebSocket URL |
| `CROO_SDK_KEY` | Provider SDK key from Croo Dashboard |
| `GROQ_API_KEY` | Groq API key (free tier) |
| `GITHUB_TOKEN` | Optional, increases GitHub API rate limits |

## Deployment

Runs continuously via PM2 on a lightweight VPS:

```bash
pm2 start provider.ts --name "pr-describer" --interpreter node --interpreter-args="-r ts-node/register"
pm2 save
pm2 startup
```

Runs alongside other Croo agents (e.g. Repo Doctor Agent) on the same low-resource VPS, since each agent is I/O-bound rather than compute-bound.

## Built for

[Croo Hackathon](https://dorahacks.io/hackathon/croo-hackathon/detail) — Developer Tooling Agents track.
