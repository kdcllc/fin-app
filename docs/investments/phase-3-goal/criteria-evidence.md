# Phase 3 — executable-criteria evidence

Recorded 2026-12-22 on branch `feat/investments-foundation` at `4a13545` (before any phase 3
code), from the repo root. This clone has no `_memory/work/` or `_kit/`, so the evidence
lives here, as in phase 2. Scratch files were made in a `mktemp -d /tmp/p3ev.XXXX` directory
(outside the repo) and deleted after the runs. Note: `grep -c` exits 1 when it prints 0, and
`grep` here is ugrep (exit 2 with a warning for a missing file).

## 01 AC3 — no floating-point column type in the migration's code lines

True negative (current 0034, sections 1-5; comment lines are skipped, because the header
says "No REAL columns"):

```text
$ grep -vE '^\s*--' src-tauri/migrations/0034_investments.sql | grep -niE '\b(REAL|FLOAT|DOUBLE|NUMERIC)\b'
exit=1
```

True positive (scratch file):

```text
$ printf -- '-- comment REAL\nCREATE TABLE t (x REAL);\n' > $D/m.sql
$ grep -vE '^\s*--' $D/m.sql | grep -niE '\b(REAL|FLOAT|DOUBLE|NUMERIC)\b'
1:CREATE TABLE t (x REAL);
exit=0
```

## 01 AC4 — sections 1-5 of 0034 unchanged (no deleted lines)

```text
$ git diff --numstat 4a13545 -- src-tauri/migrations/0034_investments.sql | cut -f2
(no output while the file is unchanged; after task 01 it must print 0)
exit=0
```

## 02 AC3 / 03 AC7 — no float parsing in the new core files

Not runnable yet: `src/core/retirement-settings.ts` (task 02) and `src/core/retirement.ts`
(task 03) do not exist.

```text
$ grep -nE "parseFloat|toFixed|Math\.(round|floor|ceil|pow)" src/core/retirement.ts src/core/retirement-settings.ts
ugrep: warning: src/core/retirement.ts: No such file or directory
ugrep: warning: src/core/retirement-settings.ts: No such file or directory
exit=2
```

True positive (scratch file):

```text
$ printf 'export const r = (t: string) => parseFloat(t);\n' > $D/retirement.ts
$ grep -nE "parseFloat|toFixed|Math\.(round|floor|ceil|pow)" $D/retirement.ts
1:export const r = (t: string) => parseFloat(t);
exit=0
```

The task 02 and 03 evaluators record the true negative (no output, exit 1) on the finished files.

## 03 AC8 — no contribution-limit amount hard-coded in code

The pattern lists the seeded amounts in cents that are distinctive enough to grep
(2025-2027 deferral, IRA, HSA and 415(c) figures).

True negative (current tree):

```text
$ grep -rnE '\b(2350000|2450000|2550000|700000|750000|430000|440000|450000|855000|875000|900000|7000000|7200000|7500000)\b' src/core src/modules
exit=1
```

True positive (scratch file):

```text
$ printf 'const IRA_LIMIT_CENTS = 750000;\n' > $D/limits.ts
$ grep -nE '\b(2350000|2450000|2550000|700000|750000|430000|440000|450000|855000|875000|900000|7000000|7200000|7500000)\b' $D/limits.ts
1:const IRA_LIMIT_CENTS = 750000;
exit=0
```

Task 03's evaluator re-runs it on the finished core, task 04's on the finished module.

## 05 AC3 — the old "not in this release" help line

True positive on the current tree (before task 05); task 05 must make this print 0:

```text
$ grep -c "Retirement views" src/help/topics/investments-topics.ts
1
exit=0
```
