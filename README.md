# Helmsman – AI browser agent

Let ChatGPT, Claude, Cursor or any MCP client drive **your own Chrome**: your real tabs and the accounts you're already signed in to. It reads pages, clicks, types and fills forms, including inside cross-origin iframes, closed shadow DOM and canvas apps such as Google Sheets.

- **Cloud (free):** one MCP URL for ChatGPT, served from Cloudflare Workers.
- **Local:** an MCP server on your machine for Claude Desktop, Cursor, Claude Code, VS Code and Codex CLI. No account needed.
- **Parallel:** several AI agents at once, each in its own Chrome tab group, named by the agent after its task. Agents cannot take each other's tabs.
- **User-controlled:** full browser access, an audit log, secret masking and a visible Stop button.

Tiếng Việt: [hướng dẫn 10 phút](docs/san-sang.md) · [tài liệu đầy đủ](docs/huong-dan.md)

---

## Quick start

### ChatGPT (cloud)

1. Download the extension from **https://chrome-mcp-agent.chrome-mcp-agent.workers.dev/**, unzip it, and load it in Chrome:
   1. Open `chrome://extensions`.
   2. Turn on **Developer mode**.
   3. Click **Load unpacked** and pick the unzipped folder.
2. Click the Helmsman icon, then **Connect**. Copy the connection code it shows (e.g. `K7QX2-MN4PD`).
3. In ChatGPT, open **Settings → Apps & Connectors → Advanced**, turn on **Developer mode** and click **Create**:
   - **URL:** `https://chrome-mcp-agent.chrome-mcp-agent.workers.dev/mcp`
   - **Authentication:** OAuth
   - When the consent page asks, paste your connection code.
4. Ask ChatGPT, for example: *"Open my Gmail tab and summarize the 5 newest emails."*

Add `?profile=core` to the URL for a slim set of 15 tools, which uses fewer tokens.

### Claude Desktop, Cursor, Claude Code, VS Code, Codex CLI (local)

Turn on **Local mode** in the popup, then add this server to your client. It needs Node 20+ and nothing to install:

```json
{
  "mcpServers": {
    "helmsman": {
      "command": "npx",
      "args": ["-y", "--package=https://chrome-mcp-agent.chrome-mcp-agent.workers.dev/helmsman-mcp.tgz", "helmsman-mcp"]
    }
  }
}
```

Claude Code: `claude mcp add helmsman -- npx -y --package=https://chrome-mcp-agent.chrome-mcp-agent.workers.dev/helmsman-mcp.tgz helmsman-mcp`

Cloud and local can be used at the same time.

### Several Chrome profiles

If you use Helmsman in more than one Chrome profile (for example work and personal), name each profile in its popup (**Profile label**: lowercase letters, digits and dashes, e.g. `work`, `personal`; labels must be different). Then bind each MCP entry to exactly one profile; the agent never chooses.

- **Local mode:** one entry per profile, with `HELMSMAN_TARGET` in its `env`. Set `HELMSMAN_EXTENSION_ID` too, and restart any Helmsman local server that was started before you upgraded.

  ```json
  {
    "mcpServers": {
      "helmsman-work": {
        "command": "npx",
        "args": ["-y", "--package=https://chrome-mcp-agent.chrome-mcp-agent.workers.dev/helmsman-mcp.tgz", "helmsman-mcp"],
        "env": { "HELMSMAN_TARGET": "work" }
      },
      "helmsman-personal": {
        "command": "npx",
        "args": ["-y", "--package=https://chrome-mcp-agent.chrome-mcp-agent.workers.dev/helmsman-mcp.tgz", "helmsman-mcp"],
        "env": { "HELMSMAN_TARGET": "personal" }
      }
    }
  }
  ```

- **Cloud mode:** add the connector twice under different names (`helmsman-work`, `helmsman-personal`) and authorize each with that profile's connection code. The consent page shows the profile label that code belongs to; check it is the profile you mean (the label is a name the Chrome chose, not proof of identity).

With several profiles connected and no `HELMSMAN_TARGET`, calls fail with a message that lists the labels and run nothing. With a single profile you do not need to set anything. A named profile prefixes its tab groups (`[work] …`) and every result starts with a `Profile: work` line. Any process on the machine can still reach the local server's `/peer` endpoint, as before.

---

## What it can do

| Area | Tools |
|---|---|
| Tabs and navigation | `browser_tabs`, `browser_navigate`, `browser_windows` |
| Reading | `browser_snapshot` (accessibility tree with stable refs across all frames; full, diff, scoped or interactive-only), `browser_read_more`, `browser_get_text`, `browser_find`, `browser_extract` (links, tables, forms, headings) |
| Acting | `browser_click`, `browser_hover`, `browser_type`, `browser_fill_form`, `browser_select_option`, `browser_press_key`, `browser_scroll`, `browser_drag`, `browser_mouse_xy` (canvas apps), `browser_select_text`, `browser_clipboard` |
| Files and media | `browser_file_upload`, `browser_download`, `browser_screenshot` (CSS-pixel coordinates; `filename` also saves a JPEG to Downloads and returns its path, e.g. to attach to a ticket), `browser_pdf` |
| Page state | `browser_wait_for` (text, selector, network idle), `browser_handle_dialog`, `browser_evaluate`, `browser_emulate` (device, color scheme, reduced motion, forced colors, contrast, timezone, geolocation, CPU throttling, extra headers, network), `browser_cookies`, `browser_history` |
| DevTools-style debugging | `browser_network_requests` (one line per request with an id; pass `id` for headers, timing and the response body), `browser_console_messages` (stack frames, type filter, paging, repeats collapsed to `×N`; `id` for the full stack), `browser_css_styles` (computed styles and the matching CSS rules with `file:line` for a snapshot ref), `browser_network_mock` (fake, fail or delay requests of one tab to test error states), `browser_screencast` (record a short GIF of a tab to Downloads) |
| Human in the loop | `browser_request_user` (last resort: a picture CAPTCHA, a code sent to the user's phone), `browser_done` (the agent ends its session: cursor, bar and Chrome's debugging bar go away at once; with `closeTabs: true` it also closes the tabs it opened itself, never yours) |
| Power features | `browser_secrets_list` (vault: the model types `{{secret:NAME}}` and never sees the value), `browser_workflow` (record and replay, also exposed as MCP prompts) |

How it works:
- **Real input.** Clicks and typing go through the Chrome DevTools Protocol, so pages see trusted events. When Chrome misroutes input into nested cross-site frames, it falls back to DOM events inside that frame.
- **Visible cursor.** An animated cursor glides to every target, and a Stop button stays on the page.
- **Parallel and isolated.** Calls on different tabs run in parallel; calls on the same tab run in order.
  - **One agent per session.** Every local server process (each Claude Code, Codex or Cursor session) is its own agent, even when several share one MCP config and folder.
  - **Self-named tab groups.** Each agent has its own tab group, titled with a name the agent picks for its task (`browser_tabs` `name`). Until it picks one, the group shows its working folder, with `·2` added when another agent already uses that title.
  - **No tab stealing.** A tab another agent is working in is refused. An agent's tabs are released after 10 minutes without a call.
  - **Per-agent Stop.** The on-page Stop button stops only the agent working in that tab.

## Safety

Everything is enforced in the extension, so it applies to every MCP client.

- **Full browser access:** the connected AI can navigate, read, click, type, upload and download across websites without permission-mode prompts. Agents are told to finish tasks themselves:
  - logging in with credentials from chat or the secret vault;
  - ticking CAPTCHA checkboxes.
- **No Chrome permission prompts:** for the sites an agent opens, Chrome's own prompts that are still on "ask" are answered automatically. Multiple downloads, clipboard and location are allowed; notifications, camera and microphone are blocked. A choice you already made for a site is never changed.
- **Human handback, last resort:** `browser_request_user` is for steps only a person can do, such as a picture CAPTCHA, a code sent to your phone or a hardware key.
- **Technical upload limit:** files over 25 MB are rejected.

- **DevTools tools are bounded:** request/response headers named `Authorization`, `Cookie` and `Set-Cookie` read `[hidden]` unless asked for. `browser_network_mock` allows 10 rules per tab, each lasting 10 minutes, is cleared by `clear`, `browser_done`, Stop and tab close, and every result from a mocked tab says "Mocks active". `browser_screencast` saves GIFs only to Downloads (never returns image data) and, unlike screenshots, its clips are **not** masked.
- **Prompt-injection hardening:** page content is wrapped as untrusted and hidden text is stripped.
- **Secrets stay hidden:** values are redacted from every result, and screenshots and PDFs are masked.
- **Audit log** of every call, kept locally and exportable.
- **Stop:** press Stop on the page to end the current task; the next request works normally.

## Architecture

```
ChatGPT ──MCP + OAuth──► Cloudflare Worker ──► Durable Object (per Chrome) ──WebSocket──► extension
Claude / Cursor ──stdio MCP──► local server (127.0.0.1) ──────────────────────WebSocket──► extension
```

| Path | What it is |
|---|---|
| `worker/` | Cloudflare Worker: MCP endpoint, OAuth 2.1, connection-code pairing, per-device Durable Object relay (hibernating WebSockets), landing and privacy pages |
| `local/` | Local stdio MCP server and loopback WebSocket bridge, shipped as one bundled file |
| `extension/` | Chrome MV3 extension: tool executors (`src/background/tools/`), safety layer (`policy/`, `secrets/`), content scripts, React + shadcn popup |
| `shared/` | Code shared by cloud and local: tool catalog, MCP server factory, relay core, wire protocol |
| `tests/` | Unit (Vitest) and end-to-end (Playwright with a real Chromium and the extension) |
| `docs/` | Vietnamese user guide, readiness guide, Chrome Web Store kit |

## Development

```bash
npm install
npm run typecheck                       # worker, extension, local
npm test                                # unit tests
npm run test:e2e                        # real Chromium + extension + wrangler dev
REAL_SITES=1 npx playwright test tests/real-sites.e2e.ts   # live public websites
npm run dev                             # gateway at http://localhost:8787 (needs worker/.dev.vars)
node scripts/pack-extension.mjs --dev   # extension pointing at localhost
```

Deploy your own gateway:

```bash
npx wrangler login
npm run setup                           # KV, deploy, secrets, packs the extension
ACCESS_PASSWORD=... npm run setup       # optional group password
npm run check:live                      # end-to-end check against the deployed gateway
npm run check:store                     # validate the Chrome Web Store package
```

## Test status

| Suite | Result |
|---|---|
| Unit (Vitest) | 146 passed |
| End-to-end (Playwright) | 110 passed: cloud, local mode, multi-agent, token efficiency, safety |
| Real websites | 14/14: Wikipedia, Google Sheets, MDN, React docs, Shoelace, Excalidraw, httpbin, the-internet |
| Live gateway check | passed |

Details: [real-site results](plans/reports/real-sites-261112-0335-results.md) · [competitor gap analysis](plans/reports/researcher-261112-0058-browser-agent-gap-analysis.md)

## Limitations

- Chrome does not let extensions control `chrome://` pages or the Chrome Web Store, and no extension can reach OS dialogs such as Save As or the native file picker.
- While the agent drives a tab, Chrome shows a yellow "is debugging this browser" bar.
- Installs made with **Load unpacked** do not auto-update. The Chrome Web Store listing (kit in `docs/store/`) provides auto-update once published.
