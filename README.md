<p align="center">
  <img src="docs/banner.webp" alt="cache-expiry-handoff: know when your prompt cache expires, act before it does" width="100%">
</p>

<p align="center">
  A <a href="https://claude.com/claude-code">Claude Code</a> mod that shows how long your prompt cache has left
  and, just before it expires, warns you, keeps it warm or hands your work to a fresh session.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <a href="https://github.com/ossianravn/cc-cache-expiry-handoff/tags"><img src="https://img.shields.io/github/v/tag/ossianravn/cc-cache-expiry-handoff?label=version" alt="Latest version"></a>
  <img src="https://img.shields.io/badge/Claude%20Code-mod-D97757" alt="Claude Code mod">
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#what-happens-before-the-cache-expires">How it works</a> ·
  <a href="#settings">Settings</a> ·
  <a href="#what-it-costs">Costs</a> ·
  <a href="#faq">FAQ</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/band-dark.png">
  <img src="docs/band-light.png" alt="The countdown bar above the prompt: a green bar with 56:59 left of a 1-hour cache, 95% of the last request read from the cache, 90k tokens cached, a note that it keeps the cache warm when 3:00 is left, and a Settings button" width="810">
</picture>

## Why an expired cache costs you

Claude Code stores your conversation in a prompt cache, so each new message pays full price only for the text that is new. With a Claude subscription, the cache lasts **1 hour** after the last request. With an API key, Bedrock, Vertex or Foundry, it lasts **5 minutes**. If you are away longer, it expires, and your next message writes the whole conversation into the cache again. That costs **12.5 times** (5-minute cache) or **20 times** (1-hour cache) as much as reading it from the cache. In a 150k-token conversation with a 1-hour cache, the first message after expiry costs about as much as 20 messages sent while the cache was still warm.

Claude Code doesn't show when the cache expires. This mod shows a countdown and acts before it reaches zero.

## What it does

- **Shows a countdown bar above the prompt** with the time left, the cache lifetime, the share of the last request read from the cache, and the number of cached tokens. The bar turns amber shortly before expiry and red once the cache has expired.
- **Runs one action shortly before expiry**, 2 minutes before by default. You choose which:
  - **Notify:** shows a message in Claude Code and a system notification.
  - **Keep warm:** sends a hidden request that restarts the cache's timer (a *keep-warm*, explained below). Nothing is added to your conversation. It can repeat while you're away, as many times as you allow.
  - **Hand off:** runs a skill that writes notes so a fresh session can continue the work. The mod comes with one, or you can choose your own. It can then run `/clear` for you.
- **Can ask before an expensive message.** When the cache has expired, it can ask *Send anyway* or *Don't send* before your message writes the conversation into the cache again, so you can run `/compact` or `/clear` first.
- **Works out the cache lifetime** from your settings, your account type and Claude's replies.
- **Has a settings pane** where a line under each group says what will happen in this session, such as *Keeps warm in 48 min*.
- Works in the **desktop app** and the **terminal**.

## Install

You need a Claude Code version that supports mods (plugins that add their own interface). The mod has been tested with versions 2.1.306 to 2.1.319 and with 2.1.348.

**From a shell:**

```bash
claude plugin install cache-expiry-handoff --marketplace ossianravn/cc-cache-expiry-handoff
```

**Inside a Claude Code session:**

```text
/plugin marketplace add ossianravn/cc-cache-expiry-handoff
/plugin install cache-expiry-handoff@cc-cache-expiry-handoff
/reload-plugins
```

**In the desktop app:** click **+** next to the prompt box, choose **Plugins** → **Add marketplace**, enter `ossianravn/cc-cache-expiry-handoff`, then add **cache-expiry-handoff**.

The countdown bar appears above the prompt after Claude's next reply.

**To update the mod,** run this command, then start a new session. The [upgrade notes](docs/upgrading.md) list what is new in each version.

```bash
claude plugin update cache-expiry-handoff@cc-cache-expiry-handoff
```

## Quick start

1. **Send a message.** When Claude replies, the countdown starts.
2. **Open the settings pane:** press **Settings** on the countdown bar, or run `/cache-expiry`.
3. **Choose an action.** With a 1-hour cache, start with **Keep warm** and **Repeat: Once**. The cache then stays warm about an hour longer each time you step away. With a 5-minute cache, a keep-warm adds only 3 minutes, so **Notify** or **Hand off** usually suits you better.

To remove the mod, run `claude plugin uninstall cache-expiry-handoff`.

## What happens before the cache expires

Every request Claude Code sends restarts the cache's timer. A **keep-warm** uses that: the mod resends the conversation's last request with one short message added that asks for a one-word reply. The request reads the cached conversation, which restarts the timer, and the mod throws the reply away. The request never appears in your conversation and never uses tools.

```mermaid
flowchart TD
  A(["Claude replies.<br/>The timer starts."]) --> B(["2 min before expiry:<br/>your chosen action"])
  B -->|Notify| N["You get a notification"]
  B -->|Hand off| H["Runs your handoff command,<br/>such as /handoff"]
  B -->|Keep warm| R("Has it sent as many<br/>keep-warms as you allow?")
  R -->|No| W["A keep-warm<br/>restarts the timer"]
  W -->|"waits until 2 min<br/>before expiry again"| B
  R -->|Yes| T["Runs your second choice:<br/>notify or hand off"]
  H -.->|"if you chose to<br/>clear the session"| C["Runs /clear"]
```

You set how many keep-warms the mod may send with **Repeat**, the second choice with **After that**, and whether to clear the session with **Afterwards** (see [Settings](#settings)). Notify and Hand off run once each time you step away. When you send a message, the count of keep-warms starts over. When a subagent, a background task or another session reports while you're away, the cache's timer restarts and the count stays the same.

**An example.** With a 1-hour cache, **When: 2 min before** and **Repeat: Once**:

| Time since Claude's last reply | What happens |
| --- | --- |
| 0 min | Claude replies. The cache expires in 60 minutes. |
| 58 min | The mod sends a keep-warm. The cache now expires at 118 minutes. |
| 116 min | The one keep-warm is used, so the mod runs **After that** (notify or hand off). |
| 118 min | The cache expires. |

## Settings

Open the settings pane with **Settings** on the countdown bar or with `/cache-expiry`. Your settings are saved and apply to new sessions too.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/pane-dark.png">
    <img src="docs/pane-light.png" alt="The Prompt cache settings pane: the cache's status, buttons for Warm now, Run /handoff and Pause, then the Before it expires, Handoff and Cache groups, each followed by lines saying what will happen in this session, such as Keeps warm in 56 min" width="420">
  </picture>
</p>

**Before it expires**

| Setting | Default | What it does |
| --- | --- | --- |
| Action | Notify | Notify, Keep warm or Hand off. |
| When | 2 min before | How long before expiry the action runs: 2, 3, 5, 10 or 15 minutes. |
| Repeat | Once | Keep warm only. How many keep-warms the mod may send each time you step away: once, twice, or 3, 5, 10 or 20 times. |
| After that | Notify | Keep warm only. What the mod does when the keep-warms are used up: Notify or Hand off. |
| Skip below | 20k tokens | Conversations smaller than this only get a notification, since an expired cache costs little to rebuild. |

**Handoff** (shown when Action is Hand off, or Keep warm with **After that: Hand off**)

| Setting | Default | What it does |
| --- | --- | --- |
| Skill | `/handoff`, or the bundled skill if you have no `/handoff` | The skill or slash command to run. See [The handoff skill](#the-handoff-skill). |
| Afterwards | Keep session | **Clear session** runs `/clear` once the skill finishes. |
| Instructions | A short request to write the handoff now | Text passed to the skill as its arguments. |

**Cache**

| Setting | Default | What it does |
| --- | --- | --- |
| Lifetime | Auto | Auto, 5 min or 1 hour. See [How the mod knows the cache lifetime](#how-the-mod-knows-the-cache-lifetime). |
| After expiry | Just send | **Ask first**: once the cache has expired, asks *Send anyway* or *Don't send* before your next message, in conversations at least as large as **Skip below**. |
| Toasts | On | Messages inside Claude Code. |
| System alerts | On | Notifications from your operating system. |
| Experiment | – | Information only. Claude Code keeps an experiment ID for each model in `~/.claude.json`, which Anthropic doesn't document. This row shows it for the session's model, or *none*. |

The pane also has buttons to keep the cache warm now, run the handoff now, and pause the mod for this session, and a short log of what the mod has done.

### Commands

| Command | What it does |
| --- | --- |
| `/cache-expiry` | Opens the settings pane. |
| `/cache-expiry status` | Prints the cache's state. |
| `/cache-expiry warm` | Sends a keep-warm now. |
| `/cache-expiry handoff` | Runs the handoff skill now. |
| `/cache-expiry mode <notify\|warm\|handoff\|warm-handoff>` | Sets the action. `warm-handoff` is Keep warm with **After that: Hand off**. |
| `/cache-expiry pause` / `resume` | Pauses or resumes the actions for this session. |

### The handoff skill

The mod comes with a handoff skill, `/cache-expiry-handoff:handoff`. It writes or updates `HANDOFF.md` in the project root with the goal, the progress so far, what worked and what didn't, and the next steps, so a session with no memory of this one can continue. You don't need to set anything up: if you have no `/handoff` of your own, **Hand off** runs this one. You can also run it yourself at any time.

To use your own skill or slash command instead, choose it under **Skill** in the settings pane. A skill named `/handoff` is picked up automatically. To start from the bundled skill and change it, copy [`skills/handoff/SKILL.md`](skills/handoff/SKILL.md) to `~/.claude/skills/handoff/SKILL.md` and edit it there.

Set **Afterwards** to **Clear session** as well. When you come back, start with *Read HANDOFF.md and continue from its Next Steps*. That message starts a fresh, small conversation instead of writing the old one into the cache again.

### In the terminal

The countdown bar is drawn as text:

```text
● Cache ████████░░░░ 41:12 1h · 96% hit · 151k cached · warms at 2:00 [ Settings ]
```

The settings pane opens above the prompt, with the same settings.

### In Orca

The mod works unchanged in [Orca](https://orca.dev)'s terminals. To see all your sessions at once, add the [Orca plugin](https://github.com/ossianravn/orca-cache-expiry). It shows the session whose cache expires first in Orca's status bar, and lists every session in a sidebar panel.

## How the mod knows the cache lifetime

With **Lifetime: Auto**, the mod checks these in order and uses the first that gives an answer:

1. **Your settings:** `FORCE_PROMPT_CACHING_5M`, `CLAUDE_CODE_PROMPT_CACHE_TTL`, the `promptCacheTtl` setting, then `ENABLE_PROMPT_CACHING_1H`.
2. **Claude's replies:** if the cache is still read after more than five minutes without a request, it must be the 1-hour cache.
3. **Your account:** a Claude subscription means 1 hour. An API key, Bedrock, Vertex or Foundry means 5 minutes.

The pane shows what it found and how, such as *Detected: 1 hour (observed)*.

## What it costs

> [!NOTE]
> Keep-warms are real requests. They're billed to your API account, or counted against your plan's usage, like any other message.

A keep-warm reads the cached conversation at the cache-read price, about a tenth of the normal input price, and gets a one-word reply. In a 90k-token conversation, one keep-warm costs about as much as 9k tokens of normal input. Before it runs, the pane shows that estimate next to the cost of writing an expired cache again: *Costs ≈ 9k tokens at the normal input price, against ≈ 180k to rewrite an expired cache*. It also adds up what keep-warms have cost so far.

How much longer **Repeat** keeps the cache warm, with **When: 2 min before**:

| Repeat | Extra time with a 1-hour cache | Extra time with a 5-minute cache |
| --- | --- | --- |
| Once | 58 min | 3 min |
| 5 times | 4 h 50 min | 15 min |
| 20 times | 19 h 20 min | 1 h |

With a 1-hour cache, writing an expired cache again costs as much as about 20 keep-warms, so even **Repeat: 20 times** costs no more than one expired cache. With a 5-minute cache, it costs as much as about 12 keep-warms, which keep the cache warm for about 36 minutes. Keep warm then pays off only if you're usually back within about half an hour.

## FAQ

<details>
<summary><b>Does a keep-warm show up in my conversation?</b></summary>

No. It is sent alongside the conversation, not into it, and its reply is thrown away. Only the cache's timer changes.
</details>

<details>
<summary><b>Does the mod act while Claude waits for my answer?</b></summary>

Yes. When Claude asks you a question or waits for you to approve a plan, the countdown keeps running and the mod acts as it would in an idle session. A handoff first stops the waiting turn, as pressing Esc would, because a skill can't run while a turn is open. Nothing is answered or approved for you. The question stays in the conversation, so the handoff can include it. While a tool runs for a long time or waits for your permission, the mod still sends keep-warms.
</details>

<details>
<summary><b>Does it work while Claude Code is closed or my computer sleeps?</b></summary>

No. The mod runs inside Claude Code, so it can't act while Claude Code isn't running or the computer sleeps. After the desktop app restarts, a session's mod starts only when you open that session. If the cache expired in the meantime, the mod tells you when it starts again.
</details>

<details>
<summary><b>What happens if I come back during a keep-warm or handoff?</b></summary>

Your message goes through as usual, and the count of keep-warms starts over. The mod acts again only after Claude's next reply.
</details>

<details>
<summary><b>Does it send data anywhere?</b></summary>

No. The mod makes no network calls of its own. Keep-warms go through Claude Code's own connection to the model. Your settings and each session's last countdown are stored in a JSON file under `~/.claude/plugins/store/`.
</details>

<details>
<summary><b>The countdown bar says "Waiting for the first reply".</b></summary>

The mod reads the cache's state from Claude's replies, so the countdown starts after the next one.
</details>

<details>
<summary><b>Can I use it alongside other cache mods?</b></summary>

Yes, but you'll see two countdown bars, and if both keep the cache warm, you pay for both keep-warms. If you also use `prompt-cache-control`, turn one of them off with `claude plugin disable`.
</details>

## Develop

```bash
git clone https://github.com/ossianravn/cc-cache-expiry-handoff.git
cd cc-cache-expiry-handoff
claude plugin validate .
claude plugin test .
claude --plugin-dir .
```

| Path | Holds |
| --- | --- |
| `hooks/logic.ts` | Lifetime detection, the decision of what to do before expiry, the schedule and the pane's lines. Pure functions, no Claude Code API. |
| `hooks/register.tsx` | The hooks, the countdown bar and the settings pane. |
| `hooks/countdown.tsx` | The countdown's seconds, which redraw on their own. |
| `hooks/register.test.tsx` | Tests. |
| `skills/handoff/SKILL.md` | The bundled handoff skill. |
| `types/index.d.ts` | The mod's settings and state types, and `CacheLive`, the status file that companion plugins read. |

Issues and pull requests are welcome.

## Credits

Inspired by [cache-tax](https://github.com/karanb192/cache-tax), for keep-warm and the question before an expensive message, and by the `prompt-cache-control` mod in [claude-code-templates](https://github.com/davila7/claude-code-templates), for the countdown bar and lifetime detection.

## License

[MIT](LICENSE) © Ossian Ravn
