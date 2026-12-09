<div align="center">
  <img src="assets/logo-256.png" width="88" height="88" alt="ChromeDeck Logo" />
  <h1>ChromeDeck</h1>
  <p><b>Open-Source Multi-Chrome Profile &amp; Encrypted Vault Workspace for Windows</b></p>
  <p>
    <b>English</b> · <a href="README_zh.md">简体中文</a>
  </p>
  <p>
    <a href="https://github.com/QingMU-9917/ChromeDeck/releases/latest"><img src="https://img.shields.io/github/v/release/QingMU-9917/ChromeDeck?style=flat-square&color=10b981" alt="Latest Release" /></a>
    <a href="https://github.com/QingMU-9917/ChromeDeck/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/QingMU-9917/ChromeDeck/ci.yml?style=flat-square&label=CI" alt="CI Status" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/QingMU-9917/ChromeDeck?style=flat-square&color=3b82f6" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Platform-Windows%20x64-0078d4?style=flat-square" alt="Windows x64" />
    <img src="https://img.shields.io/badge/Electron-45%20%2B%20Node%20SQLite-334155?style=flat-square" alt="Electron 45" />
  </p>
  <p>
    <a href="#-quick-start">Quick Start</a> ·
    <a href="#-why-chromedeck">Why ChromeDeck</a> ·
    <a href="#-screenshots">Screenshots</a> ·
    <a href="#-architecture--security">Security &amp; Architecture</a> ·
    <a href="#-roadmap">Roadmap</a>
  </p>
</div>

<p align="center">
  <img src="docs/screenshots/hero-workspace.png" alt="ChromeDeck Main Workspace" width="960" />
</p>

> **ChromeDeck** is a 100% local-first Windows desktop workspace for managing dozens or hundreds of isolated Chrome profiles. Each account gets its own UUID-isolated browser profile, dedicated authenticated HTTP/SOCKS5 proxy bridge, Windows DPAPI encrypted credential & 2FA vault, an always-on-top quick-switcher & native autofill assistant, and optional OAuth/quota inspection — with **zero cloud sync, zero telemetry, and zero per-profile fees**.

---

## ✨ Why ChromeDeck?

| Capability | ChromeDeck (MIT) | Native Chrome Profiles | Commercial Antidetect Browsers |
| :--- | :---: | :---: | :---: |
| **100% Free & Open Source** | ✅ Unlimited profiles | ✅ | ❌ Paid per profile / seat |
| **Zero Cloud Sync / Local Only** | ✅ SQLite + Windows DPAPI | ✅ | ❌ Often syncs credentials to cloud |
| **Per-Profile Authenticated Proxy (HTTP & SOCKS5)** | ✅ Built-in local auth bridge (no extensions, no auth popups) | ❌ Manual global proxy or extensions | ✅ |
| **Encrypted Password + Live TOTP 2FA Vault** | ✅ RFC 6238 live countdown + 1-click copy | ❌ | ⚠️ Basic |
| **Zero-Flag Native Autofill (`--enable-automation` free)** | ✅ Windows UI Automation floating helper | ❌ | ⚠️ Often CDP/extension injected |
| **Safe Email Rename & Smart Multi-Delimiter Import** | ✅ Preserves UUID profiles, auto-verifies RT ownership | ❌ | ⚠️ Limited |
| **Hardware Fingerprint Kernel Isolation (Optional)** | ✅ Isolated `--shardx` profile dirs alongside Chrome | ❌ | ✅ |

---

## 🖼️ Screenshots

<table>
  <tr>
    <td width="50%">
      <b>Dark Obsidian Mode &amp; 8 Themes</b><br/>
      <sub>8 built-in themes + custom accent picker, compact row density &amp; hideable columns.</sub>
      <br/><br/>
      <img src="docs/screenshots/theme-obsidian.png" alt="Dark Obsidian Theme" />
    </td>
    <td width="50%">
      <b>Global Command Palette (<code>Ctrl+K</code>)</b><br/>
      <sub>Jump directly to any account, launch browser, pop floating UI, or trigger actions from keyboard.</sub>
      <br/><br/>
      <img src="docs/screenshots/command-palette.png" alt="Command Palette" />
    </td>
  </tr>
  <tr>
    <td width="50%">
      <b>Multi-Format Import &amp; RT Ownership Guard</b><br/>
      <sub>Supports <code>----</code>, <code>:</code>, <code>：</code>, Tab, CSV &amp; JSON with live preview and automatic mismatch interception.</sub>
      <br/><br/>
      <img src="docs/screenshots/import-verify.png" alt="Batch Import & Verification" />
    </td>
    <td width="50%">
      <b>DPAPI Proxy Pool &amp; Latency Probing</b><br/>
      <sub>Import HTTP/SOCKS5 proxies or local Clash nodes, probe exit country/latency, and balance-assign.</sub>
      <br/><br/>
      <img src="docs/screenshots/proxy-pool.png" alt="Encrypted Proxy Pool" />
    </td>
  </tr>
</table>

<p align="center">
  <b>Always-on-Top Floating Assistant &amp; Quick-Switcher</b><br/>
  <sub>Search &amp; switch accounts without leaving Chrome, filter by running windows, 1-click copy/fill 2FA &amp; credentials.</sub><br/><br/>
  <img src="docs/screenshots/floating-switcher.png" alt="Floating Quick Switcher" width="380" />
</p>

---

## 🚀 Key Features

### 1. Strict Browser Profile Isolation & Anti-Leak Defaults
- **UUID-Isolated Profile Directories**: Every account maps to `data/profiles/<uuid>` (and optional `data/profiles/<uuid>--shardx` when using a separate Chromium fingerprint kernel), preventing cross-account or cross-kernel cookie corruption.
- **Built-in Local Proxy Auth Bridge**: Spawns lightweight local loopback bridges (`desktop/proxy-bridge.cjs`) that inject HTTP Basic / SOCKS5 authentication upstream — Chrome launches cleanly with `--proxy-server` and never prompts for proxy credentials.
- **Anti-Leak Defaults**: Enforces WebRTC non-proxied UDP blocking (`disable_non_proxied_udp`), deterministic per-account window sizes, and optional region-matched `--lang`.
- **Portable Data Directory**: Stores everything in `./data` beside the executable (or any custom path via `data-dir.txt` / `CHROME_ACCOUNT_WORKSPACE_DATA_DIR`), keeping `C:\` clean.

### 2. Local DPAPI Encrypted Vaults & Data Safety
- **Windows DPAPI (`safeStorage`) Encryption**: Passwords, TOTP secrets, recovery codes, proxy credentials, OAuth client secrets, refresh tokens, and 7-day soft-delete recycle bin snapshots are encrypted and bound to the local Windows user account.
- **Safe Email Rename**: Mistyped an imported email? Unlock and fix it in the account editor without losing the UUID-linked Chrome profile, secrets, or history.
- **7-Day Encrypted Recycle Bin**: Accidentally deleted accounts can be restored individually or by batch with full secrets intact.

### 3. Power-User Desktop Experience
- **High-Density Workspace**: Clickable header sorting, custom groups, Shift range selection, 16-item right-click context menu, double-click inline note editing, compact density toggle, and hideable columns.
- **Non-Blocking Background Tasks**: Collapse long batch operations into a live background capsule with system notifications on completion.
- **Keyboard-First & System Tray**: `Ctrl+K` command palette, `Ctrl+N` / `Ctrl+F` shortcuts, floating toast notifications, and optional minimize-to-tray background operation.
- **Floating Assistant & Native Autofill**: Always-on-top compact helper with searchable quick-switcher, live RFC 6238 2FA countdown, and Windows UI Automation autofill (no `--enable-automation` flag).

### 4. Smart Multi-Delimiter Import, OAuth & Optional Workflows
- **Smart Import Engine**: Parses `----`, `--`, Tab, `|`, `;`, `,`, English `:`, full-width `：`, CSV (with optional `RT` column), and JSON arrays — automatically protecting `otpauth://` URIs, passwords containing colons/commas, and `--` inside refresh tokens.
- **Pre-Save RT Ownership Verification**: Optionally exchanges each imported refresh token to verify its real Google email via `userinfo` before binding, catching mismatched/revoked tokens with one-click reassignment or email correction.
- **Optional OAuth, Quota & Verification Modules**: Loopback PKCE OAuth authorization, background quota refresh, region/age/payment/family-group inspection, CPA/AGY export, and a manually triggered SMS verification queue.

---

## 🔒 Architecture & Security

```mermaid
flowchart LR
    UI["Renderer UI (Sandbox + Strict CSP)"] -->|Preload IPC| Main["Electron Main Process"]
    Main --> DB["SQLite Store (Metadata & Quota)"]
    Main --> Vault["DPAPI Vaults (Passwords / 2FA / Proxy / RT / Trash)"]
    Main --> Bridge["Local Auth Proxy Bridge (HTTP / SOCKS5)"]
    Main --> UIA["Windows UI Automation (Zero-Flag Autofill)"]
    Bridge --> Chrome["Isolated Chrome / Optional ShardX Profiles"]
    UIA -.-> Chrome
```

- **Strict Electron Hardening**: Every window runs with `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, and strict CSP (`default-src 'self'; script-src 'self'; style-src 'self'`).
- **Zero Hardcoded Secrets**: No OAuth `client_secret` is embedded in this repository. Credentials are supplied by the user via DPAPI UI settings or environment variables.
- See [SECURITY.md](SECURITY.md) for the full threat model and vulnerability disclosure policy.

---

## ⚡ Quick Start

### Option 1: Portable Windows Build (Recommended)
1. Download `ChromeDeck-<version>-win-x64.zip` from **[GitHub Releases](https://github.com/QingMU-9917/ChromeDeck/releases/latest)**.
2. Extract to any folder and double-click **`ChromeDeck.exe`** (requires Google Chrome installed on Windows).

> **Note on Windows SmartScreen**: Because open-source portable builds are not yet signed with a paid EV code-signing certificate, Windows Defender SmartScreen may display an *"Unknown publisher"* prompt on first launch. Click **More info → Run anyway**, or build directly from source below.

### Option 2: Run or Package from Source
Requirements: **Windows 10/11 (x64)** and **Node.js >= 22**.

```bash
git clone https://github.com/QingMU-9917/ChromeDeck.git
cd ChromeDeck
npm install
npm test             # Run all 76 unit tests
npm start            # Auto-installs Electron binary if missing, then launches app
npm run package:win  # Builds portable folder & release/ChromeDeck-*.zip
```

---

## ⚙️ Optional Configuration

### 1. OAuth Client Credentials (Only Needed for OAuth / RT Features)
If you only use ChromeDeck as an isolated multi-Chrome profile, proxy, and 2FA manager, **no OAuth setup is required**.

To enable Google OAuth login, RT refresh, ownership verification, or quota sync, supply your own Google OAuth Desktop Client credentials via either method:
- **UI Settings (Recommended)**: Open **Global Settings → 4. OAuth Client Credentials** and save (encrypted via Windows DPAPI in `<dataDir>/credentials/oauth-client.json`).
- **Environment Variables**:
  ```powershell
  $env:CAW_OAUTH_CLIENT_ID="your-client-id.apps.googleusercontent.com"
  $env:CAW_OAUTH_CLIENT_SECRET="your-client-secret"
  ```

### 2. Optional External Extension (`google-qr-sms-helper`)
This repository **does not bundle or distribute** third-party browser extensions. If you wish to load the external MIT extension `google-qr-sms-helper` on demand during verification, extract it to any of the following lookup paths:
1. Custom env var: `CAW_QR_SMS_HELPER_DIR=<path-to-extension>`
2. Data directory: `<dataDir>\extensions\google-qr-sms-helper\manifest.json`
3. User home: `%USERPROFILE%\chrome-ext\google-qr-sms-helper\manifest.json`

### 3. Optional Fingerprint Kernel (ShardX Chromium)
Place your own ShardX Chromium binary at `runtime/shardx-chromium/ShardX-Windows/chrome.exe` beside the app, or set a custom path in **Global Settings**.

---

## 🗺️ Roadmap

- [x] UUID-isolated multi-Chrome profiles & per-profile HTTP/SOCKS5 auth proxy bridge
- [x] Windows DPAPI encrypted vaults (passwords, TOTP, proxy pool, RT, 7-day trash)
- [x] 8 themes, `Ctrl+K` command palette, system tray, non-blocking background tasks & floating quick-switcher
- [x] Safe email rename, smart colon/RT co-import & automatic RT ownership verification
- [x] Automated Windows portable CI & Release builds via GitHub Actions
- [ ] **In-app English / Chinese UI switcher (i18n)**
- [ ] **Passphrase-encrypted cross-machine workspace backup & restore (AES-256-GCM)**
- [ ] **Lightweight GitHub Release update checker**
- [ ] **Modular feature toggles** (hide OAuth/RT/5sim panels for pure multi-profile users)

Have an idea or want to help build one of these? Join [GitHub Discussions](https://github.com/QingMU-9917/ChromeDeck/discussions) or read [CONTRIBUTING.md](CONTRIBUTING.md)!

---

## ⭐ Star History

<a href="https://star-history.com/#QingMU-9917/ChromeDeck&Date">
  <img src="https://api.star-history.com/svg?repos=QingMU-9917/ChromeDeck&type=Date" alt="Star History Chart" width="680" />
</a>

---

## ⚠️ Disclaimer & License

- **Disclaimer**: ChromeDeck is built for personal multi-account browser isolation, local workspace organization, and development testing. Users are solely responsible for complying with applicable laws and the Terms of Service of any third-party platforms they access.
- **License**: Released under the [MIT License](LICENSE).
- **Credits**: Original Windows Chrome detection and isolated profile launch concepts inspired by [gorkys/chromeProfileManage](https://github.com/gorkys/chromeProfileManage) (MIT). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
