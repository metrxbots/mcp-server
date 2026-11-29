/**
 * Self Tools: what Metrx holds about the person asking, who opened their page,
 * and their own AI work.
 *
 * Two tools over person-only routes:
 *   - get_my_access  → GET /me                (who you are: role, workspace kind, teams)
 *                    + GET /me/notices?limit  (who opened your page, when, from where, why)
 *   - get_my_ai_work → GET /me/ai-work        (team AI-use 4b-2 §5: your own 12 weeks and
 *                                              your rights state: objection, notice,
 *                                              acknowledgement, suggestions)
 *
 * OAUTH-ONLY. Every route refuses API keys (403 api_key_refused): the answer is
 * about a person, and a key is not one. The registry declares this in
 * MCP_OAUTH_ONLY_TOOLS (tool-registry-facts.ts) and the server factory lists
 * the tools only when authMode is 'oauth'; the keyless and key transports never
 * see them. Every route admits the `employee` role, which is the point: an
 * employee can ask what Metrx holds about them.
 *
 * Descriptive only. The text states who you are, your teams, and the notices
 * exactly as the route returned them. No score, no flag, no recommendation
 * about the person, and no number that did not come from a route.
 *
 * NOTE: no value-imports from @modelcontextprotocol/sdk here (same rule as
 * workforce.ts and loop-metrics.ts): apps/web's tests import this module
 * directly, so it must load outside this package's build.
 */

import { z } from 'zod';
import { stripPersonFields } from './team.js';
import { microdollarsToDollars } from '../services/units.js';

/** Structural server type (registration surface only; the SDK stays type-free here). */
export interface SelfToolRegistrar {
  registerTool(
    name: string,
    config: {
      title: string;
      description: string;
      inputSchema?: Record<string, unknown>;
      annotations?: Record<string, unknown>;
    },
    handler: (args: any) => Promise<{
      content: Array<{ type: 'text'; text: string }>;
      isError?: boolean;
    }>
  ): unknown;
}

/** Structural client type: matches MetrxApiClient and the keyless clients. */
export interface SelfApiClient {
  get<T>(
    path: string,
    params?: Record<string, string | number | boolean>
  ): Promise<{ data?: T; error?: string }>;
}

/** GET /api/me. In a solo workspace: enterprise false, person_id null, teams []. */
interface MeResponse {
  user_id?: string;
  org_id?: string;
  role?: string;
  tier?: string;
  credential?: string;
  enterprise?: boolean;
  person_id?: string | null;
  is_admin?: boolean;
  is_manager?: boolean;
  view_mode?: string;
  teams?: Array<{
    id: string;
    name: string;
    member_count?: number;
    managers?: unknown;
    i_manage?: boolean;
    /** On the team. An admin's /me lists every team; only these are "yours". */
    i_member?: boolean;
  }>;
}

/** GET /api/me/notices. */
interface NoticesResponse {
  data?: Array<{
    id: string;
    kind?: string;
    created_at?: string;
    viewer_name?: string | null;
    viewer_role?: string | null;
    surface?: string | null;
    reason?: string | null;
  }>;
}

export const NOTICES_LIMIT_DEFAULT = 20;
export const NOTICES_LIMIT_MAX = 200;

const clean = (v: unknown): string =>
  typeof v === 'string' && v.trim() ? v.trim() : 'not recorded';

/** GET /api/me/ai-work: my weeks (people_access_my_weeks) and my rights (people_access_my_rights). */
interface MyWeek {
  week_start?: string;
  active_days?: number;
  shipped_tickets?: number;
  shipped_prs?: number;
  cost_usd_micros?: number | null;
  allocation?: { goal_pct?: number; other_pct?: number } | null;
  named?: { items?: Array<{ kind?: string; ref?: string; mapped?: boolean }> } | null;
}

export interface AiWorkResponse {
  weeks?: { from?: string; weeks?: MyWeek[] };
  rights?: {
    processing_state?: string;
    objected?: boolean;
    effective_state?: string;
    notice_mode?: string;
    notice_version?: number;
    acknowledged_at?: string | null;
    needs_acknowledgement?: boolean;
    nominations?: Array<{ decision?: string | null }>;
    events?: unknown[];
  };
}

const count = (v: unknown): string =>
  typeof v === 'number' && Number.isFinite(v) ? v.toLocaleString('en-US') : 'not recorded';

/** Why a person has no weeks to show, from their own state. */
function noWeeksReason(state: string | undefined): string {
  switch (state) {
    case 'objected':
      return 'You have objected, so Metrxbot keeps no weekly figures about you.';
    case 'held':
      return 'Your data is held, so Metrxbot keeps no weekly figures about you.';
    case 'unacknowledged':
      return 'Your workspace asks you to acknowledge its notice first; until then no weekly figures about you are kept.';
    default:
      return 'No weeks recorded yet.';
  }
}

/** The text of get_my_ai_work. Only the caller's own data reaches it. */
export function renderMyAiWork(raw: AiWorkResponse): string {
  // Belt and braces: no other person's id or name may appear (plan §14.6),
  // and the caller's own person id is not needed either.
  const d = stripPersonFields(raw);
  const r = d.rights ?? {};
  const weeks = d.weeks?.weeks ?? [];
  const state = r.effective_state ?? r.processing_state;
  const lines: string[] = ['## Your AI work in Metrx', ''];
  lines.push(`- Your data: ${clean(state)}`);
  if (r.objected) lines.push('- You have objected to processing.');
  if (r.notice_mode === 'acknowledged') {
    lines.push(
      r.needs_acknowledgement
        ? `- Notice: your workspace asks you to acknowledge its notice (version ${count(r.notice_version)}). Do that on your own page in Metrxbot.`
        : `- Notice: acknowledged${r.acknowledged_at ? ` on ${r.acknowledged_at}` : ''}.`
    );
  } else if (r.notice_mode === 'attested') {
    lines.push('- Notice: your employer has attested that you were told.');
  }
  const noms = r.nominations ?? [];
  if (noms.length > 0) {
    const waiting = noms.filter((n) => !n.decision).length;
    lines.push(`- Your suggestions: ${noms.length} (${waiting} waiting for a decision)`);
  }

  lines.push('', `### Your weeks (${weeks.length})`);
  if (weeks.length === 0) lines.push(noWeeksReason(state));
  for (const w of weeks) {
    const parts = [
      `${count(w.active_days)} active days`,
      `${count(w.shipped_tickets)} tickets and ${count(w.shipped_prs)} pull requests shipped`,
    ];
    if (typeof w.cost_usd_micros === 'number') {
      parts.push(`measured cost $${microdollarsToDollars(w.cost_usd_micros).toFixed(2)}`);
    }
    const items = w.named?.items ?? [];
    if (items.length > 0) {
      const mapped = items.filter((i) => i.mapped).length;
      parts.push(
        `${items.length} named item${items.length === 1 ? '' : 's'} (${mapped} mapped to a goal)`
      );
    }
    if (w.allocation && typeof w.allocation.goal_pct === 'number') {
      parts.push(`your split: ${w.allocation.goal_pct}% on the goal`);
    }
    lines.push(`- ${clean(w.week_start)}: ${parts.join('; ')}`);
  }
  lines.push('', 'About you only. Descriptive: no score, no flag, no recommendation.');
  return lines.join('\n');
}

/** A refusal of GET /me/ai-work said plainly; anything else passes through. */
export function myAiWorkErrorText(raw: string): string {
  if (/\bapi_key_refused\b/.test(raw)) {
    return 'An API key cannot read a person. Sign in through the Metrxbot connector as yourself.';
  }
  if (/\bnot_enterprise\b/.test(raw)) {
    return 'This workspace does not have the team workspace turned on, so there is no AI work page.';
  }
  if (/\b(no_person|no_person_page)\b/.test(raw)) return 'There is no page to show here.';
  if (/not found/i.test(raw))
    return 'Not found: the team pages are not turned on for this workspace.';
  return raw;
}

export function registerSelfTools(server: SelfToolRegistrar, client: SelfApiClient): void {
  server.registerTool(
    'get_my_access',
    {
      title: 'Get My Access',
      description:
        'Show what Metrx holds about you as a person: your role in this workspace, ' +
        'whether it is a team workspace, the teams you belong to, and the most recent ' +
        'notices of who opened your page, when, from which surface, and the reason they gave. ' +
        'Available only when you are signed in through the connector (not with an API key). ' +
        'Descriptive only: no scores, no flags, no recommendations about you. ' +
        'Do NOT use for company cost or agent data; use metrx_get_cost_summary for that.',
      inputSchema: {
        notices_limit: z
          .number()
          .int()
          .min(1)
          .max(NOTICES_LIMIT_MAX)
          .default(NOTICES_LIMIT_DEFAULT)
          .describe(
            `How many recent notices to show (1-${NOTICES_LIMIT_MAX}, default ${NOTICES_LIMIT_DEFAULT})`
          ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ notices_limit }: { notices_limit?: number }) => {
      const limit = Math.min(
        NOTICES_LIMIT_MAX,
        Math.max(1, Math.trunc(notices_limit ?? NOTICES_LIMIT_DEFAULT))
      );

      const me = await client.get<MeResponse>('/me');
      if (me.error || !me.data) {
        return {
          content: [
            { type: 'text', text: `Error fetching your access: ${me.error ?? 'empty response'}` },
          ],
          isError: true,
        };
      }
      const notices = await client.get<NoticesResponse>('/me/notices', { limit });
      if (notices.error) {
        return {
          content: [{ type: 'text', text: `Error fetching your notices: ${notices.error}` }],
          isError: true,
        };
      }

      const m = me.data;
      const list = notices.data?.data ?? [];
      // /api/me returns every team an admin can see; "your teams" are the ones
      // you are on or manage (the /me page filters the same way).
      const teams = (m.teams ?? []).filter((t) => t.i_member === true || t.i_manage === true);
      const lines: string[] = ['## Your access in Metrx', ''];
      lines.push(`- Role: ${clean(m.role)}`);
      lines.push(
        m.enterprise
          ? '- Workspace: a team workspace (people and teams are set up).'
          : '- Workspace: a solo workspace (no team workspace, so no teams and no page notices apply).'
      );
      if (m.enterprise) {
        const flags = [m.is_admin ? 'admin' : null, m.is_manager ? 'manager' : null].filter(
          Boolean
        );
        if (flags.length > 0) lines.push(`- You are also: ${flags.join(', ')}`);
        lines.push('', `### Your teams (${teams.length})`);
        if (teams.length === 0) {
          lines.push('You are not on any team.');
        } else {
          for (const t of teams) {
            const members = typeof t.member_count === 'number' ? `, ${t.member_count} members` : '';
            lines.push(`- ${t.name}${members}${t.i_manage ? ' (you manage it)' : ''}`);
          }
        }
      }

      lines.push('', `### Who opened your page (up to ${limit} recent notices)`);
      if (list.length === 0) {
        lines.push('No one has opened your page. There are no notices.');
      } else {
        lines.push(
          `${list.length} notice${list.length === 1 ? '' : 's'}, in the order Metrx returned them:`
        );
        for (const n of list) {
          lines.push(
            `- ${clean(n.created_at)}: ${clean(n.viewer_name)} (${clean(n.viewer_role)}) ` +
              `opened ${clean(n.surface)}. Reason given: ${clean(n.reason)}`
          );
        }
        if (list.length >= limit) {
          lines.push(`The limit of ${limit} was reached; more notices may exist.`);
        }
      }

      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }
  );

  server.registerTool(
    'get_my_ai_work',
    {
      title: 'Get My AI Work',
      description:
        'Show your own AI work as Metrx records it: your last 12 weeks (active days, tickets and ' +
        'pull requests shipped, your measured cost, your named items and your own split) and your ' +
        'rights: whether you objected, whether your workspace asks you to acknowledge its notice, ' +
        'and your suggestions. About you only, never another person. ' +
        'Available only when you are signed in through the connector (not with an API key). ' +
        'Descriptive only: no scores, no flags, no recommendations about you. ' +
        "For your team's figures use metrx_get_team_scorecard.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const res = await client.get<AiWorkResponse>('/me/ai-work');
      if (res.error || !res.data) {
        return {
          content: [
            {
              type: 'text',
              text: `Error fetching your AI work: ${myAiWorkErrorText(res.error ?? 'empty response')}`,
            },
          ],
          isError: true,
        };
      }
      return { content: [{ type: 'text', text: renderMyAiWork(res.data) }] };
    }
  );
}
