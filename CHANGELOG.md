# Changelog

## v0.11.1

### Highlights & Fixes
- **Antigravity 2.0+ Native Credential Switch & Hot-Switch** (`desktop/antigravity-switch.cjs`):
  - Directly writes and readback-verifies Windows Credential Manager `gemini:antigravity` via zero-dependency Win32 `advapi32.dll` (`CredWriteW`/`CredReadW`) with 2560B size guard, synced atomically with `~/.gemini/jetski-standalone-oauth-token` (plus existing `antigravity/` & `antigravity-cli/` token files) and `%APPDATA%\Antigravity\app_storage.json` (`agy.onboarding.lastLoginUsername` to eliminate ToS prompts).
  - **Default Hot-Switch (Zero Restart)**: While Antigravity is running, writes credentials → restarts only the `language_server` subprocess → re-asserts credentials to prevent stale writeback, keeping the main window and open chats intact (~1.5–2s reload).
  - **Row `切号` Button + Switch-Only / Switch-and-Launch Modes**: Exposed `切号` directly on every account row (next to `打开`), with side-by-side **Switch Only (No Launch)** and **Hot-Switch / Switch & Launch** actions in the modal + 1-click right-click menu items.
  - **Antigravity 2.0 Isolated Multi-Instance & Reverse RT Import**: Added `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` + isolated `USERPROFILE` + `--user-data-dir` multi-instance support for Antigravity 2.0+, live active-account detection from `gemini:antigravity`, and reverse RT import for both 2.0 and 1.x.
  - **Antigravity 1.x `state.vscdb` Alignment**: Added `authStateWithContextSentinelKey`, `antigravityUnifiedStateSync.userStatus`, `cloudcode.userState`, `antigravityOnboarding`, `busy_timeout = 2000`, and stale `jetskiStateSync.agentManagerInitState` cleanup.
- **Default Chrome Verification & System Default Browser Detection** (`desktop/default-chrome.cjs`):
  - Detects the actual Windows `UserChoice` default browser (e.g., Edge / Chrome / Brave / ego) and warns clearly on the banner & dialog when Windows' system default browser is not Chrome (with a 1-click shortcut to Windows Default Apps settings).
  - Added **Open Chrome to Verify** directly on the Default Chrome banner to open `myaccount.google.com` in system Chrome immediately, and excludes stale `Device Bound Sessions` / `Cookies-journal` files during login-state sync.

## v0.11.0

### New Features
- **One-Click "Set as Default Chrome Data / Lossless Restore"** (`desktop/default-chrome.cjs`): Atomically backs up `%LOCALAPPDATA%\Google\Chrome\User Data` on first swap (never overwriting the original backup), migrates `Local State` + essential login state in ~1–2s (skipping cache bloat), supports optional write-back of new cookies, and displays a persistent top banner for 100% lossless restoration.
- **Integrated Antigravity Account Switcher & Multi-Instance Launcher** (`desktop/antigravity-switch.cjs`): Auto-detects Antigravity 1.x (`state.vscdb` zero-dependency Protobuf injection with 3-slot rolling backup, live token refresh, `--user-data-dir` multi-instance launch, and reverse RT import) as well as Antigravity 2.0 (seamless default-Chrome-linked sign-in).
- **Cross-PC Encrypted Workspace Backup (`.cdeck`)** (`desktop/backup-cdeck.cjs`): Password-derived `scrypt` + `AES-256-GCM` authenticated archive bundling accounts, quotas, passwords, 2FA secrets, RTs, proxy pool, and settings — re-encrypts cleanly under target machine Windows DPAPI on merge or replace restore.
- **Bilingual Live UI (`zh-CN` / `en-US`) & Minimal Generic Mode**: Instant one-click `中/EN` switcher across main workspace and floating window (`src/renderer/i18n.js`), plus a Minimal Generic Mode toggle in Settings to hide vertical modules for pure Chrome multi-profile users.
- **OAuth JSON Import & Connectivity Probe + External Extension Manager**: One-click import of Google Cloud `client_secret_*.json` (or `.env`), live endpoint verification, collapsible setup guide, and folder/ZIP external Chrome extension mounter (`data/extensions/`) with local privacy audit card.
- **Background Auto Browser Login (`login_only`)**: Silently log RT-imported accounts into their isolated Chrome/ShardX profiles offscreen without modifying stored RTs.
- **Multi-Round Verification State Machine & Stale Quota Grayout**: Separates 1st / 2nd / 3rd verification rounds (`待一验` / `待二验` / `待三验`) with Cloud Shell terminal detection, grays out historical quota snapshots (`旧记录`) when accounts require verification or are restricted, and prioritizes `ineligibleCode` above basic Gemini-only buckets.
- **Payments Profile Details & Auto-Close + Lightweight GitHub Update Checker**: Automated payments `reauthprompt` verification, full payments profile details extraction, single/batch auto-close payments profile, and optional GitHub Release update notification.
- **Default Theme & UX Polish**: New installs now default to **Cobalt (`钴蓝工坊`)**, with direct topbar **Batch Import** access and a dual-tab switcher inside the **Add Account** modal.

### Bug Fixes
- **Fixed [#1](https://github.com/QingMU-9917/ChromeDeck/issues/1)**: Closing the main window with `minimizeToTray` disabled left a zombie tray process where double-clicking `ChromeDeck.exe` or clicking tray "Show Main Window" failed to reopen the window. `window-all-closed` now respects `minimizeToTray`, and both `second-instance` and tray clicks now invoke `showOrCreateMainWindow()` to restore or recreate the window reliably.
- **Fixed Win32 Floating Window Collapse**: Temporarily toggles `setResizable(true)` + `setMinimumSize` around `setBounds()` in `desktop/floating.cjs` so Windows DWM collapses the floating panel cleanly to 46px without leaving a blank frame, and persists compact state.
- **Fixed Autofill / Auto-OAuth URL Query False Positives**: Strips query parameters before matching URL patterns, eliminating false 2FA hits on `%2Fauth` / `%2Faccounts` and false logged-in hits on `?continue=myaccount...`.

## v0.10.0

### Highlights
- **Safe Email Rename**: Unlock and fix mistyped account emails while preserving UUID-bound Chrome Profiles, encrypted secrets, RT vault records, and quota history.
- **Full Colon Delimiter & RT Co-Import**: Added `:` / `：` / `::` support across batch card import and RT import (protecting `otpauth://` URIs, passwords containing colons/commas, and `--` inside refresh tokens), CSV optional `RT` column, AGY JSON paste, and inline RT field in the account editor.
- **Automatic RT Ownership Verification & One-Click Repair**: Verify each imported/saved RT's true Google email via OAuth userinfo before binding, blocking mismatched/revoked tokens and providing one-click reassignment or email correction.
- **Desktop UX Overhaul**: Decluttered topbar menus, floating Toast stack, non-blocking background task capsule with desktop notifications, Shift range selection, 16-item row context menu, inline double-click note editing, clickable column sorting, compact density mode, hideable columns, `Ctrl+K` command palette, system tray mode, 7-day DPAPI-encrypted trash undo, and searchable floating quick-switcher.
- **Open-Source Release Hardening**: Moved OAuth Client ID/Secret to DPAPI UI settings + environment variables (`CAW_OAUTH_CLIENT_ID` / `CAW_OAUTH_CLIENT_SECRET`), removed bundled third-party extension in favor of external on-demand loading, removed legacy Tauri/Rust artifacts, and added GitHub Actions CI/Release workflows.
