---
name: monthly-review-pack
description: Build this period's workforce review pack for your own organization, store it, and hand back the share link, the spreadsheet download and a memo you can paste into an email. Needs a Metrxbot API key with the write scope. The memo is a recommendation, never a decision.
---

# Monthly review pack

The pack is the workforce review frozen at one moment: the roster, the
candidate changes and the decisions on record, stored under a share page and a
spreadsheet. Metrxbot keeps the newest 12 packs for the organization. It is the
page a manager sends to the person who signs off.

## Steps

1. Call `metrx_create_review_pack`. It needs a Metrxbot API key with the
   `write` scope; without one it returns `auth_required`, and a read key
   returns `insufficient_scope`. Relay the `user_message` and point at
   `/metrx-desk:connect-metrx`. Pass `idempotency_key` built from the
   organization's period (for example `pack-2026-12`) so a retry returns the
   first pack instead of storing a second. Pass `share: true`: this pack is
   for sending, and a pack made through a key or the connector has no public
   link unless it asks for one. Leave `share` out only when the person says
   the pack must have no link.
2. If the tool returns `review_unavailable`, relay its `user_message` and the
   `retry_after_seconds`, then stop. Never invent numbers to fill the gap.
3. Print the result as it came back:
   - `url`: the share page (anyone with the link can read it; say so).
   - `xlsx_url`: the spreadsheet download.
   - `as_of`: when the figures were taken, and `hash`: the pack's fingerprint.
   - `created: false` means the key had been used before and this is the first
     pack, not a new one. Say that.
   - `url` and `xlsx_url` are null when no link was asked for; say the pack is
     stored without a link.
   - `org_changes.source` other than `live` means the overlap, reviewer,
     retry-loop and review-reduction candidates could not be read this time
     (`reason` says why). Say those four are missing from this pack.
   - A link can be withdrawn later on the Review packs page in the dashboard
     (`/reports/packs`); say so when you hand the link over.
4. For the memo, call `metrx_get_workforce_review` with `{ "org": "me" }` and
   write a short plain-text memo from that document: the period, spend with its
   `spend_label`, cost per confirmed outcome beside the owner-declared human
   baseline when both exist, then each fired candidate as one line (the
   `rule`, the `agent_keys`, `n` against `threshold`, `money_usd` or the words
   "insufficient data" with its `money_label`, and the `proof`). Keep every
   label word next to its figure. If the document is marked `synthetic`, say
   "Synthetic demo data" in the first line.
5. End the memo with this sentence: "These are recommendations for you to
   decide; nothing here has been changed." Then offer
   `/metrx-desk:weekly-decisions` to record the decisions.

## Rules

- Every figure keeps its label (`measured`, `owner-declared`, `advisory`,
  `insufficient data`, `synthetic`). Never drop a label to make a sentence
  read better.
- A candidate under its bar (`below_threshold`) is a direction, not a finding:
  list it apart, with what would confirm it.
- No percentage, saving or ROI that is not literally in the document with its
  label.
- Do not decide for the manager, and do not record a decision they did not
  state.
