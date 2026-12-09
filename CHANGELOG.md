# Changelog

## v0.10.0

### Highlights
- **Safe Email Rename**: Unlock and fix mistyped account emails while preserving UUID-bound Chrome Profiles, encrypted secrets, RT vault records, and quota history.
- **Full Colon Delimiter & RT Co-Import**: Added `:` / `：` / `::` support across batch card import and RT import (protecting `otpauth://` URIs, passwords containing colons/commas, and `--` inside refresh tokens), CSV optional `RT` column, AGY JSON paste, and inline RT field in the account editor.
- **Automatic RT Ownership Verification & One-Click Repair**: Verify each imported/saved RT's true Google email via OAuth userinfo before binding, blocking mismatched/revoked tokens and providing one-click reassignment or email correction.
- **Desktop UX Overhaul**: Decluttered topbar menus, floating Toast stack, non-blocking background task capsule with desktop notifications, Shift range selection, 16-item row context menu, inline double-click note editing, clickable column sorting, compact density mode, hideable columns, `Ctrl+K` command palette, system tray mode, 7-day DPAPI-encrypted trash undo, and searchable floating quick-switcher.
- **Open-Source Release Hardening**: Moved OAuth Client ID/Secret to DPAPI UI settings + environment variables (`CAW_OAUTH_CLIENT_ID` / `CAW_OAUTH_CLIENT_SECRET`), removed bundled third-party extension in favor of external on-demand loading, removed legacy Tauri/Rust artifacts, and added GitHub Actions CI/Release workflows.
