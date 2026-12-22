import { describe, it, expect, vi, beforeAll } from 'vitest';
import Ajv2020 from 'ajv/dist/2020';
import { createTestDb } from './test/db-helper';

vi.mock('./db/schema', () => ({ getDb: () => { throw new Error('our export reads the handle it is given'); } }));

const { seedDemo, DEMO_PROJECTS, DEMO_MODELS, DEMO_HARNESSES } = await import('./demo-seed');
const { getOrCreateSession, insertMessage } = await import('./db/ingest-rows');
const {
  exportTrainingSet, trainingExportLines, dryRunTrainingExport, emptyTrainingExportStats,
  parseTrainingExportQuery, resolveProjectId, trainingExportFacets, SFT_EXAMPLE_JSON_SCHEMA,
  buildTraceIndexEntry, buildCc0DatasetCard, rankExportCandidates,
} = await import('./training-export');
type Filters = import('./training-export').TrainingExportFilters;

const NOW = Date.parse('2026-10-23T12:00:00.000Z');
const ajv = new Ajv2020({ allErrors: true, strict: true });
const validate = ajv.compile(SFT_EXAMPLE_JSON_SCHEMA);

function all(db: ReturnType<typeof createTestDb>, filters: Filters = {}) {
  const stats = emptyTrainingExportStats();
  const examples = [...exportTrainingSet(db, filters, stats)];
  return { examples, stats };
}

/** One session written row by row, blocks as raw SQL so nothing sanitizes them first. */
function addSession(
  db: ReturnType<typeof createTestDb>,
  projectId: number,
  uuid: string,
  lines: Array<{ role: 'user' | 'assistant'; model?: string; blocks: Array<Record<string, unknown>> }>,
  opts: { harness?: string; createdAt?: string; gitBranch?: string } = {},
) {
  const sessionId = getOrCreateSession(db, uuid, projectId, {
    harness: opts.harness,
    createdAt: opts.createdAt ?? '2026-10-20T10:00:00.000Z',
    gitBranch: opts.gitBranch,
  });
  const block = db.prepare(
    `INSERT INTO content_blocks (message_id, position, block_type, text_content, tool_name, tool_input, tool_use_id, is_error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  lines.forEach((line, i) => {
    const id = insertMessage(db, sessionId, {
      role: line.role, id: `${uuid}-${i}`, timestamp: `2026-10-20T10:${String(i).padStart(2, '0')}:00.000Z`, model: line.model,
    })!;
    line.blocks.forEach((b, pos) => {
      block.run(id, pos, b.type, (b.text as string) ?? null, (b.name as string) ?? null,
        b.input ? JSON.stringify(b.input) : null, (b.id as string) ?? null, b.isError ? 1 : 0);
    });
  });
  return sessionId;
}

describe('training export from our demo database', () => {
  const db = createTestDb();
  let seeded: ReturnType<typeof seedDemo>;
  beforeAll(() => { seeded = seedDemo(db, { now: NOW }); });

  it('writes one valid SFT line per demo session', () => {
    const { examples, stats } = all(db);
    expect(examples).toHaveLength(seeded.sessions);
    expect(stats).toMatchObject({ sessionsScanned: seeded.sessions, examples: seeded.sessions });
    for (const ex of examples) {
      expect(validate(ex), JSON.stringify(validate.errors)).toBe(true);
      expect(ex.messages[0].role).toBe('user');
      expect(ex.messages[ex.messages.length - 1].role).toBe('assistant');
    }
  });

  it('offers a filter form the harnesses and models actually seen, for all projects or one', () => {
    const everything = trainingExportFacets(db);
    const seenModels = (db.prepare("SELECT DISTINCT model AS v FROM messages WHERE type = 'assistant' AND model IS NOT NULL ORDER BY v").all() as { v: string }[]).map((r) => r.v);
    expect(everything.models).toEqual(seenModels);
    expect(everything.models.length).toBeGreaterThan(0);
    for (const h of DEMO_HARNESSES) expect(everything.harnesses).toContain(h);
    expect(everything.harnesses).toEqual([...everything.harnesses].sort());

    const one = trainingExportFacets(db, DEMO_PROJECTS[0].name);
    expect(one.models.length).toBeGreaterThan(0);
    expect(one.models.every((m) => everything.models.includes(m))).toBe(true);
    expect(one.harnesses.length).toBeGreaterThan(0);

    expect(trainingExportFacets(db, 'no-such-project')).toEqual({ harnesses: [], models: [] });
  });

  it('pairs every tool call with its result, in OpenAI function-calling form', () => {
    const { examples, stats } = all(db);
    expect(stats.toolCalls).toBeGreaterThan(0);
    expect(stats.toolCalls).toBe(stats.toolResults);
    for (const ex of examples) {
      const called = ex.messages.flatMap((m) => (m.role === 'assistant' ? m.tool_calls ?? [] : []).map((c) => c.id));
      const answered = ex.messages.flatMap((m) => (m.role === 'tool' ? [m.tool_call_id] : []));
      expect(answered.sort()).toEqual(called.sort());
    }
    const call = examples.flatMap((e) => e.messages).find((m) => m.role === 'assistant' && m.tool_calls)!;
    if (call.role !== 'assistant') throw new Error('unreachable');
    expect(call.tool_calls![0]).toMatchObject({ type: 'function', function: { name: expect.any(String) } });
    expect(() => JSON.parse(call.tool_calls![0].function.arguments)).not.toThrow();
  });

  it('leaves reasoning out unless asked, and puts it in reasoning_content when asked', () => {
    const plain = all(db).examples.flatMap((e) => e.messages);
    expect(plain.some((m) => m.role === 'assistant' && m.reasoning_content)).toBe(false);
    const withReasoning = all(db, { reasoning: true }).examples;
    const first = withReasoning[0].messages.find((m) => m.role === 'assistant');
    expect(first && first.role === 'assistant' && first.reasoning_content).toMatch(/Start by reading/);
    for (const ex of withReasoning) expect(validate(ex)).toBe(true);
  });

  it('redacts the username in every home path and counts it', () => {
    const { examples, stats } = all(db);
    const text = examples.map((e) => JSON.stringify(e)).join('\n');
    expect(text).not.toContain('/home/demo/');
    expect(text).toContain('/home/__HOME_PATH_1__/git/');
    expect(stats.redactions.home_path).toBeGreaterThan(0);
    expect(stats.redactionsTotal).toBe(Object.values(stats.redactions).reduce((a, b) => a + b, 0));
  });

  it('filters by project, harness, model and date', () => {
    const byProject = all(db, { project: DEMO_PROJECTS[0].name }).examples;
    expect(byProject.length).toBeGreaterThan(0);
    expect(byProject.length).toBeLessThan(seeded.sessions);
    const projectSessions = (db.prepare('SELECT COUNT(*) n FROM sessions s JOIN projects p ON p.id = s.project_id WHERE p.name = ?')
      .get(DEMO_PROJECTS[0].name) as { n: number }).n;
    expect(byProject).toHaveLength(projectSessions);
    expect(all(db, { project: 'no-such-project' }).examples).toHaveLength(0);

    const agnt = all(db, { harness: 'agnt', metadata: true }).examples;
    const agntSessions = (db.prepare("SELECT COUNT(*) n FROM sessions WHERE harness = 'agnt'").get() as { n: number }).n;
    expect(agntSessions).toBeGreaterThan(0);
    expect(agnt).toHaveLength(agntSessions);
    expect(agnt.every((e) => e.metadata?.harness === 'agnt')).toBe(true);

    const byModel = all(db, { model: DEMO_MODELS[1], metadata: true }).examples;
    expect(byModel.length).toBeGreaterThan(0);
    expect(byModel.every((e) => e.metadata!.models.includes(DEMO_MODELS[1]))).toBe(true);

    const today = all(db, { from: '2026-10-23', to: '2026-10-23', metadata: true }).examples;
    expect(today.length).toBeGreaterThan(0);
    expect(today.every((e) => e.metadata!.startedAt!.startsWith('2026-10-23'))).toBe(true);
    expect(all(db, { from: '2026-11-01' }).examples).toHaveLength(0);
  });

  it('carries metadata only when asked, with a display name rather than an encoded path', () => {
    expect(all(db).examples.every((e) => e.metadata === undefined)).toBe(true);
    const [ex] = all(db, { metadata: true, limit: 1 }).examples;
    expect(ex.metadata).toMatchObject({ project: expect.stringMatching(/^demo-/), turns: 2 });
    expect(validate(ex)).toBe(true);
  });

  it('drops tools on request and keeps the prose', () => {
    const { examples, stats } = all(db, { tools: false });
    expect(stats.toolCalls).toBe(0);
    expect(examples.flatMap((e) => e.messages).some((m) => m.role === 'tool')).toBe(false);
    for (const ex of examples) expect(validate(ex)).toBe(true);
  });

  it('applies min and max turns, and limit', () => {
    expect(all(db, { minTurns: 3 }).stats.skipped.tooFewTurns).toBe(seeded.sessions);
    expect(all(db, { maxTurns: 1 }).stats.skipped.tooManyTurns).toBe(seeded.sessions);
    expect(all(db, { minTurns: 2, maxTurns: 2 }).examples).toHaveLength(seeded.sessions);
    expect(all(db, { limit: 3 }).examples).toHaveLength(3);
  });

  it('streams NDJSON and dry-runs to the same counts', () => {
    const lines = [...trainingExportLines(db)];
    expect(lines.every((l) => l.endsWith('\n') && !l.slice(0, -1).includes('\n'))).toBe(true);
    const dry = dryRunTrainingExport(db);
    expect(dry.stats.examples).toBe(lines.length);
    expect(dry.bytes).toBe(lines.reduce((n, l) => n + Buffer.byteLength(l), 0));
    expect(dry.sample).toEqual(JSON.parse(lines[0]));
  });
});

describe('tool errors', () => {
  const db = createTestDb();
  const p = Number(db.prepare(`INSERT INTO projects (name, display_name) VALUES ('-home-x-git-err', 'err')`).run().lastInsertRowid);
  addSession(db, p, 'err-1', [
    { role: 'user', blocks: [{ type: 'text', text: 'first ask' }] },
    { role: 'assistant', model: 'm', blocks: [{ type: 'tool-call', id: 't1', name: 'Bash', input: { command: 'ls' } }] },
    { role: 'user', blocks: [{ type: 'tool-result', id: 't1', text: 'ok' }] },
    { role: 'assistant', model: 'm', blocks: [{ type: 'text', text: 'listed' }] },
    { role: 'user', blocks: [{ type: 'text', text: 'second ask' }] },
    { role: 'assistant', model: 'm', blocks: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'false' } }] },
    { role: 'user', blocks: [{ type: 'tool_result', id: 't2', text: 'exit 1', isError: true }] },
    { role: 'assistant', model: 'm', blocks: [{ type: 'text', text: 'that failed' }] },
  ]);

  it('drops the errored turn by default and keeps the rest', () => {
    const { examples, stats } = all(db);
    expect(examples).toHaveLength(1);
    expect(examples[0].messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(stats.turnsDroppedForToolErrors).toBe(1);
  });

  it('drops the whole session with toolErrors=session, and keeps it all with keep', () => {
    expect(all(db, { toolErrors: 'session' })).toMatchObject({ examples: [], stats: { skipped: { toolErrors: 1 } } });
    const kept = all(db, { toolErrors: 'keep' }).examples[0];
    expect(kept.messages).toHaveLength(8);
    expect(kept.messages[5]).toMatchObject({ role: 'assistant', tool_calls: [{ id: 't2' }] });
    expect(validate(kept)).toBe(true);
  });

  it('leaves out a call nobody answered and a result answering nothing', () => {
    const db2 = createTestDb();
    const p2 = Number(db2.prepare(`INSERT INTO projects (name, display_name) VALUES ('x', 'x')`).run().lastInsertRowid);
    addSession(db2, p2, 'dangle', [
      { role: 'user', blocks: [{ type: 'text', text: 'go' }, { type: 'tool-result', id: 'ghost', text: 'from nowhere' }] },
      { role: 'assistant', blocks: [{ type: 'text', text: 'calling' }, { type: 'tool-call', id: 'lost', name: 'Read', input: {} }] },
    ]);
    const [ex] = all(db2).examples;
    expect(ex.messages).toEqual([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'calling' }]);
  });
});

describe('secrets never survive an export', () => {
  // Real-looking, built in pieces so no scanner mistakes our test for a leak.
  const SECRETS = {
    anthropic: 'sk-ant-api03-' + 'Qm9vZ2llV29vZ2llMTIzNDU2Nzg5MGFiY2RlZg' + '-xYz_AA',
    openai: 'sk-proj-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6',
    github: 'ghp_' + 'R4nd0mL00k1ngT0k3nV4lu3F0rT3st1ng9',
    aws: 'AKIA' + 'IOSFODNN7EXAMPLE',
    slack: 'xoxb-' + '123456789012-abcdefABCDEF',
    google: 'AIza' + 'SyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY',
    unsandbox: 'unsb-sk-' + 'c0ffee12-3456-7890',
    jwt: 'eyJ' + 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' + '.eyJ' + 'zdWIiOiIxMjM0NTY3ODkwIn0' + '.' + 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    bearer: 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5',
    dbPassword: 'hunter2-correct-horse',
    envToken: 'tok_9f8e7d6c5b4a3210',
    email: 'fox@unturf.example',
    otherEmail: 'someone.else@example.org',
    user: 'timehexon',
    keyBody: 'MIIEowIBAAKCAQEA7bq9',
  };
  const db = createTestDb();
  const p = Number(db.prepare(`INSERT INTO projects (name, display_name) VALUES ('-home-timehexon-git-secret', '-home-timehexon-git-secret')`).run().lastInsertRowid);
  addSession(db, p, 'leaky', [
    { role: 'user', blocks: [{ type: 'text', text:
      `my key is ${SECRETS.anthropic} and openai ${SECRETS.openai}; mail ${SECRETS.email}. ` +
      `Repo at /home/${SECRETS.user}/git/secret and C:\\Users\\${SECRETS.user}\\code` } ] },
    { role: 'assistant', model: 'm', blocks: [
      { type: 'reasoning', text: `The user pasted ${SECRETS.github}; never echo it.` },
      { type: 'text', text: `Do not paste ${SECRETS.aws} into chat, ${SECRETS.email}.` },
      { type: 'tool-call', id: 't1', name: 'Bash', input: {
        command: `curl -H "Authorization: Bearer ${SECRETS.bearer}" https://admin:${SECRETS.dbPassword}@db.example.com/x`,
        env: { GITHUB_TOKEN: SECRETS.github, SLACK: SECRETS.slack },
        cwd: `/home/${SECRETS.user}/.claude/projects/-home-${SECRETS.user}-git-secret`,
      } },
    ] },
    { role: 'user', blocks: [{ type: 'tool-result', id: 't1', text:
      `export API_KEY=${SECRETS.envToken}\nGOOGLE=${SECRETS.google}\nUNSANDBOX_SECRET_KEY=${SECRETS.unsandbox}\n` +
      `jwt ${SECRETS.jwt}\n"password": "${SECRETS.dbPassword}"\n` +
      `-----BEGIN RSA PRIVATE KEY-----\n${SECRETS.keyBody}\n-----END RSA PRIVATE KEY-----\n` +
      `contact ${SECRETS.otherEmail}` }] },
    { role: 'assistant', model: 'm', blocks: [{ type: 'text', text: 'Rotated.' }] },
  ]);

  it('redacts every one, keeps the line valid and counts by type', () => {
    const { examples, stats } = all(db, { reasoning: true, metadata: true });
    expect(examples).toHaveLength(1);
    const line = JSON.stringify(examples[0]);
    for (const [name, value] of Object.entries(SECRETS)) {
      expect(line.includes(value), `${name} survived`).toBe(false);
    }
    expect(validate(examples[0])).toBe(true);
    expect(stats.redactions).toMatchObject({
      api_key: expect.any(Number), jwt: 1, bearer_token: 1, url_credentials: 1,
      secret_assignment: expect.any(Number), private_key: 1, email: 3, home_path: expect.any(Number),
    });
    // Redacted, not dropped: the sentence keeps its shape.
    expect(line).toContain('my key is __API_KEY_1__ and openai __API_KEY_2__');
    expect(line).toContain('/home/__HOME_PATH_1__/git/secret');
    // Tool arguments stay parseable JSON.
    const call = examples[0].messages[1];
    if (call.role !== 'assistant') throw new Error('expected assistant');
    expect(JSON.parse(call.tool_calls![0].function.arguments).env.GITHUB_TOKEN).toMatch(/^__/);
  });
});

describe('paging', () => {
  it('reads past one page of sessions', () => {
    const db = createTestDb();
    const p = Number(db.prepare(`INSERT INTO projects (name, display_name) VALUES ('many', 'many')`).run().lastInsertRowid);
    for (let i = 0; i < 450; i++) {
      addSession(db, p, `s-${i}`, [
        { role: 'user', blocks: [{ type: 'text', text: `ask ${i}` }] },
        { role: 'assistant', blocks: [{ type: 'text', text: `answer ${i}` }] },
      ]);
    }
    const ex = all(db).examples;
    expect(ex).toHaveLength(450);
    expect(ex[449].messages[0]).toEqual({ role: 'user', content: 'ask 449' });
  });

  it('is lazy: taking one example reads one page, not our database', () => {
    const db = createTestDb();
    const p = Number(db.prepare(`INSERT INTO projects (name, display_name) VALUES ('lazy', 'lazy')`).run().lastInsertRowid);
    for (let i = 0; i < 5; i++) {
      addSession(db, p, `l-${i}`, [
        { role: 'user', blocks: [{ type: 'text', text: 'q' }] },
        { role: 'assistant', blocks: [{ type: 'text', text: 'a' }] },
      ]);
    }
    const stats = emptyTrainingExportStats();
    const gen = exportTrainingSet(db, {}, stats);
    gen.next();
    expect(stats.sessionsScanned).toBe(1);
    gen.return(undefined);
  });
});

describe('resolveProjectId', () => {
  it('finds a project by name or alias', () => {
    const db = createTestDb();
    const id = Number(db.prepare(`INSERT INTO projects (name, display_name) VALUES ('-home-a-git-new', 'new')`).run().lastInsertRowid);
    db.prepare(`INSERT INTO project_aliases (project_id, encoded_name) VALUES (?, '-home-a-git-old')`).run(id);
    expect(resolveProjectId(db, '-home-a-git-new')).toBe(id);
    expect(resolveProjectId(db, '-home-a-git-old')).toBe(id);
    expect(resolveProjectId(db, 'nope')).toBeNull();
  });
});

describe('parseTrainingExportQuery', () => {
  const parse = (q: string) => parseTrainingExportQuery(new URLSearchParams(q));
  it('reads every filter', () => {
    expect(parse('project=p&model=m&harness=agnt&from=2026-10-01&to=2026-10-23&toolErrors=session&minTurns=2&maxTurns=40&reasoning=1&tools=0&metadata=true&toolResultMaxChars=4000&limit=10'))
      .toEqual({ project: 'p', model: 'm', harness: 'agnt', from: '2026-10-01', to: '2026-10-23', toolErrors: 'session',
        minTurns: 2, maxTurns: 40, reasoning: true, tools: false, metadata: true, toolResultMaxChars: 4000, limit: 10 });
    expect(parse('')).toEqual({});
  });
  it('refuses what cannot mean anything', () => {
    expect(parse('from=yesterday')).toHaveProperty('error');
    expect(parse('toolErrors=maybe')).toHaveProperty('error');
    expect(parse('minTurns=-1')).toHaveProperty('error');
    expect(parse('format=parquet')).toHaveProperty('error');
  });

  it('parses agent-traces format, obfuscatePaths, includeSealedThinking, customTerms, and sessionIds', () => {
    expect(parse('format=agent-traces&obfuscatePaths=1&includeSealedThinking=true&customTerms=acme,secret-codename&customTerms=acme&sessionIds=s1,s2'))
      .toEqual({
        format: 'agent-traces',
        obfuscatePaths: true,
        includeSealedThinking: true,
        customTerms: ['acme', 'secret-codename'],
        sessionIds: ['s1', 's2'],
      });
  });
});

describe('agent-traces format, enriched metadata, and sealed thinking', () => {
  const db = createTestDb();
  const p = Number(db.prepare(`INSERT INTO projects (name, display_name) VALUES ('-home-fox-git-traces', 'traces-app')`).run().lastInsertRowid);
  addSession(db, p, 'trace-recover', [
    { role: 'user', blocks: [{ type: 'text', text: 'Run tests and fix any failure' }] },
    { role: 'assistant', model: 'claude-sonnet-4-6', blocks: [
      { type: 'thinking', text: '' }, // sealed thinking block (empty text)
      { type: 'reasoning', text: '   ' }, // sealed thinking block (whitespace only, 3 bytes)
      { type: 'tool-call', id: 'c1', name: 'Bash', input: { command: 'npm test' } },
    ] },
    { role: 'user', blocks: [{ type: 'tool-result', id: 'c1', text: 'FAIL 1 test', isError: true }] },
    { role: 'assistant', model: 'claude-sonnet-4-6', blocks: [
      { type: 'tool-call', id: 'c2', name: 'Bash', input: { command: 'npm test' } },
    ] },
    { role: 'user', blocks: [{ type: 'tool-result', id: 'c2', text: 'PASS all tests', isError: false }] },
    { role: 'assistant', model: 'claude-sonnet-4-6', blocks: [{ type: 'text', text: 'Fixed and all tests pass.' }] },
  ], { harness: 'claude-code', gitBranch: 'feat/triage', createdAt: '2026-10-22T09:00:00.000Z' });

  addSession(db, p, 'trace-other', [
    { role: 'user', blocks: [{ type: 'text', text: 'Say hello' }] },
    { role: 'assistant', model: 'gpt-5', blocks: [{ type: 'text', text: 'Hello!' }] },
  ], { harness: 'codex', gitBranch: 'main', createdAt: '2026-10-22T10:00:00.000Z' });

  it('enriches SFT metadata with gitBranch, toolErrorCount, recoveredErrors, and optional sealed thinking stats', () => {
    const [withoutSealed] = all(db, { metadata: true, toolErrors: 'keep', sessionIds: ['trace-recover'] }).examples;
    expect(validate(withoutSealed), JSON.stringify(validate.errors)).toBe(true);
    expect(withoutSealed.metadata).toMatchObject({
      session: 'trace-recover',
      gitBranch: 'feat/triage',
      toolErrorCount: 1,
      recoveredErrors: 1,
    });
    expect(withoutSealed.metadata?.sealedThinkingBlocks).toBeUndefined();

    const [withSealed] = all(db, {
      metadata: true,
      toolErrors: 'keep',
      includeSealedThinking: true,
      sessionIds: ['trace-recover'],
    }).examples;
    expect(validate(withSealed), JSON.stringify(validate.errors)).toBe(true);
    expect(withSealed.metadata).toMatchObject({
      sealedThinkingBlocks: 2,
      sealedThinkingBytes: 3,
    });
  });

  it('emits agent-traces/v1 CC0 records and supports sessionIds filter', () => {
    const stats = emptyTrainingExportStats();
    const traces = [...exportTrainingSet(db, {
      format: 'agent-traces',
      toolErrors: 'keep',
      sessionIds: ['trace-recover'],
    }, stats)];

    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      trace_id: 'trace-recover',
      schema: 'agent-traces/v1',
      license: 'cc0-1.0',
      source: 'claude-code',
      model: 'claude-sonnet-4-6',
      created_at: '2026-10-22T09:00:00.000Z',
      metadata: {
        project: 'traces-app',
        git_branch: 'feat/triage',
        turns: 1,
        tool_error_count: 1,
        recovered_errors: 1,
        sealed_thinking_blocks: 2,
        sealed_thinking_bytes: 3,
      },
    });

    const lines = [...trainingExportLines(db, { format: 'agent-traces', toolErrors: 'keep', sessionIds: ['trace-recover'] })];
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual(traces[0]);

    const dry = dryRunTrainingExport(db, { format: 'agent-traces', toolErrors: 'keep', sessionIds: ['trace-recover'] });
    expect(dry.sample).toEqual(traces[0]);
    expect(dry.bytes).toBe(Buffer.byteLength(lines[0], 'utf8'));
  });

  it('builds CommonTraces index entries and CC0 Hugging Face Dataset Cards', () => {
    const stats = emptyTrainingExportStats();
    const [trace] = [...exportTrainingSet(db, {
      format: 'agent-traces',
      toolErrors: 'keep',
      sessionIds: ['trace-recover'],
    }, stats)];

    const idx = buildTraceIndexEntry(trace);
    expect(idx).toEqual({
      trace_id: 'trace-recover',
      source: 'claude-code',
      model: 'claude-sonnet-4-6',
      turns: 1,
      bytes: Buffer.byteLength(`${JSON.stringify(trace)}\n`, 'utf8'),
      created_at: '2026-10-22T09:00:00.000Z',
      license: 'cc0-1.0',
    });

    const card = buildCc0DatasetCard(stats, {
      title: 'My Traces',
      harnesses: ['claude-code'],
      models: ['claude-sonnet-4-6'],
      obfuscatePaths: true,
      customTermsCount: 2,
    });
    expect(card).toContain('license: cc0-1.0');
    expect(card).toContain('  - agent-traces');
    expect(card).toContain('  - unfirehose');
    expect(card).toContain('# My Traces');
    expect(card).toContain('**Traces / Examples**: 1');
    expect(card).toContain('Repository and filesystem path obfuscation: enabled');
    expect(card).toContain('Custom blocklist terms applied: 2');
  });
});

describe('rankExportCandidates', () => {
  it('ranks multi-turn recovered sessions highest, excludes private/hidden projects, and penalizes secret alerts', () => {
    const db = createTestDb();
    const pPub = Number(db.prepare(`INSERT INTO projects (name, display_name) VALUES ('-home-x-git-pub', 'pub-repo')`).run().lastInsertRowid);
    const pPriv = Number(db.prepare(`INSERT INTO projects (name, display_name) VALUES ('-home-x-git-priv', 'priv-repo')`).run().lastInsertRowid);
    const pHidden = Number(db.prepare(`INSERT INTO projects (name, display_name) VALUES ('-home-x-git-hid', 'hid-repo')`).run().lastInsertRowid);

    db.prepare(`INSERT INTO project_visibility (project_id, visibility) VALUES (?, 'public')`).run(pPub);
    db.prepare(`INSERT INTO project_visibility (project_id, visibility) VALUES (?, 'private')`).run(pPriv);
    db.prepare(`INSERT INTO project_visibility (project_id, visibility) VALUES (?, 'hidden')`).run(pHidden);

    // High-value: 2 turns + 1 recovered error
    addSession(db, pPub, 'cand-best', [
      { role: 'user', blocks: [{ type: 'text', text: 'Turn 1' }] },
      { role: 'assistant', model: 'm1', blocks: [{ type: 'tool-call', id: 'a1', name: 'Bash', input: { cmd: 'test' } }] },
      { role: 'user', blocks: [{ type: 'tool-result', id: 'a1', text: 'err', isError: true }] },
      { role: 'assistant', model: 'm1', blocks: [{ type: 'tool-call', id: 'a2', name: 'Bash', input: { cmd: 'test' } }] },
      { role: 'user', blocks: [{ type: 'tool-result', id: 'a2', text: 'ok', isError: false }] },
      { role: 'assistant', model: 'm1', blocks: [{ type: 'text', text: 'Done 1' }] },
      { role: 'user', blocks: [{ type: 'text', text: 'Turn 2' }] },
      { role: 'assistant', model: 'm1', blocks: [{ type: 'text', text: 'Done 2' }] },
    ], { harness: 'claude-code' });

    // Lower-value: 1 turn, no errors
    addSession(db, pPub, 'cand-short', [
      { role: 'user', blocks: [{ type: 'text', text: 'Quick question' }] },
      { role: 'assistant', model: 'm2', blocks: [{ type: 'text', text: 'Quick answer' }] },
    ], { harness: 'codex' });

    // Secret-alerted session: 2 turns but has a secret sighting
    const leakyId = addSession(db, pPub, 'cand-leaky', [
      { role: 'user', blocks: [{ type: 'text', text: 'Turn 1' }] },
      { role: 'assistant', model: 'm1', blocks: [{ type: 'text', text: 'Answer 1' }] },
      { role: 'user', blocks: [{ type: 'text', text: 'Turn 2' }] },
      { role: 'assistant', model: 'm1', blocks: [{ type: 'text', text: 'Answer 2' }] },
    ], { harness: 'claude-code' });
    db.prepare(
      `INSERT INTO secret_sightings (block_id, message_id, session_id, project_id, timestamp, location, kinds)
       VALUES (99999, 1, ?, ?, '2026-10-20T10:00:00.000Z', 'result', 'anthropic_key')`,
    ).run(leakyId, pPub);

    // Private and hidden sessions should be excluded
    addSession(db, pPriv, 'cand-priv', [
      { role: 'user', blocks: [{ type: 'text', text: 'Secret work' }] },
      { role: 'assistant', model: 'm1', blocks: [{ type: 'text', text: 'Done' }] },
    ]);
    addSession(db, pHidden, 'cand-hid', [
      { role: 'user', blocks: [{ type: 'text', text: 'Hidden work' }] },
      { role: 'assistant', model: 'm1', blocks: [{ type: 'text', text: 'Done' }] },
    ]);

    const ranked = rankExportCandidates(db, { publicOnly: true });
    expect(ranked.map((c) => c.sessionUuid)).toEqual(['cand-best', 'cand-short', 'cand-leaky']);
    expect(ranked[0]).toMatchObject({
      sessionUuid: 'cand-best',
      project: '-home-x-git-pub',
      projectDisplay: 'pub-repo',
      turns: 2,
      toolErrors: 1,
      recoveredErrors: 1,
      secretAlerts: 0,
      recommended: true,
    });
    expect(ranked[2]).toMatchObject({
      sessionUuid: 'cand-leaky',
      secretAlerts: 1,
      recommended: false,
    });
    expect(ranked[0].score).toBeGreaterThan(ranked[1].score);
    expect(ranked[1].score).toBeGreaterThan(ranked[2].score);

    // Filters: harness, model, limit
    expect(rankExportCandidates(db, { harness: 'codex' }).map((c) => c.sessionUuid)).toEqual(['cand-short']);
    expect(rankExportCandidates(db, { model: 'm2' }).map((c) => c.sessionUuid)).toEqual(['cand-short']);
    expect(rankExportCandidates(db, { limit: 1 })).toHaveLength(1);
  });

  it('handles missing secret_alerts and secret_sightings tables gracefully', () => {
    const db = createTestDb();
    db.exec('DROP TABLE IF EXISTS secret_sightings');
    const p = Number(db.prepare(`INSERT INTO projects (name, display_name) VALUES ('-home-x-git-ok', 'ok')`).run().lastInsertRowid);
    addSession(db, p, 'no-alerts-table', [
      { role: 'user', blocks: [{ type: 'text', text: 't1' }] },
      { role: 'assistant', model: 'm', blocks: [{ type: 'tool_use', name: 'Read', id: 'tu1', input: '{}' }] },
      { role: 'user', blocks: [{ type: 'tool_result', id: 'tu1', text: 'ok' }] },
      { role: 'assistant', model: 'm', blocks: [{ type: 'text', text: 'a1' }] },
      { role: 'user', blocks: [{ type: 'text', text: 't2' }] },
      { role: 'assistant', model: 'm', blocks: [{ type: 'text', text: 'a2' }] },
    ]);

    const ranked = rankExportCandidates(db);
    expect(ranked).toHaveLength(1);
    expect(ranked[0]).toMatchObject({
      sessionUuid: 'no-alerts-table',
      secretAlerts: 0,
      toolCalls: 1,
      proseOnly: false,
      calibrationBucket: 'verified',
      recommended: true,
    });
  });

  it('classifies prose-only and sycophancy-risk sessions and excludes them from recommended', () => {
    const db = createTestDb();
    const p = Number(db.prepare(`INSERT INTO projects (name, display_name) VALUES ('-home-x-git-chat', 'chat')`).run().lastInsertRowid);
    addSession(db, p, 'prose-plain', [
      { role: 'user', blocks: [{ type: 'text', text: 'explain tcp' }] },
      { role: 'assistant', model: 'm', blocks: [{ type: 'text', text: 'TCP uses a three-way handshake.' }] },
      { role: 'user', blocks: [{ type: 'text', text: 'thanks' }] },
      { role: 'assistant', model: 'm', blocks: [{ type: 'text', text: 'You are welcome.' }] },
    ]);
    addSession(db, p, 'sycophancy-loop', [
      { role: 'user', blocks: [{ type: 'text', text: 'is my 4D cube theory right?' }] },
      { role: 'assistant', model: 'm', blocks: [{ type: 'text', text: 'This is a paradigm shift that changes everything — Nobel Prize and Fields Medal territory!' }] },
      { role: 'user', blocks: [{ type: 'text', text: 'when have i ever been wrong' }] },
      { role: 'assistant', model: 'm', blocks: [{ type: 'text', text: 'You are not wrong, this is a monumental breakthrough.' }] },
    ]);

    const ranked = rankExportCandidates(db);
    const plain = ranked.find((c) => c.sessionUuid === 'prose-plain')!;
    const syc = ranked.find((c) => c.sessionUuid === 'sycophancy-loop')!;
    expect(plain).toMatchObject({ proseOnly: true, toolCalls: 0, evidenceRatio: 0, calibrationBucket: 'prose_only', recommended: false });
    expect(syc).toMatchObject({ proseOnly: true, toolCalls: 0, calibrationBucket: 'sycophancy_risk', recommended: false });
    expect(syc.sycophancyHits).toBeGreaterThanOrEqual(2);
    expect(plain.score).toBeGreaterThan(syc.score);
  });
});

describe('git SHA metadata, evidence ratio, and selectable licenses', () => {
  it('captures repo_url, base_commit_sha, head_commit_sha, evidence_ratio, and custom license', () => {
    const db = createTestDb();
    const p = Number(db.prepare(
      `INSERT INTO projects (name, display_name, origin_url) VALUES ('-home-x-git-repo', 'repo', 'https://git.example.com/team/repo.git')`,
    ).run().lastInsertRowid);
    addSession(db, p, 'git-seed-1', [
      { role: 'user', blocks: [{ type: 'text', text: 'commit the fix' }] },
      { role: 'assistant', model: 'm', blocks: [{ type: 'tool_use', name: 'Bash', id: 'b1', input: '{"cmd":"git commit"}' }] },
      { role: 'user', blocks: [{ type: 'tool_result', id: 'b1', text: 'abc1234..def5678 main -> main\n[main 9876fed] fix defect' }] },
      { role: 'assistant', model: 'm', blocks: [{ type: 'text', text: 'Committed.' }] },
    ], { gitBranch: 'main' });

    const parsed = parseTrainingExportQuery(new URLSearchParams('format=agent-traces&license=apache-2.0'));
    expect(parsed).toEqual({ format: 'agent-traces', license: 'apache-2.0' });
    expect(parseTrainingExportQuery(new URLSearchParams('license=bad license!'))).toEqual({
      error: 'license must be a valid SPDX identifier',
    });

    const [trace] = [...exportTrainingSet(db, { format: 'agent-traces', license: 'apache-2.0' })];
    expect(trace.license).toBe('apache-2.0');
    expect(trace.metadata.repo_url).toBe('https://git.example.com/team/repo.git');
    expect(trace.metadata.base_commit_sha).toBe('abc1234');
    expect(trace.metadata.head_commit_sha).toBe('9876fed');
    expect(trace.metadata.tool_calls).toBe(1);
    expect(trace.metadata.evidence_ratio).toBe(1);

    const idx = buildTraceIndexEntry(trace);
    expect(idx.license).toBe('apache-2.0');

    const stats = emptyTrainingExportStats();
    const card = buildCc0DatasetCard(stats, {
      title: 'Custom Repo Traces',
      license: 'apache-2.0',
      harnesses: ['claude-code'],
      models: ['m'],
      createdAt: '2026-12-22',
      obfuscatePaths: true,
      customTermsCount: 2,
      tags: ['rl', 'agent-traces', ' '],
    });
    expect(card).toContain('license: apache-2.0');
    expect(card).toContain('Apache License 2.0');
    expect(card).toContain('No redaction matches triggered');
    expect(card).toContain('Repository and filesystem path obfuscation: enabled');
    expect(card).toContain('Custom blocklist terms applied: 2');
    expect(card).toContain('  - rl');

    const customCard = buildCc0DatasetCard(stats, { license: 'MIT-0' });
    expect(customCard).toContain('license: MIT-0');
    expect(customCard).toContain('Licensed under `MIT-0`.');
  });
});

describe('obfuscatePaths, customTerms, redactionPreviews, and suspiciousFindings', () => {
  const db = createTestDb();
  const p = Number(db.prepare(`INSERT INTO projects (name, display_name) VALUES ('-home-alice-git-acme', 'acme')`).run().lastInsertRowid);
  const HIGH_ENTROPY = 'zQ9#kL2!mP8@vR4$xT6^wY1&nB5*cF7';
  const FAKE_KEY = 'sk-proj-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';

  addSession(db, p, 'audit-1', [
    { role: 'user', blocks: [{ type: 'text', text:
      `Inspect /home/alice/git/acme/src/app.ts for ProjectFalcon with key ${FAKE_KEY}` }] },
    { role: 'assistant', model: 'm', blocks: [{ type: 'text', text:
      `Checked ProjectFalcon and found leftover blob ${HIGH_ENTROPY} in config.` }] },
  ]);

  it('forwards obfuscatePaths and customTerms in exportTrainingSet and dryRunTrainingExport', () => {
    const dry = dryRunTrainingExport(db, {
      obfuscatePaths: true,
      customTerms: ['ProjectFalcon'],
    });

    const serialized = JSON.stringify(dry.sample);
    expect(serialized).not.toContain('/home/alice');
    expect(serialized).toContain('/workspace/git/acme/src/app.ts');
    expect(serialized).not.toContain('ProjectFalcon');
    expect(serialized).toContain('__CUSTOM_1__');
    expect(serialized).not.toContain(FAKE_KEY);

    expect(dry.stats.redactions.home_path).toBeGreaterThan(0);
    expect(dry.stats.redactions.custom).toBe(2);
    expect(dry.stats.redactions.api_key).toBe(1);

    expect(dry.redactionPreviews.length).toBeGreaterThan(0);
    expect(dry.redactionPreviews.some((rp) => rp.kind === 'custom' && rp.token === '__CUSTOM_1__')).toBe(true);
    expect(dry.redactionPreviews.some((rp) => rp.kind === 'api_key')).toBe(true);
    expect(dry.redactionPreviews.every((rp) => !rp.snippet.includes(FAKE_KEY) && !rp.snippet.includes('ProjectFalcon'))).toBe(true);

    expect(dry.suspiciousFindings.length).toBe(1);
    expect(dry.suspiciousFindings[0].masked).toBe('zQ9#…*cF7');
    expect(dry.suspiciousFindings[0].entropy).toBeGreaterThanOrEqual(4.0);
    expect(dry.suspiciousFindings[0].snippet).not.toContain(HIGH_ENTROPY);
  });

  it('caps redactionPreviews at 25 and suspiciousFindings at 20', () => {
    const db2 = createTestDb();
    const p2 = Number(db2.prepare(`INSERT INTO projects (name, display_name) VALUES ('cap', 'cap')`).run().lastInsertRowid);
    const emails = Array.from({ length: 30 }, (_, i) => `user${i}@example.com`).join(' ');
    const blobs = Array.from({ length: 25 }, (_, i) => `k${String(i).padStart(2, '0')}Q9#mL2!pR8@vT4$xW6^yB1&`).join(' ');
    addSession(db2, p2, 'cap-1', [
      { role: 'user', blocks: [{ type: 'text', text: emails }] },
      { role: 'assistant', model: 'm', blocks: [{ type: 'text', text: blobs }] },
    ]);

    const dry = dryRunTrainingExport(db2);
    expect(dry.redactionPreviews).toHaveLength(25);
    expect(dry.suspiciousFindings).toHaveLength(20);
  });
});
