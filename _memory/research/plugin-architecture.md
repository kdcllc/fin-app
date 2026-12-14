---
title: "Core ledger plus add-ons: built-in modules first, Non-profit as the test"
topic: plugin-architecture
date: 2026-12-13
status: shipped
recheck_by: 2027-06-13
shipped_in: [0.14.1]
goals: [module-registry]
supersedes: []
memory: [20261213T214725Z-ed5cdc0b]
---

# Core ledger plus add-ons: built-in modules first, Non-profit as the test

## Question

Can fin-app become a small core (the ledger) plus add-ons anyone can develop, with the existing
Business features extracted as one add-on and Non-profit added as another, without risking
existing books?

Scratch: `_memory/work/research/plugin-architecture/` (prompt, report, review).

## Load-bearing conclusions

- **Built-in modules first.** Features register their pages, cards, actions, settings and assistant
  tools with an internal registry and are compiled into the app. Business goes first.
- **No third-party runtime code now.** Any code in the main webview can run any SQL on the book
  through `db_select`/`db_execute`/`db_batch`, and there is no outside demand yet.
- **Tauri plugins are compiled in**, so they are not a runtime add-on mechanism.
- **If third-party code is ever allowed:** sandboxed iframes with no Tauri IPC, a host-brokered typed
  API, and proposals instead of ledger writes (the Wealthfolio model).
- **Funds need core support.** A generic dimension on splits, with optional per-dimension balancing,
  must live in the core. A module alone cannot enforce it.
- **The ledger is not ready for dimensions.** Editing a transaction replaces its splits (new ids),
  several importers insert splits directly, and reports count only two-split expense payments.
- **Keep the single migration list** while modules are built in. Per-module versions matter only if
  modules ship separately.
- **Newer local books open writable in older apps** (only shared books are protected). Ship a guard
  well before the fund schema.

## Per-question findings

Confidence: **high** = documented by an official source · **medium** = several
independent sources agree · **low** = inferred or single community source.

### Q1: Precedents
- Wealthfolio, a Tauri app, runs add-ons in sandboxed iframes behind a brokered API [1] — high.
- Actual Budget missed its 2025 plugin goal because plugins tended to break existing features [2] — high.
- ERPNext's extraction of modules caused upgrade failures where core still imported moved code
  [3] — low. Remove imports before moving code.

### Q2: Tauri limits
- Runtime plugin loading is out of Tauri's scope [4] — medium (maintainer comment, 2023).
- Capabilities apply to windows and webviews; on Linux and Android an iframe's requests cannot be
  told apart from the window's [5] — high.

### Q3–Q5: Trust, data, API
- Add-on data belongs in the book file, for foreign keys, atomic writes and one backup — low.
- SQLite's authorizer is not enough on its own to confine an add-on [6] — medium.

### Q6: Non-profit
- Net assets are reported in two classes, with and without donor restrictions, and expenses by
  function and nature [7] — high.
- ERPNext offers mandatory dimensions and automatic balancing entries per dimension [8] — high.
- Rules for pledges, grants and in-kind gifts were not researched.

### Q7: Cost and demand
- Effort ratings in the report are estimates — low.

## Decisions

- **Adopted (2026-12-13):** built-in modules behind a registry, Business first, plus read-only opening
  of newer local books (goal `module-registry`).
- **Deferred:** funds and Non-profit, until a real organization or its needs are known; third-party
  code, until there is outside demand.

## Open questions

- Which real non-profit would use this, and what does it need first? None is identified yet. Small
  organizations sometimes run on a custom database such as FileMaker, so donor and contact records,
  and importing them, may matter as much as the accounting. Blocks the Non-profit scope.
- How should dimensions survive transaction edits: stable split ids or carry-through? Blocks the
  fund schema.
- Accounting rules for pledges, grants and in-kind gifts, from primary sources. Blocks Non-profit.

## Sources

Checked on 2026-12-13: 1, 2, 5, 8. The others are cited from the report and were not re-checked.

1. [Introducing Wealthfolio Add-ons](https://wealthfolio.app/blog/introducing-addons/)
2. [Roadmap for 2026](https://actualbudget.org/blog/roadmap-for-2026/) — Actual Budget
3. [ModuleNotFoundError after loan module move](https://discuss.frappe.io/t/modulenotfounderror-no-module-named-erpnext-loan-management-doctype-loan-repayment-loan-repayment/107422) — Frappe Forum
4. [How to Dynamically Load Plugins, issue #8090](https://github.com/tauri-apps/tauri/issues/8090) — Tauri
5. [Capabilities](https://v2.tauri.app/security/capabilities/) — Tauri docs
6. [Defense Against The Dark Arts](https://www.sqlite.org/security.html) — SQLite docs
7. [ASU 2016-14](https://storage.fasb.org/ASU_2016-14.pdf) — FASB
8. [Accounting Dimensions](https://docs.frappe.io/erpnext/user/manual/en/accounting-dimensions) — ERPNext docs
