---
title: "Securing fin-app at rest: SQLCipher, envelope keys, recovery kit and unlock"
topic: app-security-at-rest
date: 2026-12-22
status: shipped
recheck_by: 2027-06-22
shipped_in: [0.37.0]
goals: [book-encryption-at-rest]
supersedes: []
memory: [20261222T195258Z-0a80792e]
---

# Securing fin-app at rest: SQLCipher, envelope keys, recovery kit and unlock

## Question

How to protect the book, its backups and the statements archive on the installed machine:
require a password or a one-time sign-in, encrypt at rest, keep a shared book openable on
the owner's second computer, and never lose data to a forgotten password unless the owner
explicitly accepts that. Fully offline, no server.

## Load-bearing conclusions

- **Engine: SQLCipher** through rusqlite's `bundled-sqlcipher` (or `-vendored-openssl`),
  keyed with a **raw 256-bit DEK** (no SQLCipher PBKDF2), `cipher_compatibility=4`, per-page
  HMAC. SEE (closed, paid) and whole-file app encryption (crash = data loss) rejected;
  sqlite3mc is a fallback if Windows OpenSSL builds stay painful.
- **Envelope keys:** the DEK is wrapped (XChaCha20-Poly1305) in a portable key header
  (`fin-app.db.keys`) with a **passphrase slot** (Argon2id, ≥ 64 MiB, calibrated ~0.5–1 s,
  capped) and a **recovery slot** (printed 128–256-bit recovery key). Header replicas: sidecar
  next to the book, local mirror, a copy beside each backup. OS keychain / Windows Hello /
  Touch ID are **per-device caches only**, never the sole protector.
- **No Microsoft-account "one-time sign-in"** for the key: an online identity cannot protect
  an offline key without a server or cloud KMS. Serverless equivalent, later: passkey with
  WebAuthn PRF.
- **Biometrics:** Windows Hello can bind a key (`KeyCredentialManager` signature → HKDF, or
  WebAuthn PRF); `UserConsentVerifier` only gates a prompt. macOS Touch ID key binding needs a
  code-signed, provisioned build; until then it is a prompt in front of a login-keychain item.
  Linux: no biometric key protection.
- **Lock:** 15 min idle default plus lock on OS lock/sleep/user switch; on lock, checkpoint,
  close the SQLCipher connection, zeroize the DEK, clear UI state. No wipe-after-N-tries.
- **Phase 2:** backups via `sqlcipher_export` with the same DEK; statements in `age` format
  with a DEK-derived X25519 identity, in-app viewer, temp-file sweep.
- **Limits to state plainly:** nothing in-app stops same-user malware; old plaintext copies on
  SSDs and in cloud version history can only be reduced (FDE + purge history).
- `tauri-plugin-stronghold` is deprecated: do not adopt.

## Per-question findings

Confidence: **high** = documented by an official source · **medium** = several
independent sources agree · **low** = inferred or single community source.

### Encryption engine and SQLCipher mechanics

SQLCipher keying (`PRAGMA key` first, raw-key hex form, verify with a `sqlite_master` probe and
`cipher_status`), `sqlcipher_export` migration (does not copy `user_version`/`auto_vacuum`),
`PRAGMA rekey`, WAL/journal encrypted, `cipher_integrity_check` [1][10] — confidence: high.
Backup API encrypted-to-encrypted since 4.3.0, not mixed [2] — medium (verify per build).
`VACUUM INTO` output encryption — **low / unverified**; fin-app's shared sync depends on it
(see Decisions). `cipher_memory_security` off by default; set ON [1] — high.
`libsqlite3-sys` 0.40 builds `bundled-sqlcipher` with `SQLITE_TEMP_STORE=2` — high (checked in
the crate's build.rs). Rekey time on ~100 MB — unknown, benchmark.

### Key management and unlock

Envelope design, header replicas, recovery-kit format — medium (pattern of 1Password,
BitLocker, FileVault [3][4][5]). Argon2id parameters from OWASP and RFC 9106 [6][7] — high;
desktop calibration values — low. Windows Hello signature-as-KEK — medium (community pattern,
not a Microsoft contract [8]). macOS data-protection keychain requires signing/provisioning
(TN3137, quoted secondhand) — medium. Online-identity key escrow not advisable — high.

### Lock UX and memory

Lock behaviour, 15-minute default, OS event hooks per platform — low (inferred; implement and
test). `secrecy`/`zeroize` for the DEK; passphrase crosses IPC once to a dedicated command —
medium. Rate limiting is mostly theater against offline attack; never wipe — high.

### Other files and FDE

`age` v1 for statements (STREAM chunks, per-file keys) [9] — high. FDE detection: Windows
`System.Volume.BitLockerProtection` (undocumented), macOS `fdesetup status`, Linux LUKS walk —
low. Policy: warn, default to encryption in shared mode, never refuse — judgment.

## Decisions

- **Adopted (direction, pending goal):** SQLCipher + raw DEK + envelope key header with
  passphrase and recovery slots; per-device keychain cache; idle lock; Phase 2 for backups and
  statements; no Microsoft-account escrow; no Stronghold.
- **Ingestion corrections (from codebase review):** shared-book sync makes every share copy
  with `VACUUM INTO` (`src-tauri/src/shared_sync.rs`), so a spike must prove `VACUUM INTO`
  output is encrypted under SQLCipher before any task depends on it (fallback:
  `sqlcipher_export`). The report's "write-back needs no key" is false for the current code:
  write-back runs on the keyed connection, so lock and exit-while-locked need a designed path.
  GnuCash SQLite files open through the same rusqlite build and must stay green (plain SQLite
  when no key is set). A `lastwrite.json` format gate must ship one release before encryption
  can be enabled on a shared book. Encryption migration is wizard-only, never automatic at
  open (dev runs must not encrypt a real book).
- **Rejected:** SEE; whole-file app-level encryption for the live book; Microsoft-account key
  escrow; `tauri-plugin-stronghold`; wipe after N failed attempts.

## Open questions

- `VACUUM INTO` and online-backup behaviour on the exact bundled SQLCipher version (spike).
- SQLCipher version bundled by `sqlcipher-src` for libsqlite3-sys 0.40; Windows (and ARM64)
  CI build with vendored OpenSSL.
- Rekey / export time and query overhead on a ~100 MB fixture book per OS.
- `KeyCredentialManager` for an unpackaged, unsigned Tauri app; `tauri-plugin-biometry`
  maintenance and audit status.
- Passkey PRF with a stable RP ID from a native desktop app (Phase 3).
- Dropbox / iCloud / Google Drive version retention; WebView2/WKWebView persistence of
  rendered content.

## Sources

All taken from the report's source list (accessed by the researcher, December 2026).

1. [SQLCipher API](https://www.zetetic.net/sqlcipher/sqlcipher-api/) — Zetetic
2. [SQLCipher Design](https://www.zetetic.net/sqlcipher/design/) — Zetetic; [Using the SQLite Online Backup API](https://discuss.zetetic.net/t/using-the-sqlite-online-backup-api/2631) — Zetetic forum
3. [About your Secret Key](https://support.1password.com/secret-key-security/) — 1Password Support
4. [BitLocker recovery overview](https://learn.microsoft.com/en-us/windows/security/operating-system-security/data-protection/bitlocker/recovery-overview) — Microsoft Learn
5. [FileVault recovery options](https://support.apple.com/en-om/guide/mac-help/mh35881/mac) — Apple Support
6. OWASP Password Storage Cheat Sheet — cited by name in the report (URL not listed)
7. RFC 9106 (Argon2) — cited by name in the report (URL not listed)
8. [Windows Hello ADR using KeyCredentialManager (shush PR #67)](https://github.com/kash-talel/shush/pull/67) — community; Microsoft Learn `RequestSignAsync` cited by name in the report
9. age v1 format — cited by name in the report; secondary: [age Encryption Guide](https://infosecmonkey.com/age-encryption-guide/)
10. [Encrypting a Plaintext SQLite Database to Use SQLCipher](https://www.zetetic.net/sqlcipher/encrypting-plaintext-databases/) — Zetetic
11. [rusqlite #966: Windows support for bundled-sqlcipher](https://github.com/rusqlite/rusqlite/issues/966) — GitHub

Full report (scratch, not tracked): `_memory/work/research/app-security-at-rest/report.md`;
ingestion review: `_memory/work/research/app-security-at-rest/review.md`.
