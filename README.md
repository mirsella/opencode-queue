# opencode-queue

A persistent queue for prompts, slash commands, shell commands, and fresh-session boundaries. Entries stay private until released and remember their agent, model, thinking variant, and files.

Requires **OpenCode v2, 2.0.27 or newer**. For OpenCode v1, use [1.x](https://github.com/mirsella/opencode-queue/tree/release/v1#install), tested against OpenCode 1.19.0.

## Install

Add the package to your OpenCode configuration and restart:

```json
{
  "plugins": ["opencode-queue"]
}
```

OpenCode installs the latest package and loads its server and TUI entrypoints.

## Queue display

Set `display` in the plugin options in `opencode.json` or override it in `~/.config/opencode/cli.json`. `/queue:list` works in all three modes.

- `sidebar` (default): show the Queue panel in the session sidebar.
- `native`: show the counts and the current or next entry above the prompt. Click the preview to open the full queue.
- `none`: hide both displays.

```json
{
  "plugins": [
    { "package": "opencode-queue", "options": { "display": "native" } }
  ]
}
```

In both displays, `⏱` marks a delay or due time, and `▸` marks the entry being sent, such as a running shell command. The sidebar uses the same entry numbers as `/queue:list`, `/queue:edit` and `/queue:clear`. Click the title to collapse a list of more than two entries. The older `sidebar.enabled: false` option still hides the panel when `display` is omitted.

## Commands

Enter these in OpenCode's normal input:

| Input | Behavior |
| --- | --- |
| `/queue text`, `/q text` | Queue an entry with the selected agent/model/variant and attachments. |
| `/queue`, `/queue:list` | Show waiting and scheduled entries in OpenCode's built-in dialog. |
| `/queue:front text` | Insert before waiting entries. |
| `/queue:now text` | Steer immediately, changing settings at the next model checkpoint if needed. Shell entries wait for idle. |
| `/queue:in 10m text` | Release the entry into the waiting queue after a delay (`500ms`, `90s`, `1h30m`, `2d`; up to 365 days). |
| `/queue:after 30m text` | Queue an entry whose 30-minute delay starts when it reaches the front and the session is idle. |
| `/queue:at 14:30 text`, `/queue:at 2:30PM text` | Release the entry at the next local time (no dates; a time that already passed runs tomorrow). |
| `/queue /review arguments` | Save a slash command and expand it when released. |
| `/queue /compact` | Compact with the saved agent/model/variant. |
| `/queue !command` | Run a shell command after the session becomes idle. |
| `/queue:carry`, `/queue:carry-front` | Transfer following entries into a fresh session at this boundary. |
| `/queue:clear`, `/queue:clear 2 4` | Remove all waiting and scheduled entries or selected numbered entries. |
| `/queue:edit [first\|last\|n] text` | Replace a waiting or scheduled entry's text, and optionally its attachments, in place. |
| `/queue:stop`, `/queue:start` | Pause or resume replay. |
| `/queue:abort` | Cancel active work and pause replay, including a queued shell or pending model switch. |
| `/queue:flush` | Release waiting entries up to the next carry or `/queue:after` entry. |
| `/queue:apply_model` | Apply the selected model and variant to unsent entries, keeping their agents, files, and order. |

Entries use the agent, model and variant selected when you submit them. If you queue something while a turn or queued shell command is running, that work keeps its own settings, and the prompt returns to them. In an idle session, your selection stays for your next message.

## Replay

Replay releases one entry after a successful final response and an idle transition. Tool continuations, output limits, failed compactions, provider failures, and interruptions hold the queue. Resume with `/queue:start` or `/queue:flush`, or complete a new successful run.

`/queue:now` can switch the active model at the next checkpoint: a running tool finishes, then the plugin stops the old execution, switches settings, and continues in the same conversation. Flush groups matching agent/model/variant selections; each new group waits for the previous one to finish successfully.

`/queue:in` and `/queue:at` hold prompts, slash commands, shell commands, and `/compact` in a per-session schedule. `/queue:in` accepts `ms`, `s`, `m`, `h`, and `d` units, combined as in `1h30m`, up to 365 days. `/queue:at` uses the OpenCode server's local time in 24-hour (`14:30`) or 12-hour (`2:30PM`) format; a time that already passed today is scheduled for tomorrow. When due, entries join the end of the waiting queue in due-time order and follow normal replay rules, including pause. Schedules survive restarts, and overdue entries join the waiting queue on startup. `/queue:flush` does not release scheduled entries early. A carry boundary moves the schedule along with the remaining entries.

`/queue:after` accepts the same durations and entry kinds as `/queue:in`. It takes a place in the waiting queue immediately, then starts its countdown when the work ahead completes. If the work ahead takes 45 minutes, `/queue:after 30m text` becomes eligible 75 minutes after you enter it. Entries behind it wait their turn, and `/queue:flush` stops at it. Once started, the countdown keeps running across pauses, restarts, and entries inserted ahead of it with `/queue:front` or `/queue:now`; replay still waits for the queue to resume.

`/queue:edit` replaces the text of one waiting or scheduled entry in-place, along with any attachments submitted with the edit. `first` and `last` target waiting entries only; omitting the target edits the last waiting entry. To edit a scheduled entry, use its number from `/queue:list`. Numbering matches `/queue:clear`, with scheduled entries numbered after waiting ones. Replacement text is parsed again, and mentions in the replacement are rebased onto the new text. Queue-control text and fresh-session boundaries cannot be edited. New attachments replace the entry's previous files; without new attachments, previous files stay attached when the new entry kind accepts them (prompts and slash commands), but their mention ranges are dropped as they refer to the old text. Shells and compaction entries drop inherited files, and agent and skill references from the old text are removed.

Carry boundaries create an empty session in the current directory and transfer the remaining entries, files, and paused state. The TUI follows the new session. A failed transfer leaves the source intact. Flush stops at the boundary.

Slash commands resolve when released. If a command was removed, its original text becomes a prompt. Shell commands use `$SHELL` and show output as a plugin message, with a bounded preview and a full log. Failed or cancelled shell commands stay queued for an explicit retry.

## Removed in v2

Trailing `prompt /queue` and `prompt /q`, automatic queueing of ordinary input, and the custom composer have been removed. Use `/queue prompt` in OpenCode's native input. Ordinary prompts follow OpenCode's own submission behavior.

The public v2 API lacks native composer access and a way to consume a submission before it enters the conversation. Related upstream requests:

- [#51209: expose the native composer to plugins](https://github.com/anomalyco/opencode/issues/51209).
- [#51392: text and paste interception for TUI plugins](https://github.com/anomalyco/opencode/issues/51392).
- [#30434: cancellable message hooks](https://github.com/anomalyco/opencode/issues/30434), a historical v1 request closed as not planned.

## Storage

Queues use `opencode-queue/queues.json` in OpenCode's user data directory. Stop OpenCode v1 before upgrading. The plugin migrates pending entries, attachments, agent/model/variant selections, and pause state, then saves the original files in `opencode-queue/v1-backup`. Migrated carry boundaries use the source session's current selection. Entries survive restarts and `/move`, including moves between projects. One server should own a data directory.

Writes are atomic. Replay reuses prompt message IDs; commands and shells can repeat if the server crashes between execution and recording completion.

## Try in Docker

From this repository, open the latest stable OpenCode v2 with the plugin loaded:

```sh
pnpm start:docker
```

Existing provider credentials are copied on the first launch. Sessions stay in a separate Docker volume.
