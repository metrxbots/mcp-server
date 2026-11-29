/**
 * Team Tools (team AI-use PR 4b-2, plan §5, §14.6, §14.7): a team's figures
 * and its goal. Never a person.
 *
 *   - get_team_scorecard → GET /team/scorecard            the /teams overview: every team
 *                                                          the caller may see, latest week
 *                                                          and a 13-week shipped trend
 *                        → GET /team/scorecard?team_id=   one team's 13 detail weeks and goal
 *   - set_team_goal      → POST /team/goals               publish a new goal version; an
 *                                                          omitted budget is sent as
 *                                                          keep_budget and SQL carries the
 *                                                          current one under its lock
 *
 * OAUTH-ONLY (MCP_OAUTH_ONLY_TOOLS). Both routes refuse API keys of every
 * scope (403 api_key_refused): who may see a team, and who may change its
 * goal, is a person's right, decided in SQL from that person's row. The
 * server factory lists these tools only when authMode is 'oauth'.
 *
 * NEVER A PERSON (§14.6 acceptance c). The routes return team figures only;
 * the scorecard blanks a goal's `owner_person_id` at the route. Every
 * response passes through `stripPersonFields` before anything is rendered, so
 * no id, name or email of a person can reach the chat even if a route grows
 * one later. No tool here takes or sends a person id either: set_team_goal
 * omits the owner and POST /api/team/goals keeps the current one.
 *
 * set_team_goal needs, for an owner or admin, a live 7-day MCP admin grant
 * (Settings, Security; §13.2) or a Clerk-enrolled factor; a team's manager
 * may set its goal too (the SQL decides). Archiving a goal has no tool: it
 * stays a dashboard act.
 *
 * NOTE: no value-imports from @modelcontextprotocol/sdk here (same rule as
 * self.ts and workforce.ts): apps/web's tests import this module directly.
 */

import { z } from 'zod';
import { dollarsToMicrodollars, microdollarsToDollars } from '../services/units.js';

/** Structural server type (registration surface only; the SDK stays type-free here). */
export interface TeamToolRegistrar {
  registerTool(
    name: string,
    config: {
      title: string;
      description: string;
      inputSchema?: Record<string, unknown>;
      annotations?: Record<string, unknown>;
    },
    handler: (args: any) => Promise<ToolText>
  ): unknown;
}

export interface ToolText {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

/** Structural client type: matches MetrxApiClient. */
export interface TeamApiClient {
  get<T>(
    path: string,
    params?: Record<string, string | number | boolean>
  ): Promise<{ data?: T; error?: string; status?: number }>;
  post<T>(
    path: string,
    body?: Record<string, unknown>
  ): Promise<{ data?: T; error?: string; status?: number }>;
}

const SCORECARD_PATH = '/team/scorecard';
const GOALS_PATH = '/team/goals';

/** The route's bounds (apps/web/app/api/team/goals/route.ts, 180 publish_team_goal). */
export const GOAL_OBJECTIVE_MIN = 3;
export const GOAL_OBJECTIVE_MAX = 280;
export const GOAL_KPI_MAX = 1_000_000;

// ── never a person ───────────────────────────────────────────────────────────

/**
 * Keys that name or identify a person. Removed at every depth of a team
 * response before it is read. `team_name` is a team's, not a person's, and
 * is kept; a bare `name` is dropped because a team row never needs one.
 */
export const PERSON_KEYS: ReadonlySet<string> = new Set([
  'person',
  'person_id',
  'person_ids',
  'people',
  'persons',
  'owner_person_id',
  'owner',
  'user_id',
  'user_ids',
  'viewer_id',
  'viewer_name',
  'clerk_id',
  'name',
  'display_name',
  'full_name',
  'person_name',
  'email',
  'emails',
  'members',
  'managers',
  'manager',
  'author',
  'closer',
  'seated_person_ids',
]);

/** A deep copy of `value` with every PERSON_KEYS key removed, at every depth. */
export function stripPersonFields<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => stripPersonFields(v)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (PERSON_KEYS.has(k)) continue;
      out[k] = stripPersonFields(v);
    }
    return out as T;
  }
  return value;
}

// ── shapes (what the routes return, after stripping) ─────────────────────────

interface OverviewWeek {
  week_start?: string;
  withheld?: boolean;
  withheld_reason?: string | null;
  /** The deep-work share of the depth mix, 0 to 1 (team_week_facts NUMERIC(6,4), mig 181). */
  depth_share?: number | string | null;
  shipped_tickets?: number;
  shipped_prs?: number;
  scoped?: boolean;
  goal?: Record<string, unknown> | null;
}

interface OverviewTeam {
  team_id?: string;
  team_name?: string;
  week?: OverviewWeek | null;
  trend?: Array<{
    week_start?: string;
    shipped_tickets?: number | null;
    shipped_prs?: number | null;
  }> | null;
}

/** GET /team/scorecard: the overview, or the "you manage no team" answer. */
interface OverviewResponse {
  from?: string;
  min_people?: number;
  teams?: OverviewTeam[];
  message?: string;
}

interface DetailWeek extends OverviewWeek {
  people_with_seat?: number;
  people_active?: number;
  cost_usd_micros?: number | null;
  mapped_share?: number | null;
}

interface GoalView {
  team_id?: string;
  can_edit?: boolean;
  goal?: {
    id?: string;
    version?: number;
    objective?: string;
    unit_of_work?: string;
    kpi_target?: number;
    budget_usd_micros?: number | null;
    created_at?: string;
  } | null;
  targets?: Array<{ kind?: string; ref?: string }>;
}

/** GET /team/scorecard?team_id=: one team's weeks and its goal. */
interface DetailResponse {
  weeks?: {
    team_id?: string;
    team_name?: string;
    from?: string;
    min_people?: number;
    weeks_being_rebuilt?: unknown;
    weeks?: DetailWeek[];
  };
  goal?: GoalView;
}

/** POST /team/goals. */
interface PublishResponse {
  goal_id?: string;
  version?: number;
  superseded?: string | null;
  /** The budget the new version got (kept or given), 197. */
  budget_usd_micros?: number | null;
}

// ── errors ───────────────────────────────────────────────────────────────────

/**
 * A refusal said plainly. The people routes answer `{ error: <code> }` and
 * the client surfaces the code inside its text; the auth middleware answers
 * a sentence. Both are matched here; anything else passes through verbatim.
 */
export function teamErrorText(
  res: { error?: string; status?: number },
  action: 'read' | 'goal'
): string {
  const raw = res.error ?? 'empty response';
  const has = (code: string) => new RegExp(`\\b${code}\\b`).test(raw);
  if (has('api_key_refused')) {
    return 'An API key cannot read or change teams. Sign in through the Metrxbot connector as yourself.';
  }
  if (has('not_enterprise')) return 'This workspace does not have the team workspace turned on.';
  if (has('employee_no_access')) return 'Your account can see your own page only.';
  if (has('readonly_role')) return 'Your account is read-only, so it cannot set a team goal.';
  if (has('not_authorized')) {
    return action === 'goal'
      ? "You may not set this team's goal. An owner, an admin or the team's manager can."
      : 'You do not have access to this team.';
  }
  if (/two-factor|authenticator|mfa_/i.test(raw)) {
    return (
      'Setting a team goal from an MCP client needs a live MCP admin grant ' +
      '(Settings, Security: it lets your MCP client set team goals for 7 days; nothing else) ' +
      'or two-factor sign-in on your account. Nothing was changed.'
    );
  }
  if (has('oauth_route_forbidden')) {
    return 'This connector cannot call that endpoint. Use the dashboard for this.';
  }
  if (has('invalid_team_id')) return 'The team id is not a valid id.';
  if (has('invalid_objective')) {
    return `The objective must be ${GOAL_OBJECTIVE_MIN} to ${GOAL_OBJECTIVE_MAX} characters.`;
  }
  if (has('invalid_unit_of_work')) return 'The unit of work must be ticket or pull_request.';
  if (has('invalid_kpi_target')) {
    return `The KPI target must be a number above 0 and at most ${GOAL_KPI_MAX.toLocaleString('en-US')}.`;
  }
  if (has('invalid_budget_usd_micros')) return 'The budget must be zero or more.';
  if (has('conflict')) return 'The goal changed while you were working. Read it again, then retry.';
  if (res.status === 404 || /not found/i.test(raw)) {
    return (
      'Not found: the team pages are not turned on for this workspace, ' +
      'or this team does not exist or is not one you may see.'
    );
  }
  return raw;
}

const fail = (text: string): ToolText => ({ content: [{ type: 'text', text }], isError: true });

// ── rendering ────────────────────────────────────────────────────────────────

const pct = (v: unknown): string =>
  typeof v === 'number' && Number.isFinite(v) ? `${Math.round(v * 100)}%` : 'not recorded';
const num = (v: unknown): string =>
  typeof v === 'number' && Number.isFinite(v) ? v.toLocaleString('en-US') : 'not recorded';
const txt = (v: unknown): string => (typeof v === 'string' && v.trim() ? v.trim() : 'not recorded');
const usd = (micros: unknown): string =>
  typeof micros === 'number' && Number.isFinite(micros)
    ? `$${microdollarsToDollars(micros).toFixed(2)}`
    : 'not recorded';

function depthLine(share: number | string | null | undefined): string | null {
  // NUMERIC can arrive as a JSON string; anything outside 0..1 is not a share.
  const deep = typeof share === 'string' ? Number(share) : share;
  if (typeof deep !== 'number' || !Number.isFinite(deep) || deep < 0 || deep > 1) return null;
  return `depth mix ${pct(deep)} deep work, ${pct(1 - deep)} quick questions`;
}

function withheldLine(w: OverviewWeek, minPeople: number | undefined): string {
  return w.withheld_reason === 'fewer_than_min_active'
    ? `withheld: fewer than ${minPeople ?? 5} active people this week`
    : 'withheld';
}

function weekFigures(w: OverviewWeek): string[] {
  const parts = [
    `${num(w.shipped_tickets)} tickets and ${num(w.shipped_prs)} pull requests shipped` +
      (w.scoped ? ' (scoped to the goal)' : ''),
  ];
  const depth = depthLine(w.depth_share);
  if (depth) parts.push(depth);
  return parts;
}

function goalObjective(goal: Record<string, unknown> | null | undefined): string | null {
  if (!goal || typeof goal !== 'object') return null;
  return typeof goal.objective === 'string' && goal.objective.trim() ? goal.objective.trim() : null;
}

export function renderOverview(o: OverviewResponse): string {
  const teams = o.teams ?? [];
  const lines = ['## Teams', ''];
  if (teams.length === 0) {
    lines.push(o.message ? o.message : 'There are no teams you may see.');
    return lines.join('\n');
  }
  lines.push(
    `${teams.length} team${teams.length === 1 ? '' : 's'}. Team figures only: no people and no cost. ` +
      `A team under ${o.min_people ?? 5} active people in a week is withheld.`
  );
  for (const t of teams) {
    lines.push('', `### ${txt(t.team_name)}`, `- Team id: ${txt(t.team_id)}`);
    const w = t.week;
    if (!w) {
      lines.push('- Latest week: no weeks recorded yet.');
    } else if (w.withheld) {
      lines.push(`- Week of ${txt(w.week_start)}: ${withheldLine(w, o.min_people)}`);
    } else {
      lines.push(`- Week of ${txt(w.week_start)}: ${weekFigures(w).join('; ')}`);
      const objective = goalObjective(w.goal);
      if (objective) lines.push(`- Goal: ${objective}`);
    }
    const trend = (t.trend ?? []).filter((p) => p && p.week_start);
    if (trend.length > 0) {
      lines.push(
        `- Shipped, by week (tickets/pull requests): ` +
          trend
            .map(
              (p) =>
                `${p.week_start} ${p.shipped_tickets ?? 'withheld'}/${p.shipped_prs ?? 'withheld'}`
            )
            .join(', ')
      );
    }
  }
  return lines.join('\n');
}

export function renderDetail(d: DetailResponse): string {
  const w = d.weeks ?? {};
  const weeks = w.weeks ?? [];
  const lines = [`## ${txt(w.team_name)}`, ''];
  const g = d.goal?.goal;
  if (g) {
    lines.push(
      `Goal (version ${num(g.version)}): ${txt(g.objective)}. Target ${num(g.kpi_target)} ` +
        `${g.unit_of_work === 'pull_request' ? 'pull requests' : 'tickets'}` +
        (typeof g.budget_usd_micros === 'number' ? `, budget ${usd(g.budget_usd_micros)}` : '') +
        '.'
    );
    const targets = d.goal?.targets ?? [];
    if (targets.length > 0) lines.push(`Mapped to ${targets.length} target(s).`);
  } else {
    lines.push('No goal is set for this team.');
  }
  if (d.goal && typeof d.goal.can_edit === 'boolean') {
    lines.push(d.goal.can_edit ? 'You may change this goal.' : 'You may not change this goal.');
  }
  lines.push('', `### Weeks (${weeks.length})`);
  if (weeks.length === 0) {
    lines.push('No weeks recorded yet.');
  }
  for (const wk of weeks) {
    if (wk.withheld) {
      lines.push(`- ${txt(wk.week_start)}: ${withheldLine(wk, w.min_people)}`);
      continue;
    }
    const parts = [
      `${num(wk.people_active)} active of ${num(wk.people_with_seat)} with a seat`,
      ...weekFigures(wk),
    ];
    if (wk.cost_usd_micros !== undefined) parts.push(`measured cost ${usd(wk.cost_usd_micros)}`);
    if (typeof wk.mapped_share === 'number')
      parts.push(`mapped to the goal ${pct(wk.mapped_share)}`);
    lines.push(`- ${txt(wk.week_start)}: ${parts.join('; ')}`);
  }
  lines.push('', 'Team figures only. No tool opens a person.');
  return lines.join('\n');
}

// ── registration ─────────────────────────────────────────────────────────────

export function registerTeamTools(server: TeamToolRegistrar, client: TeamApiClient): void {
  server.registerTool(
    'get_team_scorecard',
    {
      title: 'Get Team Scorecard',
      description:
        "Show your teams' AI-use figures: with no team_id, every team you may see (its latest week's " +
        'depth mix, shipped tickets and pull requests, goal, and a 13-week shipped trend); with a ' +
        "team_id, that team's 13 weekly figures and its goal. Team figures only: never a person, and " +
        'a team under 5 active people in a week is withheld. An owner, admin, member or read-only ' +
        'user sees every team; an employee sees the teams they manage, and one who manages none gets ' +
        'an empty list. Available only when you are signed in through ' +
        'the connector (not with an API key). ' +
        'Do NOT use for agent costs; use metrx_get_cost_summary. For your own week use metrx_get_my_ai_work.',
      inputSchema: {
        team_id: z
          .string()
          .uuid()
          .optional()
          .describe("A team's id (from the overview) for its weekly detail; omit for the overview"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ team_id }: { team_id?: string }) => {
      if (team_id) {
        const res = await client.get<DetailResponse>(SCORECARD_PATH, {
          team_id: team_id.toLowerCase(),
        });
        if (res.error || !res.data) return fail(teamErrorText(res, 'read'));
        return { content: [{ type: 'text', text: renderDetail(stripPersonFields(res.data)) }] };
      }
      const res = await client.get<OverviewResponse>(SCORECARD_PATH);
      if (res.error || !res.data) return fail(teamErrorText(res, 'read'));
      return { content: [{ type: 'text', text: renderOverview(stripPersonFields(res.data)) }] };
    }
  );

  server.registerTool(
    'set_team_goal',
    {
      title: 'Set Team Goal',
      description:
        "Publish a new version of a team's goal: the objective, the unit of work (ticket or " +
        'pull_request) and the weekly KPI target, with an optional budget in US dollars. The previous ' +
        'version is kept as history. The goal owner set in the dashboard is carried forward unchanged, ' +
        'and so is the budget when you omit it (pass null to clear it). An owner, an admin or the ' +
        "team's manager may set it; an owner or admin needs a live MCP admin grant (Settings, " +
        'Security, 7 days) or two-factor sign-in. Available only when you are signed in through the ' +
        'connector. Archiving a goal is done in the dashboard.',
      inputSchema: {
        team_id: z.string().uuid().describe("The team's id (from metrx_get_team_scorecard)"),
        objective: z
          .string()
          .trim()
          .min(GOAL_OBJECTIVE_MIN)
          .max(GOAL_OBJECTIVE_MAX)
          .describe(
            `What the team is using AI for (${GOAL_OBJECTIVE_MIN}-${GOAL_OBJECTIVE_MAX} chars)`
          ),
        unit_of_work: z
          .enum(['ticket', 'pull_request'])
          .describe('What the team ships: ticket or pull_request'),
        kpi_target: z
          .number()
          .finite()
          .positive()
          .max(GOAL_KPI_MAX)
          .describe('Units of work shipped per week the team aims for'),
        budget_usd: z
          .number()
          .finite()
          .min(0)
          .nullable()
          .optional()
          .describe(
            "The team's AI budget in US dollars; omit to keep the current one, null to clear it"
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args: {
      team_id: string;
      objective: string;
      unit_of_work: 'ticket' | 'pull_request';
      kpi_target: number;
      budget_usd?: number | null;
    }) => {
      const team = args.team_id.toLowerCase();
      // An omitted budget keeps the current one, so a goal set from chat does
      // not erase what the dashboard set. SQL reads it under the publish lock
      // (keep_budget, 197); the owner is never sent and the route keeps it.
      const res = await client.post<PublishResponse>(GOALS_PATH, {
        team_id: team,
        objective: args.objective.trim(),
        unit_of_work: args.unit_of_work,
        kpi_target: args.kpi_target,
        ...(args.budget_usd === undefined
          ? { keep_budget: true }
          : {
              budget_usd_micros:
                args.budget_usd === null ? null : dollarsToMicrodollars(args.budget_usd),
            }),
      });
      if (res.error || !res.data) return fail(teamErrorText(res, 'goal'));
      const out = stripPersonFields(res.data);
      const lines = [
        `Published goal version ${num(out.version)} for the team.`,
        `- Objective: ${args.objective.trim()}`,
        `- Target: ${num(args.kpi_target)} ${args.unit_of_work === 'pull_request' ? 'pull requests' : 'tickets'} a week`,
        `- Budget: ${typeof out.budget_usd_micros === 'number' ? usd(out.budget_usd_micros) : 'none'}`,
        out.superseded
          ? '- The previous version is kept as history.'
          : '- This is the first goal for the team.',
      ];
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }
  );
}
