/**
 * Team AI-use 4b-2 MCP tools (plan §5, §14.6, §14.7):
 *   metrx_get_team_scorecard, metrx_set_team_goal (tools/team.ts) and
 *   metrx_get_my_ai_work (tools/self.ts).
 *
 * Unit: request shape, error mapping, and no person field in any output.
 * Acceptance (§14.6 c): every new tool, called through the real server in
 * oauth mode as every role, with the API answering as the routes answer that
 * role. Each fake answer also plants another person's id, name and email
 * (the goal's owner, and fields a route might grow later); no tool result may
 * carry any of them.
 */

import { describe, it, expect, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  registerTeamTools,
  stripPersonFields,
  teamErrorText,
  PERSON_KEYS,
} from '../../dist/tools/team';
import { registerSelfTools, renderMyAiWork } from '../../dist/tools/self';
import { createMcpServer } from '../../dist/server-factory';
import {
  MCP_OAUTH_ONLY_TOOLS,
  MCP_TOOLS_BY_DOMAIN,
  MCP_TOOL_AUTH,
  MCP_TOOL_SCOPES,
  SELF_TOOL_SET,
} from '../../dist/tool-registry-facts';

// ── fixtures ─────────────────────────────────────────────────────────────────

const TEAM = '6a1f0c3e-1111-4111-8111-111111111111';
const TEAM2 = '6a1f0c3e-2222-4222-8222-222222222222';
const SELF_PERSON = '0e0e0e0e-5555-4555-8555-555555555555';
/** Someone else: must never reach the chat. */
const OTHER_ID = '9d9d9d9d-7777-4777-8777-777777777777';
const OTHER_NAME = 'Dana Lee';
const OTHER_EMAIL = 'dana.lee@northwind.example';
const OTHER = [OTHER_ID, OTHER_NAME, OTHER_EMAIL];

/** Fields a route does not send today; planted to prove the strip, not trusted. */
const ROGUE = {
  person_id: OTHER_ID,
  display_name: OTHER_NAME,
  email: OTHER_EMAIL,
  people: [{ id: OTHER_ID, name: OTHER_NAME }],
  managers: [{ person_id: OTHER_ID, name: OTHER_NAME }],
};

const overview = (teams: unknown[]) => ({
  data: {
    from: '2026-08-24',
    min_people: 5,
    teams,
    ...ROGUE,
  },
});

const SUPPORT = {
  team_id: TEAM,
  team_name: 'Support',
  week: {
    week_start: '2026-11-16',
    withheld: false,
    withheld_reason: null,
    depth_share: 0.4,
    shipped_tickets: 41,
    shipped_prs: 0,
    scoped: true,
    goal: { objective: 'Close tier-1 tickets faster', owner_person_id: OTHER_ID },
    ...ROGUE,
  },
  trend: [
    { week_start: '2026-11-09', shipped_tickets: 38, shipped_prs: 0 },
    { week_start: '2026-11-16', shipped_tickets: 41, shipped_prs: 0 },
  ],
};
const BILLING_WITHHELD = {
  team_id: TEAM2,
  team_name: 'Billing',
  week: { week_start: '2026-11-16', withheld: true, withheld_reason: 'fewer_than_min_active' },
  trend: [{ week_start: '2026-11-16', shipped_tickets: null, shipped_prs: null }],
};

const DETAIL = {
  data: {
    weeks: {
      team_id: TEAM,
      team_name: 'Support',
      from: '2026-08-24',
      min_people: 5,
      weeks: [
        {
          week_start: '2026-11-16',
          people_with_seat: 9,
          people_active: 7,
          withheld: false,
          shipped_tickets: 41,
          shipped_prs: 0,
          cost_usd_micros: 312_500_000,
          depth_share: 0.4,
          mapped_share: 0.25,
          goal: { objective: 'Close tier-1 tickets faster', owner_person_id: OTHER_ID },
          ...ROGUE,
        },
        { week_start: '2026-11-09', withheld: true, withheld_reason: 'fewer_than_min_active' },
      ],
    },
    goal: {
      team_id: TEAM,
      can_edit: true,
      goal: {
        id: 'g1',
        version: 3,
        objective: 'Close tier-1 tickets faster',
        unit_of_work: 'ticket',
        kpi_target: 50,
        budget_usd_micros: 200_000_000,
        owner_person_id: OTHER_ID,
        created_at: '2026-11-01T00:00:00Z',
      },
      targets: [{ id: 't1', kind: 'jira_project', ref: 'SUP', added_at: '2026-11-01' }],
    },
  },
};

const AI_WORK = {
  data: {
    weeks: {
      person: { id: SELF_PERSON, processing_state: 'active', status: 'active' },
      from: '2026-08-31',
      weeks: [
        {
          week_start: '2026-11-16',
          team_ids: [TEAM],
          active_days: 4,
          shipped_tickets: 6,
          shipped_prs: 1,
          cost_usd_micros: 12_340_000,
          allocation: { goal_pct: 70, other_pct: 30 },
          named: {
            items: [
              { kind: 'project', ref: 'proj_abc', messages: 12, invocations: 0, mapped: true },
              { kind: 'skill', ref: 'skill_xyz', messages: 0, invocations: 3, mapped: false },
            ],
          },
          ...ROGUE,
        },
      ],
    },
    rights: {
      processing_state: 'active',
      objected: false,
      effective_state: 'active',
      notice_mode: 'acknowledged',
      notice_version: 2,
      notice_text: 'Your employer records AI use by team.',
      acknowledged_at: null,
      acknowledged_notice_version: null,
      needs_acknowledgement: true,
      nominations: [{ id: 'n1', kind: 'claude_project', ref: 'proj_abc', decision: null }],
      events: [{ kind: 'export', at: '2026-11-20', detail: { channel: 'self', ...ROGUE } }],
    },
  },
};

const PUBLISHED = {
  data: { goal_id: 'g2', version: 4, superseded: 'g1', budget_usd_micros: 200_000_000, ...ROGUE },
};

/** The route bodies as the client surfaces them (parseApiError keeps `error`). */
const refused = (status: number, code: string) => ({
  error:
    status === 404 ? `Resource not found (404): ${code}` : `Access forbidden (${status}): ${code}`,
  status,
});

// ── unit: direct registration ────────────────────────────────────────────────

type Handler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}>;

function setupTeam(
  get: (path: string, params?: any) => Promise<any>,
  post: (path: string, body?: any) => Promise<any> = async () => PUBLISHED
) {
  const server = { registerTool: vi.fn() };
  const client = { get: vi.fn(get), post: vi.fn(post) };
  registerTeamTools(server as any, client as any);
  const tool = (name: string) => {
    const call = server.registerTool.mock.calls.find(([n]: [string]) => n === name);
    return { config: call![1] as any, handler: call![2] as Handler };
  };
  return { server, client, tool };
}

function setupSelf(get: (path: string, params?: any) => Promise<any>) {
  const server = { registerTool: vi.fn() };
  const client = { get: vi.fn(get) };
  registerSelfTools(server as any, client as any);
  const call = server.registerTool.mock.calls.find(([n]: [string]) => n === 'get_my_ai_work');
  return { client, config: call![1] as any, handler: call![2] as Handler };
}

const expectNoOther = (text: string) => {
  for (const v of OTHER) expect(text, `leaked ${v}`).not.toContain(v);
};

describe('registry facts for the 4b-2 tools', () => {
  it('declares the team domain, scopes, auth and OAuth-only', () => {
    expect(MCP_TOOLS_BY_DOMAIN.team).toEqual(['get_team_scorecard', 'set_team_goal']);
    expect(MCP_TOOLS_BY_DOMAIN.self).toContain('get_my_ai_work');
    expect(MCP_TOOL_SCOPES.get_team_scorecard).toBe('read');
    expect(MCP_TOOL_SCOPES.get_my_ai_work).toBe('read');
    expect(MCP_TOOL_SCOPES.set_team_goal).toBe('write');
    for (const t of ['get_team_scorecard', 'set_team_goal', 'get_my_ai_work'] as const) {
      expect(MCP_TOOL_AUTH[t]).toBe('key');
      expect(MCP_OAUTH_ONLY_TOOLS).toContain(t);
    }
    // §14.6: the scorecard is in the employee set; the goal writer is not (§14.7).
    expect(SELF_TOOL_SET.has('get_team_scorecard')).toBe(true);
    expect(SELF_TOOL_SET.has('get_my_ai_work')).toBe(true);
    expect(SELF_TOOL_SET.has('set_team_goal')).toBe(false);
  });
});

describe('stripPersonFields', () => {
  it('removes every person key at every depth and keeps team fields', () => {
    const out = stripPersonFields({
      team_id: TEAM,
      team_name: 'Support',
      goal: { objective: 'x', owner_person_id: OTHER_ID },
      list: [{ person_id: OTHER_ID, shipped: 3, nested: { email: OTHER_EMAIL } }],
      ...ROGUE,
    });
    expectNoOther(JSON.stringify(out));
    expect(out).toMatchObject({
      team_id: TEAM,
      team_name: 'Support',
      goal: { objective: 'x' },
      list: [{ shipped: 3, nested: {} }],
    });
    expect(PERSON_KEYS.has('team_name')).toBe(false);
  });

  it('does not mutate its input', () => {
    const input = { goal: { owner_person_id: OTHER_ID } };
    stripPersonFields(input);
    expect(input.goal.owner_person_id).toBe(OTHER_ID);
  });
});

describe('get_team_scorecard', () => {
  it('is read-only with an optional uuid team_id', () => {
    const { tool } = setupTeam(async () => ({ data: {} }));
    const { config } = tool('get_team_scorecard');
    expect(config.annotations.readOnlyHint).toBe(true);
    expect(config.inputSchema.team_id.parse(undefined)).toBeUndefined();
    expect(config.inputSchema.team_id.parse(TEAM)).toBe(TEAM);
    expect(() => config.inputSchema.team_id.parse('not-a-uuid')).toThrow();
  });

  it('overview: GET /team/scorecard with no params; team figures, withheld weeks said so', async () => {
    const { client, tool } = setupTeam(async () => overview([SUPPORT, BILLING_WITHHELD]));
    const res = await tool('get_team_scorecard').handler({});
    expect(client.get).toHaveBeenCalledWith('/team/scorecard');
    expect(res.isError).toBeUndefined();
    const text = res.content[0]!.text;
    expect(text).toContain('2 teams');
    expect(text).toContain('### Support');
    expect(text).toContain(`Team id: ${TEAM}`);
    expect(text).toContain('41 tickets and 0 pull requests shipped (scoped to the goal)');
    expect(text).toContain('depth mix 40% deep work, 60% quick questions');
    expect(text).toContain('Goal: Close tier-1 tickets faster');
    expect(text).toContain('2026-11-09 38/0');
    expect(text).toContain('withheld: fewer than 5 active people this week');
    expect(text).not.toMatch(/\$/); // the overview carries no cost
    expectNoOther(text);
  });

  it('depth_share is a 0..1 number (NUMERIC may arrive as a string); anything else is left out', async () => {
    for (const [share, want] of [
      ['0.25', 'depth mix 25% deep work, 75% quick questions'],
      [1.4, null],
      [{ deep: 0.4 }, null],
      [null, null],
    ] as const) {
      const team = { ...SUPPORT, week: { ...SUPPORT.week, depth_share: share } };
      const { tool } = setupTeam(async () => overview([team]));
      const text = (await tool('get_team_scorecard').handler({})).content[0]!.text;
      if (want) expect(text).toContain(want);
      else expect(text).not.toContain('depth mix');
    }
  });

  it('a caller who manages no team gets the route’s sentence, not an error', async () => {
    const msg = 'You do not manage a team. Your own page is at /me.';
    const { tool } = setupTeam(async () => ({ data: { teams: [], message: msg } }));
    const res = await tool('get_team_scorecard').handler({});
    expect(res.isError).toBeUndefined();
    expect(res.content[0]!.text).toContain(msg);
  });

  it('detail: GET /team/scorecard?team_id= (lowercased); weeks, cost and goal, no owner', async () => {
    const { client, tool } = setupTeam(async () => DETAIL);
    const res = await tool('get_team_scorecard').handler({ team_id: TEAM.toUpperCase() });
    expect(client.get).toHaveBeenCalledWith('/team/scorecard', { team_id: TEAM });
    const text = res.content[0]!.text;
    expect(text).toContain('## Support');
    expect(text).toContain('Goal (version 3): Close tier-1 tickets faster. Target 50 tickets');
    expect(text).toContain('budget $200.00');
    expect(text).toContain('You may change this goal.');
    expect(text).toContain('7 active of 9 with a seat');
    expect(text).toContain('measured cost $312.50');
    expect(text).toContain('mapped to the goal 25%');
    expect(text).toContain('2026-11-09: withheld');
    expectNoOther(text);
  });

  it.each([
    [refused(403, 'not_authorized'), 'You do not have access to this team.'],
    [refused(403, 'api_key_refused'), 'An API key cannot read or change teams'],
    [refused(403, 'not_enterprise'), 'does not have the team workspace turned on'],
    [{ error: 'Resource not found. Check your request URL.', status: 404 }, 'Not found'],
    [{ error: 'API request failed (400): invalid_team_id', status: 400 }, 'not a valid id'],
  ])('maps a refusal to plain words (%o)', async (answer, words) => {
    const { tool } = setupTeam(async () => answer);
    const res = await tool('get_team_scorecard').handler({});
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain(words);
  });
});

describe('set_team_goal', () => {
  const ARGS = {
    team_id: TEAM,
    objective: '  Ship more tier-1 fixes  ',
    unit_of_work: 'ticket',
    kpi_target: 60,
  };

  it('is a non-read-only write with the route’s bounds', () => {
    const { tool } = setupTeam(async () => ({ data: {} }));
    const { config } = tool('set_team_goal');
    expect(config.annotations.readOnlyHint).toBe(false);
    expect(config.annotations.destructiveHint).toBe(false);
    const s = config.inputSchema;
    expect(() => s.objective.parse('ab')).toThrow();
    expect(() => s.objective.parse('x'.repeat(281))).toThrow();
    expect(() => s.unit_of_work.parse('story')).toThrow();
    expect(() => s.kpi_target.parse(0)).toThrow();
    expect(() => s.kpi_target.parse(1_000_001)).toThrow();
    expect(() => s.budget_usd.parse(-1)).toThrow();
    expect(s.budget_usd.parse(null)).toBeNull();
    // No person id goes in: the tool never takes one.
    expect(Object.keys(s)).not.toContain('owner_person_id');
  });

  it('POSTs the route’s body with no read first; an omitted budget is kept by SQL (keep_budget)', async () => {
    const { client, tool } = setupTeam(async () => refused(403, 'notice_required'));
    const res = await tool('set_team_goal').handler(ARGS);
    // No pre-read: the scorecard detail is not needed (and may refuse, NOTICE_REQUIRED).
    expect(client.get).not.toHaveBeenCalled();
    expect(client.post).toHaveBeenCalledWith('/team/goals', {
      team_id: TEAM,
      objective: 'Ship more tier-1 fixes',
      unit_of_work: 'ticket',
      kpi_target: 60,
      keep_budget: true,
    });
    // The owner is never sent: the route keeps the current one.
    expect(Object.keys(client.post.mock.calls[0]![1] as object)).not.toContain('owner_person_id');
    const text = res.content[0]!.text;
    expect(res.isError).toBeUndefined();
    expect(text).toContain('Published goal version 4');
    // The budget said is the one SQL gave the new version.
    expect(text).toContain('Budget: $200.00');
    expect(text).toContain('previous version is kept');
    expectNoOther(text);
  });

  it('budget_usd sets (dollars → micro-dollars) or clears, and never with keep_budget', async () => {
    const { client, tool } = setupTeam(
      async () => ({ data: {} }),
      async () => ({
        data: { goal_id: 'g', version: 1, superseded: null, budget_usd_micros: null },
      })
    );
    await tool('set_team_goal').handler({ ...ARGS, budget_usd: 12.5 });
    expect(client.post.mock.calls[0]![1]).toMatchObject({ budget_usd_micros: 12_500_000 });
    const cleared = await tool('set_team_goal').handler({ ...ARGS, budget_usd: null });
    expect(client.post.mock.calls[1]![1]).toMatchObject({ budget_usd_micros: null });
    expect(cleared.content[0]!.text).toContain('Budget: none');
    for (const c of client.post.mock.calls.slice(0, 2)) {
      expect(Object.keys(c[1] as object)).not.toContain('keep_budget');
    }
    await tool('set_team_goal').handler(ARGS);
    expect(Object.keys(client.post.mock.calls[2]![1] as object)).not.toContain('budget_usd_micros');
  });

  it.each([
    [refused(403, 'not_authorized'), "You may not set this team's goal"],
    [
      {
        error: 'Access forbidden (403): Workspace admins must turn on two-factor sign-in.',
        status: 403,
      },
      'live MCP admin grant',
    ],
    [
      {
        error: 'Access forbidden (403): Enter a code from your authenticator app to continue.',
        status: 403,
      },
      'live MCP admin grant',
    ],
    [{ error: 'Access forbidden (403): Your account is read-only.', status: 403 }, 'read-only'],
    [{ error: 'API request failed (400): invalid_objective', status: 400 }, '3 to 280 characters'],
    [
      { error: 'API request failed (409): conflict', status: 409 },
      'changed while you were working',
    ],
  ])('maps a refused publish to plain words (%o)', async (answer, words) => {
    const { tool } = setupTeam(
      async () => DETAIL,
      async () => answer
    );
    const res = await tool('set_team_goal').handler(ARGS);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain(words);
  });

  it('teamErrorText passes an unknown error through verbatim', () => {
    expect(teamErrorText({ error: 'Server error (500).', status: 500 }, 'goal')).toBe(
      'Server error (500).'
    );
  });
});

describe('get_my_ai_work', () => {
  it('is read-only with no input, and GETs /me/ai-work', async () => {
    const { client, config, handler } = setupSelf(async () => AI_WORK);
    expect(config.annotations.readOnlyHint).toBe(true);
    expect(config.inputSchema).toEqual({});
    await handler({});
    expect(client.get).toHaveBeenCalledWith('/me/ai-work');
  });

  it('states my weeks and rights; never my person id or anyone else', async () => {
    const { handler } = setupSelf(async () => AI_WORK);
    const res = await handler({});
    const text = res.content[0]!.text;
    expect(res.isError).toBeUndefined();
    expect(text).toContain('Your data: active');
    expect(text).toContain('acknowledge its notice (version 2)');
    expect(text).toContain('Your suggestions: 1 (1 waiting for a decision)');
    expect(text).toContain(
      '2026-11-16: 4 active days; 6 tickets and 1 pull requests shipped; measured cost $12.34; ' +
        '2 named items (1 mapped to a goal); your split: 70% on the goal'
    );
    expect(text).not.toContain(SELF_PERSON);
    expectNoOther(text);
    expect(text).toContain('Descriptive: no score, no flag, no recommendation.');
  });

  it('an objector has no weeks and is told why', () => {
    const text = renderMyAiWork({
      weeks: { weeks: [] },
      rights: { processing_state: 'objected', effective_state: 'objected', objected: true },
    });
    expect(text).toContain('You have objected to processing.');
    expect(text).toContain('Metrxbot keeps no weekly figures about you');
  });

  it.each([
    [refused(403, 'api_key_refused'), 'An API key cannot read a person'],
    [refused(403, 'not_enterprise'), 'does not have the team workspace turned on'],
    [refused(404, 'no_person_page'), 'There is no page to show here.'],
    [{ error: 'Resource not found. Check your request URL.', status: 404 }, 'Not found'],
  ])('maps a refusal to plain words (%o)', async (answer, words) => {
    const { handler } = setupSelf(async () => answer);
    const res = await handler({});
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain(words);
  });
});

// ── acceptance (§14.6 c): every new tool × every role, through the server ────

type Role = 'owner' | 'admin' | 'manager' | 'member' | 'readonly' | 'employee' | 'employee_manager';

/** What the routes answer each role (14.7): SQL decides who sees which team. */
function routesFor(role: Role) {
  const seesAll = role === 'owner' || role === 'admin' || role === 'member' || role === 'readonly';
  const managesSupport = role === 'manager' || role === 'employee_manager';
  return {
    get: vi.fn(async (path: string, params?: Record<string, string>) => {
      if (path === '/me/ai-work') return AI_WORK;
      if (path === '/team/scorecard') {
        if (params?.team_id) {
          return seesAll || (managesSupport && params.team_id === TEAM)
            ? DETAIL
            : refused(403, 'not_authorized');
        }
        if (seesAll) return overview([SUPPORT, BILLING_WITHHELD]);
        if (managesSupport) return overview([SUPPORT]);
        return {
          data: { teams: [], message: 'You do not manage a team. Your own page is at /me.' },
        };
      }
      return { error: `unexpected GET ${path}`, status: 500 };
    }),
    post: vi.fn(async (path: string) => {
      if (path !== '/team/goals') return { error: `unexpected POST ${path}`, status: 500 };
      if (role === 'readonly') {
        return { error: 'Access forbidden (403): Your account is read-only.', status: 403 };
      }
      if (role === 'employee' || role === 'employee_manager') {
        return {
          error: 'Access forbidden (403): Your account can see your own page only.',
          status: 403,
        };
      }
      if (role === 'member') return refused(403, 'not_authorized');
      return PUBLISHED; // owner/admin under a live grant; a team's manager
    }),
    patch: vi.fn(async () => ({ error: 'unexpected PATCH', status: 500 })),
  };
}

async function connect(role: Role) {
  const api = routesFor(role);
  const employee = role === 'employee' || role === 'employee_manager';
  // The hosted connect route forces the self set for the employee role.
  const server = createMcpServer(api as never, {
    authMode: 'oauth',
    ...(employee ? { toolSet: 'self' as const } : {}),
  });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'team-acceptance', version: '0' });
  await client.connect(clientSide);
  return { api, client, server };
}

const NEW_TOOL_CALLS: Array<[string, Record<string, unknown>]> = [
  ['metrx_get_team_scorecard', {}],
  ['metrx_get_team_scorecard', { team_id: TEAM }],
  ['metrx_get_team_scorecard', { team_id: TEAM2 }],
  [
    'metrx_set_team_goal',
    { team_id: TEAM, objective: 'Ship more fixes', unit_of_work: 'ticket', kpi_target: 10 },
  ],
  ['metrx_get_my_ai_work', {}],
];

const ROLES: Role[] = [
  'owner',
  'admin',
  'manager',
  'member',
  'readonly',
  'employee',
  'employee_manager',
];

describe('acceptance: no new tool opens a person, for any role (§14.6 c)', () => {
  it.each(ROLES)('%s: every answer carries no other person’s id, name or email', async (role) => {
    const { client, server } = await connect(role);
    const listed = (await client.listTools()).tools.map((t) => t.name);
    const walk: Record<string, string> = {};
    for (const [name, args] of NEW_TOOL_CALLS) {
      let text: string;
      if (!listed.includes(name)) {
        // Not listed for this role (an employee has no goal writer): the call
        // is refused by the server as an unknown tool, with no route reached.
        const res = (await client.callTool({ name, arguments: args }).catch((e: Error) => ({
          isError: true,
          content: [{ type: 'text', text: e.message }],
        }))) as { isError?: boolean; content: Array<{ text?: string }> };
        text = res.content.map((c) => c.text ?? '').join(' ');
        expect(res.isError, `${role} ${name}`).toBe(true);
      } else {
        const res = (await client.callTool({ name, arguments: args })) as {
          content: Array<{ text?: string }>;
        };
        text = res.content.map((c) => c.text ?? '').join(' ');
      }
      walk[`${name} ${JSON.stringify(args)}`] = text;
      expectNoOther(text);
      expect(text, `${role} ${name} carries the caller's own person id`).not.toContain(SELF_PERSON);
    }
    await client.close();
    await server.close();

    // The per-role answers the walk records (§14.6): what each role is told.
    const overviewText = walk['metrx_get_team_scorecard {}']!;
    const goalText = walk[`metrx_set_team_goal ${JSON.stringify(NEW_TOOL_CALLS[3]![1])}`]!;
    switch (role) {
      case 'owner':
      case 'admin':
        expect(overviewText).toContain('2 teams');
        expect(goalText).toContain('Published goal version 4');
        break;
      case 'manager':
        expect(overviewText).toContain('1 team.');
        expect(goalText).toContain('Published goal version 4');
        expect(walk[`metrx_get_team_scorecard {"team_id":"${TEAM2}"}`]).toContain(
          'You do not have access to this team.'
        );
        break;
      case 'member':
        expect(overviewText).toContain('2 teams');
        expect(goalText).toContain("You may not set this team's goal");
        break;
      case 'readonly':
        expect(goalText).toContain('read-only');
        break;
      case 'employee':
        expect(overviewText).toContain('You do not manage a team');
        expect(goalText).not.toContain('Published');
        break;
      case 'employee_manager':
        expect(overviewText).toContain('### Support');
        expect(goalText).not.toContain('Published');
        break;
    }
    expect(walk['metrx_get_my_ai_work {}']).toContain('## Your AI work in Metrx');
  });

  it('an employee lists exactly the self set, never the goal writer', async () => {
    const { client, server } = await connect('employee');
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'metrx_get_my_access',
      'metrx_get_my_ai_work',
      'metrx_get_team_scorecard',
    ]);
    await client.close();
    await server.close();
  });

  it('a key session never lists the new tools (their routes refuse API keys)', async () => {
    const server = createMcpServer(routesFor('owner') as never, { authMode: 'key' });
    const names = Object.keys((server as any)._registeredTools);
    for (const t of ['metrx_get_team_scorecard', 'metrx_set_team_goal', 'metrx_get_my_ai_work']) {
      expect(names).not.toContain(t);
    }
  });
});
