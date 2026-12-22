# Phase 4 — executable-criteria evidence

Recorded 2026-12-22 on branch `feat/investments-foundation` at `19839b6` (before any phase 3
or phase 4 code), from the repo root. This clone has no `_memory/work/` or `_kit/`, so the
evidence lives here, as in phases 2 and 3. Scratch files were made in a
`mktemp -d /tmp/p4ev.XXXX` directory (outside the repo) and deleted after the runs. Note:
`grep` here is ugrep (exit 2 with a warning for a missing file); `grep -c` exits 1 when it
prints 0.

## 01 AC3 — no floating-point column type in the migration's code lines

True negative (current 0034, sections 1-5; comment lines are skipped because the header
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

## 01 AC4 — sections 1-8 of 0034 unchanged (no deleted lines in the task commit)

Not runnable yet: it is run on task 01's commit (`HEAD~1 HEAD`). On the current tree the
last commit does not touch the file, so it prints nothing:

```text
$ git diff --numstat HEAD~1 HEAD -- src-tauri/migrations/0034_investments.sql | cut -f2
exit=0
```

Both directions on a scratch repository (`$D/repo`, file `f.sql`):

```text
# commit two replaces line "b" with "d" (one deleted line) -> true positive
$ git diff --numstat HEAD~1 HEAD -- f.sql | cut -f2
1
# commit three only appends "e" -> true negative
$ git diff --numstat HEAD~1 HEAD -- f.sql | cut -f2
0
```

## 02 AC3 — no float parsing or float rounding in the new core files

Not runnable yet: the files are created by task 02.

```text
$ grep -nE "parseFloat|toFixed|Math\.(round|floor|ceil|pow)" src/core/metal-math.ts src/core/metal-types.ts src/core/repositories/metal-products.ts
ugrep: warning: src/core/metal-math.ts: No such file or directory
ugrep: warning: src/core/metal-types.ts: No such file or directory
ugrep: warning: src/core/repositories/metal-products.ts: No such file or directory
exit=2
```

True positive (scratch file):

```text
$ printf 'export const f = (t: string) => Math.round(parseFloat(t) * 100);\n' > $D/metal-math.ts
$ grep -nE "parseFloat|toFixed|Math\.(round|floor|ceil|pow)" $D/metal-math.ts
1:export const f = (t: string) => Math.round(parseFloat(t) * 100);
exit=0
```

The task 02 evaluator records the true negative (no output, exit 1) on the finished files.
Task 03 AC4 uses the same pattern on `src/core/metals.ts` and `src/core/metal-valuation.ts`
(created by task 03); the scratch true positive above covers the pattern.

## 02 AC4 / 03 AC5 — one source for the troy-ounce constant

Current tree (before task 02, the constant appears nowhere; after task 02 it must print
exactly `src/core/metal-math.ts`):

```text
$ rg -l '311034768' src
exit=1
```

Scratch tree (`$D/src`), true negative then true positive:

```text
$ printf 'export const TROY = { num: 311034768n, den: 10000000n };\n' > $D/src/core/metal-math.ts
$ (cd $D && rg -l '311034768' src)
src/core/metal-math.ts
$ printf 'const G = 311034768n;\n' > $D/src/modules/x.ts
$ (cd $D && rg -l '311034768' src | sort)
src/core/metal-math.ts
src/modules/x.ts
```

## 04 AC3 — no float parsing or rounding in the new UI files

Not runnable yet: the files are created by task 04.

```text
$ grep -nE "parseFloat|toFixed|Math\.(round|floor|ceil|pow)" src/modules/investments/Metal*.tsx src/modules/investments/MoveMetalDialog.tsx src/modules/investments/SpotPriceDialog.tsx src/modules/investments/metal-labels.ts
ugrep: warning: src/modules/investments/Metal*.tsx: No such file or directory
ugrep: warning: src/modules/investments/MoveMetalDialog.tsx: No such file or directory
ugrep: warning: src/modules/investments/SpotPriceDialog.tsx: No such file or directory
ugrep: warning: src/modules/investments/metal-labels.ts: No such file or directory
exit=2
```

True positive (scratch file):

```text
$ printf 'export const pct = (bp: number) => (bp / 100).toFixed(2);\n' > $D/metal-labels.ts
$ grep -nE "parseFloat|toFixed|Math\.(round|floor|ceil|pow)" $D/metal-labels.ts
1:export const pct = (bp: number) => (bp / 100).toFixed(2);
exit=0
```

The task 04 evaluator records the true negative on the finished files.

## 05 AC3 — the old "not in this release" metals line

True positive on the current tree (before task 05); task 05 must make this print 0:

```text
$ grep -c "Details for precious metals" src/help/topics/investments-topics.ts
1
exit=0
```

True negative (scratch copy of the topic file without that line):

```text
$ grep -v "Details for precious metals" src/help/topics/investments-topics.ts > $D/topics.ts
$ grep -c "Details for precious metals" $D/topics.ts
0
exit=1
```

## 05 AC4 — CHANGELOG hunks only inside `## [0.32.0]`

Not runnable yet: it is read on task 05's commit (`git diff HEAD~1 HEAD -- CHANGELOG.md`);
the evaluator checks that every hunk header line number falls between the `## [0.32.0]`
heading and the next `## [` heading of the finished file. Same check as phase 3 task 05.
