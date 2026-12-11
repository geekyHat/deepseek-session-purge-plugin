# Changelog

## 1.1.0 — 2026-12-11

- Declare the Session Controller client dependency and await its session-list
  refresh after deletion, without reloading the browser.
- Emit `api-session/removed` after successful file deletion, including purges
  performed through the tool and command, to notify connected clients.
- Distinguish a failed sidebar refresh from a failed deletion in the dialog.
- Display the release version in the confirmation dialog and command help.
- Add `npm run version:bump` to increment each release's minor version.

## 1.0.0

- Initial permanent session deletion plugin.
