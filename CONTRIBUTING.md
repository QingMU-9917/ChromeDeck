# Contributing to ChromeDeck

Thank you for your interest in contributing to **ChromeDeck**! Contributions of all kinds are welcome — bug reports, feature requests, documentation improvements, UI polish, translations (i18n), and pull requests.

## Development Setup

Requirements:
- **Windows 10 / 11 (x64)**
- **Node.js >= 22** (uses native `node:sqlite` and `node:test`)

```bash
git clone https://github.com/QingMU-9917/ChromeDeck.git
cd ChromeDeck
npm install
npm test
npm start
```

> **China mirror tip:** If downloading Electron is slow:
> ```powershell
> $env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
> npm install --registry=https://registry.npmmirror.com
> ```

## Codebase Overview

| Path | Purpose |
| :--- | :--- |
| `desktop/main.cjs` | Electron main process, IPC router, window lifecycle, tray, background jobs |
| `desktop/store.cjs` | SQLite account, quota & token history storage, CSV import/export |
| `desktop/secrets.cjs` | DPAPI-encrypted password, TOTP (RFC 6238), and proxy credential vault |
| `desktop/proxy-bridge.cjs` | Local HTTP/SOCKS5 auth proxy bridge (eliminates Chrome proxy auth popups) |
| `desktop/proxy-pool.cjs` | Encrypted proxy pool, latency probing, balanced assignment |
| `desktop/rt.cjs` & `desktop/oauth.cjs` | Loopback PKCE OAuth, DPAPI client config, RT ownership verification & quota check |
| `desktop/batch-import.cjs` | Multi-delimiter (`----`, `:`, `：`, Tab, CSV, JSON) account & RT parser |
| `desktop/autofill.cjs` | Native Windows UI Automation autofill (zero `--enable-automation` flags) |
| `desktop/floating.cjs` | Always-on-top quick-switcher & live 2FA floating assistant |
| `desktop/trash.cjs` | 7-day DPAPI-encrypted soft-delete recycle bin |
| `src/renderer/` | Vanilla HTML/CSS/JS renderer under strict CSP (`sandbox: true`, zero inline styles) |

## Pull Request Guidelines

1. **Keep strict security boundaries**:
   - Never relax `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, or CSP rules.
   - Never add inline `style="..."` or inline `<script>` in HTML files.
   - Never hardcode secrets, OAuth `client_secret`, real emails, or real proxy IPs.
2. **Add unit tests**: Every backend/parser/storage change should include tests in `desktop/v04.test.cjs`, `desktop/rt.test.cjs`, `desktop/queue.test.cjs`, or `lib/verify-flow.test.js`.
3. **Verify before opening a PR**:
   ```bash
   npm test
   ```
   All tests must pass with `0` failures.

## Need Help?

Open a thread in [GitHub Discussions](https://github.com/QingMU-9917/ChromeDeck/discussions) or check open issues labeled `good first issue`.
