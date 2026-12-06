---
name: design-lean-org
description: Draft a leaner organization from the AI agents a person lists: which to merge, retire, put under a job contract or review less, each with the rule and bar behind it. Pure function, no key needed. Every dollar is advisory and the draft is a proposal, not a measurement.
---

# Design a lean org

The person describes the agents their company employs; Metrxbot applies the
same rules the workforce review uses and returns what a line manager would look
at first. It reads nothing from any account and stores nothing.

## Steps

1. Collect from the person, asking only for what they have not said. Per agent:
   - `key`: the agent's name. Required.
   - Optional: `job` (what it is for), `monthly_spend_usd`, `tasks` (tasks in
     the period), `events` (calls in the period), `idle_days` (days since its
     last call), `has_contract` (true or false),
     `calls_per_task` (`median`, `p90`, `tasks`, and `total_calls` to price it),
     `reviewers` (a list of `id`, `reviewed`, `corrected`),
     `human_baseline_usd_per_review`, and `shared_task_share_with` (a list of
     `agent_key` and `shared_tasks` for another agent in the list that worked
     the same tasks).
   - Optional for the whole call: `period_days` (the days the counts cover,
     default 30) and `thresholds` (only if they want different bars).
     Do not guess a number. A field left out means that rule is not judged, and
     the result says so.
2. Call `metrx_design_lean_org` with `{ "agents": [...] }`. No key is needed.
   On `invalid_params`, relay each field message and ask for the fix.
3. Relay the result. The `label` is `proposal-not-measured` and `money_label`
   is `advisory`: say both in the first line.
   - **Proposed roster** (`lean_org`): who stays (`keep`), who retires, which
     agents merge, who needs a contract, whose review can shrink, which agents
     have a retry loop.
   - **Each recommendation**: the `action`, the `agents`, the `rule` it came
     from (`idle_agent`, `no_contract`, `overlap`, `reviewer_low_catch`,
     `review_reduction`, `retry_loop`), `n` against `threshold`, the `reason`,
     `money_usd` with the word "advisory" (or `money_note` when it is null),
     and `measure`, what to measure to prove the change.
   - **Below the bar** (`below_threshold` is true): list apart as a direction
     with what would confirm it; they are not in the proposed roster.
   - `warnings`: relay each one.
4. Offer the next step: `/metrx-desk:draft-job-contract` for any agent that
   needs a contract, and `/metrx-desk:weekly-decisions` to record a decision.

## Rules

- Every dollar is the person's own input run through a stated rule. Never call
  it measured, and never present the total as a saving.
- Name the rule and the bar behind every recommendation. If the person asks
  why, quote the `reason`.
- Do not promise what a merge or a retirement will achieve; it is a proposal
  that needs the `measure` step to be proven.
- Do not retire or change anything for the person; recording a decision is a
  separate step they state.
