# Upgrading

Update the mod with this command, then start a new session. Your settings are kept.

```bash
claude plugin update cache-expiry-handoff@cc-cache-expiry-handoff
```

## To 0.3.2

No action is needed. The keep-warms and the handoff now run once each time you step away, also when subagents, background tasks or other sessions report while you are gone. In earlier versions, such a report started a new round, so the handoff could run twice.

## To 0.3.1

No action is needed. The command `/cache-expiry handoff` now starts the handoff skill. In earlier versions it answered "Ran /handoff", but the skill did not start.

## To 0.3.0

**If you use Keep warm, check the Repeat setting.** It replaces **While away**. While away set how long the mod kept the cache warm. **Repeat** sets how many keep-warms it sends each time you step away. The mod changes your saved time to one keep-warm per hour, rounded up.

- **With a 1-hour cache**, the cache stays warm for about as long as before.
- **With a 5-minute cache**, the cache stays warm for a much shorter time than before, because each keep-warm adds about 3 minutes. To keep it warm for about an hour, choose 20 times.

If you use Notify or Hand off, the update is all you need.

New in this version:

- **A handoff skill.** The mod comes with `/cache-expiry-handoff:handoff`, which writes `HANDOFF.md`. **Hand off** runs this skill when you have no `/handoff` of your own.
- **Support for the [Orca plugin](https://github.com/ossianravn/orca-cache-expiry).** The plugin's panel lists your sessions once they run this version. While the plugin's folder `~/.claude/cache-expiry-handoff/sessions/` exists, the mod writes a small status file there for each session.
- **Actions while Claude waits for you.** When Claude asks a question or waits for you to approve a plan, the mod acts as it does in an idle session. It also sends keep-warms while a tool runs for a long time or waits for your permission.
- **A message about a missed expiry.** If the cache expired while Claude Code was closed, the mod tells you when you open the session again.
- **A new layout of the settings pane.** The settings are in three groups: Before it expires, Handoff and Cache. The pane compares the cost of keep-warms with the cost of writing an expired cache again. The new **Experiment** row shows the experiment ID that Claude Code keeps for the session's model.
- **Fixes.** Lists and text fields in the settings pane keep their focus while the countdown runs. The countdown starts again by itself after a drawing error.
