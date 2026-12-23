# Task 03: The data-brokers module pages

## Objective

An `AppModule` with Family (members and consent), Brokers (catalog, on/off) and Letters
(preview the next letters, Send) pages and a settings section (residence state, reply-to,
intro and closing with the allowlist's messages).

```yaml
# --- task ownership contract ---
writes:
  - src/modules/data-brokers/
  - src/modules/installed.ts
  - src/styles/pages/data-brokers.css
  - src/App.css
  - tests/modules/data-brokers.test.tsx
reads:
  - src/modules/README.md
  - src/modules/types.ts
  - src/modules/business/
depends_on: ["02-core"]
owner: implementer
rewrite_semantics: targeted-insertion
eval_depth: full
```

## Requirements

- [ ] Follows `src/modules/README.md`: compiled in, reads and writes only through `src/core`, one line in `INSTALLED_MODULES`, tests pinning the module list updated.
- [ ] `isActive` is true when the book has at least one member (the setup page opens from the settings section).
- [ ] The Letters page shows each letter's full text before sending; nothing is sent from this task (task 04 adds the action).

## Acceptance Criteria

1. Adding, editing and archiving a member works; consent `none` shows as skipped — verification: component test.
2. Turning a broker off removes its letters from the preview — verification: component test.
3. One browser check per page (at most 6 screenshots) — verification: screenshot.
