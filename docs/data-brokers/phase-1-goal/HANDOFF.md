# Handoff — data-brokers-foundation (phase 1)

Shipped in 0.38.0. This file is the original handoff; the shipped behavior is described in
[../README.md](../README.md) and the Data brokers help topic.

## Done (handoff PR)

- `docs/data-brokers/README.md`: what the module does, rules to keep, mapping and phases.
- This goal and five task files (fin-app format). To start, copy this folder into
  `_memory/work/goals/data-brokers-foundation/` and run `/feature resume data-brokers-foundation`,
  or `/feature` and confirm the Q&A defaults in `goal.md`.
- Migrated from data-broker-removal (MIT, same owner), with tests:
  `src/core/data-broker-types.ts`, `data-broker-catalog.ts` + `data-broker-catalog.json`
  (694 brokers), `data-broker-legal.ts`, `data-broker-letters.ts`;
  `tests/core/data-broker-*.test.ts`. Not wired into `src/core/index.ts` or any page yet.
- `THIRD_PARTY_NOTICES.md`: the broker registry data (gary23w/f-ck_data_brokers, MIT).

## Next

- Phase 1 alignment: confirm the ten Q&A defaults in `goal.md`, estimate agent runs (fin-app
  hard limits: ≤ 5 tasks, ~20 runs), then Phase 3 goal evaluation.
- Phase 2 (replies, follow-ups) needs the Graph `Mail.Read` scope added to
  `outlook_auth.rs` (today `Mail.Send User.Read offline_access`) and a decision on which
  mailbox replies go to.

## Source

The Python project stays the reference for behavior: https://github.com/kdcllc/data-broker-removal
(`src/dbr/letters.py`, `legal.py`, `followups.py`, `ledger.py`, `agents/inbox.py`).
