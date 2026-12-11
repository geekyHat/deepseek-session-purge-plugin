# Session purge

Current version: **1.1.0** (displayed in the delete dialog and command help).

Permanently deletes sessions instead of archiving them. DSH can archive a
session, but an archived log stays on disk forever; this plugin removes the
stored session logs themselves.

## What it deletes

For each purged session the plugin removes the session-owned directory the
mounted persistence backend reports for it (under the JSONL backend root, by
default `~/.dsh/sessions/<project>/<session-id>/`), including every stored
format generation and the write-lease file, and removes the project directory
when that empties it. Deletion is irreversible.

Derived state self-heals afterwards: the session-query search index drops rows
for sessions the backend no longer lists, and workspace membership filters out
ids that no longer resolve.

## Safety

- **Live sessions are refused by default.** A running session owns its log
  through a write handle; deleting the file from under a writer would silently
  break its durability.
- **`purgeLiveSessions` (opt-in) makes removal instant.** With it enabled,
  purging a live session first removes it from the host's live store through
  the store's own detach seam (the entry's detach closure, which emits
  `session/disposed` so the persistence backend drains and closes the write
  handle), then deletes the log — no host restart needed. The seam is private
  to the session-store implementation: it is feature-detected, and if a future
  DSH version moves or renames it, purges fall back to the explicit refusal
  with a clear reason. Note that a detached session's Agent is not disposed by
  this path: an idle zombie Agent remains in memory until the host restarts,
  and deleting a session mid-turn loses that turn's not-yet-flushed tail.
- **Bulk purge needs a confirmation token.** `/purge-sessions all DELETE-ALL`
  or the tool's `confirm: "DELETE-ALL"`. A bulk purge also **skips the
  dispatching session**: deleting the log under the turn that reports the
  outcome would break that turn.
- **A single-id purge via the tool carries no token by design.** The tool
  approval policy is the gate for one explicit, user-named deletion; the
  token exists for bulk fan-out, where a single mistake scales.
- **Liveness is re-checked immediately before deletion.** A concurrent resume
  that lands between the first live check and the `rm` is caught by the
  second check and reported as `skipped-live`; the residual window is the
  microseconds between that check and the delete, which no caller-side guard
  can close without a store-level lock.
- **A deferred detach is waited for, bounded.** When a live entry is
  mid-publication, its detach defers; the purge waits up to ~2 s for the
  detach to complete, then refuses with the exact reason rather than deleting
  under a writer.
- **Path guards.** Only a directory whose last segment re-encodes to the
  requested session id — and, when the JSONL root config is readable, strictly
  under that root — is ever removed.

## Usage

Web UI: the sidebar session context menu (the `…` button or right-click on a
session row) carries a trash-icon **Delete session** entry at the bottom. It
opens a confirmation dialog; confirming removes the session's stored log and
reports the outcome in the same dialog. The entry posts to the host's
`POST /api/session-purge` route, owner-peer only.

After a successful purge, the host emits the Session Controller's
`api-session/removed` event to connected clients. The dialog also waits for
`sessions.refresh()` to update the sidebar from the authoritative list;
no browser reload is needed. A refresh error is reported separately from
deletion, since the stored files have already been removed.

Agent tool `purge_session`:

- `{"action": "list"}` — every stored and live session with id, title, live
  flag, log size, and whether it is purgeable.
- `{"action": "purge", "session_ids": ["session-…"]}` — delete exactly those.
- `{"action": "purge", "all": true, "confirm": "DELETE-ALL"}` — delete every
  session that is not live.

Human command:

- `/purge-sessions list`
- `/purge-sessions <session-id> [...]`
- `/purge-sessions all DELETE-ALL`

## Configuration

```yaml
- id: session-purge
  name: '@local/dsh-session-purge'
  config:
    includeSubagents: true   # bulk purge also deletes subagent sessions
    purgeLiveSessions: true  # detach + delete live sessions instantly
```

`includeSubagents` (default `true`): whether a bulk purge also deletes
subagent sessions. `purgeLiveSessions` (default `false` in code; this bundle's
patch enables it): whether purging may detach a live session from the host
store instead of refusing it.

## Limits

- Targets the shipped JSONL per-session-file backend. A backend without a
  per-session artifact on disk reports `skipped-no-artifact` (nothing to
  delete); the SQLite persistence backend would need its own deletion seam.
- A session created but never materialized has no file; it is reported as
  `skipped-no-artifact` until the host flushes it.

## Versioning and development

Each plugin update increments the minor version: **1.0 → 1.1 → 1.2**,
stored in npm's three-part format (`1.1.0`, `1.2.0`, etc.). Run:

```sh
npm run version:bump
npm test
```

The bump command updates `package.json`, the visible client version, and this
README's current version together. Add release notes to `CHANGELOG.md` for
each release. The host exports `version` directly from
`package.json`. Versions change per release, never per restart or deletion.

To load this update, reload/re-enable the plugin in DSH (or restart DSH),
then reload the browser once to load the new client. Subsequent deletions
update the sidebar without a manual page refresh.
