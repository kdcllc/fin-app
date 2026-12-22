# Phase 2 — executable-criteria evidence

Recorded 2026-12-22 on branch `feat/investments-foundation` at `aa2b72e` (before any phase 2
code), from the repo root. This clone has no `_memory/work/` or `_kit/`, so the evidence
lives here. Scratch files were made in a `mktemp -d /tmp/p2ev.XXXX` directory (outside the
repo) and deleted after the runs. Note: `grep -c` exits 1 when it prints 0.

## 01 AC7 — no new crates, `arbitrary_precision` absent

True negative (current tree):

```text
$ git diff main -- src-tauri/Cargo.lock | grep -c '^+\[\[package\]\]'
0
exit=1
$ grep -n arbitrary_precision src-tauri/Cargo.toml
exit=1
```

True positive (scratch files under `/tmp`):

```text
$ printf '+[[package]]\n+name = "scratch-crate"\n+version = "0.0.1"\n' > $D/lock.diff
$ grep -c '^+\[\[package\]\]' $D/lock.diff
1
exit=0
$ cp src-tauri/Cargo.toml $D/Cargo.toml   # then serde_json line set to features = ["arbitrary_precision"]
$ grep -n arbitrary_precision $D/Cargo.toml
25:serde_json = { version = "1", features = ["arbitrary_precision"] }
exit=0
```

## 02 AC7 — no float parsing of price text

Not runnable yet: `src/core/price-refresh.ts` and `src/price-quotes.ts` are created by task 02.

```text
$ grep -nE "parseFloat|toFixed|Math\.(round|floor|ceil|pow)" src/core/price-refresh.ts src/price-quotes.ts
ugrep: warning: src/core/price-refresh.ts: No such file or directory
ugrep: warning: src/price-quotes.ts: No such file or directory
exit=2
```

True positive (scratch file under `/tmp`):

```text
$ printf 'export function bad(text: string): number {\n  return parseFloat(text);\n}\n' > $D/price-refresh.ts
$ grep -nE "parseFloat|toFixed|Math\.(round|floor|ceil|pow)" $D/price-refresh.ts
2:  return parseFloat(text);
exit=0
```

The task 02 evaluator records the true negative (no output, exit 1) on the finished files.

## 04 AC3 — the old CHANGELOG sentence

True positive on the current tree (before task 04); task 04 must make this print 0:

```text
$ grep -c "come in a later version" CHANGELOG.md
1
exit=0
```
