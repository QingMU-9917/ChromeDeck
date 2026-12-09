# Security Policy

## Local Security Model

ChromeDeck is a **100% local-first** Windows desktop application:

- **No telemetry / no central server**: Account metadata is stored locally in SQLite (`data/accounts.sqlite3`), and network requests only go directly to endpoints explicitly initiated by the user (e.g., Google OAuth/APIs, configured proxy endpoints, or optional 5sim API).
- **Windows DPAPI encryption**: Passwords, TOTP secrets, recovery codes, proxy credentials, OAuth client secrets, Google Refresh Tokens, 5sim API keys, and 7-day trash backups are encrypted via Electron's `safeStorage` (Windows DPAPI) tied to the local Windows user account.
- **Renderer isolation**: All `BrowserWindow` instances run with `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, and strict `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self'`).
- **No hardcoded OAuth secrets**: The open-source release contains no embedded `client_secret`; credentials are supplied by the user via UI (DPAPI-encrypted) or environment variables.

## Reporting a Vulnerability

If you discover a security issue (such as credential leakage, IPC privilege escalation, command injection, or path traversal), please **do not** open a public issue with exploit details. Instead, use GitHub's private Security Advisory reporting feature on this repository, or contact the maintainer privately with reproduction steps.
