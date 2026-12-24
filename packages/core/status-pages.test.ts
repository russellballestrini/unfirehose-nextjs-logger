import { describe, it, expect, beforeEach } from 'vitest';
import {
  parseStatuspageFeed, inferIndicator, robotsAllows, resolveStatusTargets,
  pollStatusTarget, pollAllStatusTargets, _resetRobotsCache, DEFAULT_STATUS_TARGETS,
  parseDatadogConfig, datadogComponents, parseGoogleCloudIncidents, targetKind, validateStatusTargetUrl,
  recordStatusPoll, getStatusHistory,
} from './status-pages';
import { createTestDb } from './test/db-helper';

// Trimmed from status.claude.com/history.atom, 2026-09-03 14:49Z.
const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xml:lang="en-US" xmlns="http://www.w3.org/2005/Atom">
  <title>Claude Status - Incident History</title>
  <entry>
    <id>tag:status.claude.com,2005:Incident/31343579</id>
    <updated>2026-09-03T14:49:48Z</updated>
    <link rel="alternate" type="text/html" href="https://status.claude.com/incidents/461yvfrzpwtt"/>
    <title>Elevated errors for multiple models</title>
    <content type="html">&lt;p&gt;&lt;small&gt;Sep 3, 14:49 UTC&lt;/small&gt;&lt;br&gt;&lt;strong&gt;Update&lt;/strong&gt; - We are continuing to work on a fix.&lt;/p&gt;&lt;p&gt;&lt;strong&gt;Investigating&lt;/strong&gt; - We are investigating.&lt;/p&gt;</content>
  </entry>
  <entry>
    <id>tag:status.claude.com,2005:Incident/31343296</id>
    <updated>2026-09-03T12:56:26Z</updated>
    <link rel="alternate" type="text/html" href="https://status.claude.com/incidents/288w7p4hk1l1"/>
    <title>Elevated errors for Claude Sonnet 5</title>
    <content type="html">&lt;p&gt;&lt;strong&gt;Resolved&lt;/strong&gt; - This incident has been resolved.&lt;/p&gt;&lt;p&gt;&lt;strong&gt;Monitoring&lt;/strong&gt; - A fix is in.&lt;/p&gt;</content>
  </entry>
</feed>`;

describe('parseStatuspageFeed', () => {
  it('reads each incident with its newest status', () => {
    const inc = parseStatuspageFeed(FEED);
    expect(inc).toHaveLength(2);
    expect(inc[0]).toMatchObject({ title: 'Elevated errors for multiple models', status: 'Update', open: true, link: 'https://status.claude.com/incidents/461yvfrzpwtt' });
    expect(inc[1]).toMatchObject({ title: 'Elevated errors for Claude Sonnet 5', status: 'Resolved', open: false });
  });
});

// Trimmed from status.openai.com/history.atom (incident.io), 2026-09-03 15:17Z.
const OPENAI_FEED = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
    <title>OpenAI status</title>
    <generator>incident.io</generator>
    <entry>
        <title type="html"><![CDATA[Elevated errors across ChatGPT and Codex]]></title>
        <id>https://status.openai.com//incidents/01M1KWEDH417T2CF44YYHZDFCR</id>
        <link href="https://status.openai.com//incidents/01M1KWEDH417T2CF44YYHZDFCR"/>
        <updated>2026-09-03T14:58:23.907Z</updated>
        <summary type="html"><![CDATA[<b>Status: Investigating</b><br/><br/>We are investigating.<br/><br/><b>Affected components</b><ul><li>Search (Degraded performance)</li></ul>]]></summary>
        <content type="html"><![CDATA[<b>Status: Investigating</b><br/><br/>We are investigating.]]></content>
    </entry>
    <entry>
        <title type="html"><![CDATA[Increased latency on the Responses API]]></title>
        <id>https://status.openai.com//incidents/01M1K0</id>
        <link href="https://status.openai.com//incidents/01M1K0"/>
        <updated>2026-09-02T10:00:00.000Z</updated>
        <content type="html"><![CDATA[<b>Status: Resolved</b><br/><br/>This incident has been resolved.]]></content>
    </entry>
</feed>`;

describe('parseStatuspageFeed on incident.io', () => {
  it('reads CDATA titles and the Status: line, and keeps the link sane', () => {
    const inc = parseStatuspageFeed(OPENAI_FEED);
    expect(inc).toHaveLength(2);
    expect(inc[0]).toMatchObject({ title: 'Elevated errors across ChatGPT and Codex', status: 'Investigating', open: true, link: 'https://status.openai.com/incidents/01M1KWEDH417T2CF44YYHZDFCR' });
    expect(inc[1]).toMatchObject({ status: 'Resolved', open: false });
    expect(inferIndicator(inc)).toEqual({ indicator: 'minor', description: 'Investigating: Elevated errors across ChatGPT and Codex' });
  });
});

// Trimmed from status.x.ai/feed.xml, 2026-09-03 14:50Z.
const XAI_FEED = `<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>SpaceXAI System Status</title>
    <item>
      <title>[Grok (Web)] Models outage</title>
      <link>https://status.x.ai/grok-com/INC25664c15</link>
      <description><![CDATA[
           <h3>Status: ACTIVE</h3>
           <p>Severity: outage</p>
           <hr />
           <div><p><strong>Thu, 03 Sep 2026 13:30:00 GMT</strong></p><h3>Investigating outage</h3></div>
      ]]></description>
      <pubDate>Thu, 03 Sep 2026 13:30:00 GMT</pubDate>
      <category>outage</category>
      <category>active</category>
    </item>
    <item>
      <title>[API] Elevated latency</title>
      <link>https://status.x.ai/api/INC0</link>
      <description><![CDATA[<h3>Status: RESOLVED</h3><p>Severity: degraded</p>]]></description>
      <pubDate>Mon, 01 Sep 2026 10:00:00 GMT</pubDate>
      <category>degraded</category>
      <category>resolved</category>
    </item>
  </channel>
</rss>`;

describe('parseStatuspageFeed on RSS (status.x.ai)', () => {
  it('reads items with status, severity and an ISO time', () => {
    const inc = parseStatuspageFeed(XAI_FEED);
    expect(inc).toHaveLength(2);
    expect(inc[0]).toMatchObject({ title: '[Grok (Web)] Models outage', status: 'Active', severity: 'outage', open: true, updatedAt: '2026-09-03T13:30:00.000Z', link: 'https://status.x.ai/grok-com/INC25664c15' });
    expect(inc[1]).toMatchObject({ status: 'Resolved', open: false });
  });
  it('the vendor\'s own severity decides major', () => {
    expect(inferIndicator(parseStatuspageFeed(XAI_FEED))).toEqual({ indicator: 'major', description: 'Active: [Grok (Web)] Models outage' });
  });
});

// Trimmed from status.openrouter.ai/incidents.rss (Statuspage RSS), 2026-09-03 16:10Z.
const OPENROUTER_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>OpenRouter Status - Incident History</title>
    <description>Statuspage</description>
    <item>
      <title>Web application degraded</title>
      <description><![CDATA[<p><small>Aug 28, 10:33 PM UTC</small><br/><strong>RESOLVED</strong> - <p>This incident has been resolved.</p></p>]]></description>
      <pubDate>Fri, 28 Aug 2026 19:50:46 GMT</pubDate>
      <link>status.openrouter.ai/incidents/l4Gmz6NbAW1o</link>
    </item>
    <item>
      <title>Elevated 429s on Anthropic and OpenAI</title>
      <description><![CDATA[<p><small>Aug 28, 2:15 AM UTC</small><br/><strong>INVESTIGATING</strong> - <p>Looking into it.</p></p>]]></description>
      <pubDate>Fri, 28 Aug 2026 02:15:31 GMT</pubDate>
      <link>status.openrouter.ai/incidents/n8d-Ze48m14W</link>
    </item>
  </channel>
</rss>`;

describe('parseStatuspageFeed on Statuspage RSS (openrouter)', () => {
  it('reads the strong tag as status and gives links a scheme', () => {
    const inc = parseStatuspageFeed(OPENROUTER_FEED);
    expect(inc).toHaveLength(2);
    expect(inc[0]).toMatchObject({ title: 'Web application degraded', status: 'Resolved', open: false, link: 'https://status.openrouter.ai/incidents/l4Gmz6NbAW1o' });
    expect(inc[1]).toMatchObject({ status: 'Investigating', open: true });
    expect(inferIndicator(inc)).toEqual({ indicator: 'minor', description: 'Investigating: Elevated 429s on Anthropic and OpenAI' });
  });
  it('all resolved reads as operational', () => {
    expect(inferIndicator(parseStatuspageFeed(OPENROUTER_FEED).slice(0, 1)).indicator).toBe('none');
  });
});

describe('inferIndicator', () => {
  it('is none with nothing open', () => {
    expect(inferIndicator(parseStatuspageFeed(FEED).slice(1))).toEqual({ indicator: 'none', description: 'No open incidents' });
  });
  it('is minor for elevated errors', () => {
    const r = inferIndicator(parseStatuspageFeed(FEED));
    expect(r.indicator).toBe('minor');
    expect(r.description).toBe('Update: Elevated errors for multiple models');
  });
  it('is major when an open title says outage', () => {
    const r = inferIndicator([{ title: 'API outage', status: 'Investigating', updatedAt: '', link: null, open: true }, { title: 'x', status: 'Identified', updatedAt: '', link: null, open: true }]);
    expect(r.indicator).toBe('major');
    expect(r.description).toBe('Investigating: API outage (+1 more)');
  });
});

describe('robotsAllows', () => {
  const claude = 'User-agent: *\nDisallow: /api/\nDisallow: /embed/\n';
  it('honours the Statuspage default', () => {
    expect(robotsAllows(claude, '/api/v2/status.json')).toBe(false);
    expect(robotsAllows(claude, '/history.atom')).toBe(true);
  });
  it('allows everything when the group is empty or the file is', () => {
    expect(robotsAllows('User-agent: *\nDisallow:\n', '/api/x')).toBe(true);
    expect(robotsAllows('', '/anything')).toBe(true);
  });
  it('longest match wins between Allow and Disallow', () => {
    expect(robotsAllows('User-agent: *\nDisallow: /\nAllow: /history\n', '/history.atom')).toBe(true);
    expect(robotsAllows('User-agent: *\nDisallow: /\nAllow: /history\n', '/api/x')).toBe(false);
  });
  it('ignores groups for other agents', () => {
    expect(robotsAllows('User-agent: Googlebot\nDisallow: /\n', '/history.atom')).toBe(true);
  });
});

describe('resolveStatusTargets', () => {
  it('starts from the defaults', () => {
    expect(resolveStatusTargets(null).map((t) => t.id)).toEqual(DEFAULT_STATUS_TARGETS.map((t) => t.id));
  });
  it('applies removals and additions, addition winning on the same id', () => {
    const t = resolveStatusTargets(JSON.stringify({ removed: ['x-ai'], added: [{ id: 'mistral', name: 'Mistral', feed: 'https://status.mistral.ai/history.atom' }, { id: 'openai', name: 'OpenAI (mine)', feed: 'https://example/x.atom' }] }));
    const ids = t.map((x) => x.id);
    expect(ids).not.toContain('x-ai');
    expect(ids).toContain('mistral');
    expect(t.find((x) => x.id === 'openai')!.name).toBe('OpenAI (mine)');
    expect(t.find((x) => x.id === 'mistral')!.url).toBe('https://status.mistral.ai/history.atom');
  });
  it('survives garbage', () => {
    expect(resolveStatusTargets('{not json')).toHaveLength(DEFAULT_STATUS_TARGETS.length);
  });
});

describe('pollStatusTarget', () => {
  beforeEach(() => _resetRobotsCache());
  const target = DEFAULT_STATUS_TARGETS[0];
  const mk = (routes: Record<string, { status: number; body: string }>) =>
    async (url: string) => {
      const r = routes[url] ?? { status: 404, body: '' };
      return { status: r.status, text: async () => r.body };
    };

  it('reads the feed when robots allows it', async () => {
    const p = await pollStatusTarget(target, { fetchImpl: mk({
      'https://status.claude.com/robots.txt': { status: 200, body: 'User-agent: *\nDisallow: /api/\n' },
      'https://status.claude.com/history.atom': { status: 200, body: FEED },
    }) });
    expect(p.indicator).toBe('minor');
    expect(p.httpStatus).toBe(200);
    expect(p.incidents).toHaveLength(2);
  });

  it('refuses a path robots disallows, without fetching it', async () => {
    let fetchedFeed = false;
    const p = await pollStatusTarget(target, { fetchImpl: async (url: string) => {
      if (url.endsWith('/robots.txt')) return { status: 200, text: async () => 'User-agent: *\nDisallow: /\n' };
      fetchedFeed = true; return { status: 200, text: async () => FEED };
    } });
    expect(p.indicator).toBe('blocked_by_robots');
    expect(fetchedFeed).toBe(false);
  });

  it('is unreachable on a non-2xx and unknown on a non-feed body', async () => {
    const a = await pollStatusTarget(target, { fetchImpl: mk({ 'https://status.claude.com/history.atom': { status: 503, body: '' } }) });
    expect(a.indicator).toBe('unreachable');
    expect(a.description).toBe('HTTP 503');
    _resetRobotsCache();
    const b = await pollStatusTarget(target, { fetchImpl: mk({ 'https://status.claude.com/history.atom': { status: 200, body: '<!DOCTYPE html><html>challenge</html>' } }) });
    expect(b.indicator).toBe('unknown');
  });

  it('is unreachable when fetch throws', async () => {
    const p = await pollStatusTarget(target, { fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND'); } });
    expect(p.indicator).toBe('unreachable');
    expect(p.description).toContain('ENOTFOUND');
  });
});

describe('pollStatusTarget on an http-probe (nous)', () => {
  beforeEach(() => _resetRobotsCache());
  const nous = DEFAULT_STATUS_TARGETS.find((t) => t.id === 'nous')!;
  const models = JSON.stringify({ data: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });

  it('a 200 with models listed is operational', async () => {
    const p = await pollStatusTarget(nous, { fetchImpl: async (url: string) => url.endsWith('/robots.txt')
      ? { status: 404, text: async () => '' } : { status: 200, text: async () => models } });
    expect(p.indicator).toBe('none');
    expect(p.description).toMatch(/^GET \/v1\/models → HTTP 200 in \d+ms · 3 models listed$/);
  });

  it('a 5xx is an outage, a 429 is degraded, an empty list is an outage', async () => {
    const mk = (status: number, body = '') => async (url: string) => url.endsWith('/robots.txt')
      ? { status: 404, text: async () => '' } : { status, text: async () => body };
    expect((await pollStatusTarget(nous, { fetchImpl: mk(503) })).indicator).toBe('major');
    _resetRobotsCache();
    expect((await pollStatusTarget(nous, { fetchImpl: mk(429) })).indicator).toBe('minor');
    _resetRobotsCache();
    const empty = await pollStatusTarget(nous, { fetchImpl: mk(200, JSON.stringify({ data: [] })) });
    expect(empty.indicator).toBe('major');
    expect(empty.description).toContain('0 models listed');
  });

  it('a connection failure is unreachable', async () => {
    const p = await pollStatusTarget(nous, { fetchImpl: async (url: string) => {
      if (url.endsWith('/robots.txt')) return { status: 404, text: async () => '' };
      throw new Error('connect ECONNREFUSED');
    } });
    expect(p.indicator).toBe('unreachable');
  });
});

// Trimmed from status.openrouter.ai/config.json (Datadog Status Pages),
// 2026-09-13 21:15Z — the day the RSS went 403. Every incident here is
// resolved; the open one is invented on the same shape, with a component
// the vendor has marked degraded.
const DD_CONFIG = JSON.stringify({
  id: '3bdfe680-d6e4-4a0b-9c04-c25058c342e0',
  name: 'OpenRouter',
  pageUrl: 'https://openrouter.statuspage.datadoghq.com',
  customDomain: '',
  components: [
    { id: 'g1', name: 'API - Gateway', position: 0, type: 'ComponentGroup', components: [
      { id: 'c-chat', name: 'Chat (/api/v1/chat/completions)', position: 0, status: 'operational', type: 'Component' },
      { id: 'c-video', name: 'Video (/api/v1/videos)', position: 1, status: 'operational', type: 'Component' },
    ] },
    { id: 'c-web', name: 'Web & Application Services', position: 1, status: 'operational', type: 'Component' },
  ],
  incidents: [
    {
      id: '2a3d415a-1eed-417f-b269-6e308a7f7990', title: 'Degraded video generation API',
      currentStatus: 'resolved', resolved: true, description: 'This incident has been resolved.',
      publishedDate: '2026-09-04T18:27:00Z', resolvedDate: '2026-09-04T21:12:00Z', lastModifiedAt: '2026-09-11T02:34:01.430225Z',
      componentsAffected: [{ id: 'c-video', name: 'Video (/api/v1/videos)', status: 'operational', type: 'Component' }],
      timeline: [
        { id: 't1', status: 'resolved', description: 'This incident has been resolved.', startedAt: '2026-09-04T21:12:00Z', createdAt: '2026-09-11T02:34:01.430225Z',
          componentsAffected: [{ id: 'c-video', name: 'Video (/api/v1/videos)', status: 'operational', type: 'Component' }] },
        { id: 't2', status: 'investigating', description: 'We are investigating degraded availability for our video generation and batch jobs APIs.', startedAt: '2026-09-04T18:27:00Z', createdAt: '2026-09-11T02:34:01.430225Z',
          componentsAffected: [{ id: 'c-video', name: 'Video (/api/v1/videos)', status: 'degraded', type: 'Component' }] },
      ],
    },
    {
      id: 'a80f04f9-7b2a-4094-bd45-e42dd5c2ed8a', title: 'Elevated 429s on Anthropic and OpenAI',
      currentStatus: 'resolved', resolved: true, description: 'This incident has been resolved.',
      publishedDate: '2026-08-28T02:15:00Z', resolvedDate: '2026-08-28T05:00:00Z', lastModifiedAt: '2026-09-11T02:38:43.9346Z',
      componentsAffected: [], timeline: [],
    },
  ],
  maintenances: null,
});

const withOpen = (componentStatus: string) => {
  const cfg = JSON.parse(DD_CONFIG);
  cfg.incidents.unshift({
    id: 'open-1', title: 'Elevated errors on chat completions', currentStatus: 'identified', resolved: false,
    publishedDate: '2026-09-13T20:00:00Z', lastModifiedAt: '2026-09-13T20:30:00Z',
    timeline: [
      { id: 'u2', status: 'identified', description: 'A provider is rate limiting us.', createdAt: '2026-09-13T20:30:00Z',
        componentsAffected: [{ id: 'c-chat', name: 'Chat (/api/v1/chat/completions)', status: componentStatus, type: 'Component' }] },
      { id: 'u1', status: 'investigating', description: 'Looking.', createdAt: '2026-09-13T20:00:00Z',
        componentsAffected: [{ id: 'c-chat', name: 'Chat (/api/v1/chat/completions)', status: 'degraded', type: 'Component' }] },
    ],
  });
  cfg.components[0].components[0].status = componentStatus;
  return JSON.stringify(cfg);
};

describe('parseDatadogConfig (openrouter, after the move)', () => {
  it('reads resolved incidents with their last update as status', () => {
    const inc = parseDatadogConfig(DD_CONFIG, 'https://status.openrouter.ai');
    expect(inc).toHaveLength(2);
    expect(inc[0]).toEqual({
      title: 'Degraded video generation API', status: 'Resolved', open: false,
      updatedAt: '2026-09-11T02:34:01.430225Z',
      link: 'https://status.openrouter.ai/incidents/2a3d415a-1eed-417f-b269-6e308a7f7990',
    });
    // No timeline at all: currentStatus stands in.
    expect(inc[1]).toMatchObject({ status: 'Resolved', open: false, link: 'https://status.openrouter.ai/incidents/a80f04f9-7b2a-4094-bd45-e42dd5c2ed8a' });
  });

  it('links on the custom domain, not the datadoghq pageUrl, and tolerates a trailing slash', () => {
    const [i] = parseDatadogConfig(DD_CONFIG, 'https://status.openrouter.ai/');
    expect(i.link).toBe('https://status.openrouter.ai/incidents/2a3d415a-1eed-417f-b269-6e308a7f7990');
  });

  it('takes severity from the latest update\'s component light', () => {
    const [deg] = parseDatadogConfig(withOpen('degraded'), 'https://status.openrouter.ai');
    expect(deg).toMatchObject({ status: 'Identified', open: true, severity: 'degraded' });
    const [out] = parseDatadogConfig(withOpen('major_outage'), 'https://status.openrouter.ai');
    expect(out.severity).toBe('outage');
    const [part] = parseDatadogConfig(withOpen('partial_outage'), 'https://status.openrouter.ai');
    expect(part.severity).toBe('outage');
    const [ok] = parseDatadogConfig(withOpen('operational'), 'https://status.openrouter.ai');
    expect(ok.severity).toBeUndefined();
  });

  it('decides open from the resolved flag, and from the status word when the flag is missing', () => {
    const cfg = JSON.parse(DD_CONFIG);
    delete cfg.incidents[0].resolved;
    cfg.incidents[0].timeline[0].status = 'monitoring';
    const [i] = parseDatadogConfig(JSON.stringify(cfg), 'https://x');
    expect(i.open).toBe(true);
  });

  it('is empty on garbage, on a config with no incidents, and on an incident with nothing in it', () => {
    expect(parseDatadogConfig('<!DOCTYPE html>', 'https://x')).toEqual([]);
    expect(parseDatadogConfig('{}', 'https://x')).toEqual([]);
    expect(parseDatadogConfig(JSON.stringify({ incidents: [{}] }), 'https://x')).toEqual([
      { title: '', status: 'Unknown', updatedAt: '', link: null, open: true },
    ]);
  });
});

describe('datadogComponents', () => {
  it('flattens groups to leaves', () => {
    expect(datadogComponents(DD_CONFIG)).toEqual([
      { name: 'Chat (/api/v1/chat/completions)', status: 'operational' },
      { name: 'Video (/api/v1/videos)', status: 'operational' },
      { name: 'Web & Application Services', status: 'operational' },
    ]);
    expect(datadogComponents('nope')).toEqual([]);
  });
});

describe('targetKind', () => {
  it('accepts the three kinds and defaults the rest to a feed', () => {
    expect(targetKind('http-probe')).toBe('http-probe');
    expect(targetKind('datadog-config')).toBe('datadog-config');
    expect(targetKind('statuspage-feed')).toBe('statuspage-feed');
    expect(targetKind('rss')).toBe('statuspage-feed');
    expect(targetKind(undefined)).toBe('statuspage-feed');
  });
});

describe('pollStatusTarget on a datadog-config (openrouter)', () => {
  beforeEach(() => _resetRobotsCache());
  const or = DEFAULT_STATUS_TARGETS.find((t) => t.id === 'openrouter')!;
  // status.openrouter.ai answers 403 for robots.txt itself — no robots file.
  const mk = (body: string, status = 200) => async (url: string) => url.endsWith('/robots.txt')
    ? { status: 403, text: async () => '<Error><Code>AccessDenied</Code></Error>' }
    : { status, text: async () => body };

  it('is the config.json, not the dead RSS', () => {
    expect(or.kind).toBe('datadog-config');
    expect(or.feed).toBe('https://status.openrouter.ai/config.json');
  });

  it('reads no open incidents as clear', async () => {
    const p = await pollStatusTarget(or, { fetchImpl: mk(DD_CONFIG) });
    expect(p.indicator).toBe('none');
    expect(p.description).toBe('No open incidents');
    expect(p.incidents).toHaveLength(2);
    expect(p.httpStatus).toBe(200);
  });

  it('lights minor on a degraded component and major on an outage', async () => {
    expect((await pollStatusTarget(or, { fetchImpl: mk(withOpen('degraded')) })).indicator).toBe('minor');
    _resetRobotsCache();
    const p = await pollStatusTarget(or, { fetchImpl: mk(withOpen('major_outage')) });
    expect(p.indicator).toBe('major');
    expect(p.description).toBe('Identified: Elevated errors on chat completions');
  });

  it('lights from a component the vendor marked down before writing an incident', async () => {
    const cfg = JSON.parse(DD_CONFIG);
    cfg.components[0].components[1].status = 'partial_outage';
    cfg.components[1].status = 'degraded';
    const p = await pollStatusTarget(or, { fetchImpl: mk(JSON.stringify(cfg)) });
    expect(p.indicator).toBe('major');
    expect(p.description).toBe('partial outage: Video (/api/v1/videos) (+1 more)');
  });

  it('is unknown on the SPA shell and unreachable on the S3 403', async () => {
    const a = await pollStatusTarget(or, { fetchImpl: mk('<!DOCTYPE html><html><title>Status Pages Site</title></html>') });
    expect(a.indicator).toBe('unknown');
    _resetRobotsCache();
    const b = await pollStatusTarget(or, { fetchImpl: mk('<Error><Code>AccessDenied</Code></Error>', 403) });
    expect(b.indicator).toBe('unreachable');
    expect(b.description).toBe('HTTP 403');
  });
});

describe('status target URL validation, body caps, redirects, and ISO history', () => {
  beforeEach(() => _resetRobotsCache());

  it('rejects non-http(s) protocols and private/loopback/link-local/metadata hosts', () => {
    expect(validateStatusTargetUrl('https://status.example.com/feed.xml').url).not.toBeNull();
    expect(validateStatusTargetUrl('http://status.example.com/feed.xml').url).not.toBeNull();
    for (const bad of [
      'not a url',
      'file:///etc/passwd',
      'ftp://example.com/feed',
      'http://localhost/feed',
      'http://sub.localhost/feed',
      'http://127.0.0.1/feed',
      'http://10.0.0.1/feed',
      'http://172.16.0.1/feed',
      'http://192.168.1.1/feed',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/feed',
      'http://[fe80::1]/feed',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:127.0.0.1]/feed',
      'http://metadata.google.internal/computeMetadata/v1/',
    ]) {
      expect(validateStatusTargetUrl(bad).url, bad).toBeNull();
    }

    // resolveStatusTargets drops disallowed custom feeds
    const resolved = resolveStatusTargets(JSON.stringify({
      added: [
        { id: 'bad-imds', name: 'Bad', feed: 'http://169.254.169.254/latest/meta-data/' },
        { id: 'good-custom', name: 'Good', feed: 'https://status.example.org/history.atom' },
      ],
    }));
    expect(resolved.map((t) => t.id)).not.toContain('bad-imds');
    expect(resolved.map((t) => t.id)).toContain('good-custom');
  });

  it('handles malformed or blocked URLs inside pollStatusTarget without throwing or fetching', async () => {
    let called = false;
    const fetchImpl = async () => { called = true; return { status: 200, text: async () => '' }; };
    const bad = await pollStatusTarget(
      { id: 'bad', name: 'Bad', url: 'http://bad', kind: 'statuspage-feed', feed: 'not a url' },
      { fetchImpl },
    );
    expect(bad.indicator).toBe('unreachable');
    expect(bad.httpStatus).toBeNull();
    const privateRes = await pollStatusTarget(
      { id: 'priv', name: 'Priv', url: 'http://127.0.0.1', kind: 'statuspage-feed', feed: 'http://127.0.0.1/feed' },
      { fetchImpl },
    );
    expect(privateRes.indicator).toBe('unreachable');
    expect(called).toBe(false);
  });

  it('passes redirect: manual and caps streaming response bodies at 512 KB', async () => {
    const redirectsSeen: Array<string | undefined> = [];
    let chunksPulled = 0;
    let cancelled = false;
    const target = { id: 'big', name: 'Big', url: 'https://status.big.example', kind: 'statuspage-feed' as const, feed: 'https://status.big.example/feed.xml' };
    const bigStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        if (chunksPulled === 1) {
          controller.enqueue(new TextEncoder().encode('<feed><entry><title>Hi</title><content><strong>Investigating</strong></content></entry></feed>'));
        } else {
          controller.enqueue(new Uint8Array(64 * 1024).fill(32));
        }
      },
      cancel() { cancelled = true; },
    });
    const poll = await pollStatusTarget(target, {
      fetchImpl: async (url, init) => {
        redirectsSeen.push(init?.redirect);
        if (url.endsWith('/robots.txt')) return { status: 404, text: async () => '' };
        return { status: 200, text: async () => { throw new Error('must not call unbounded text()'); }, body: bigStream };
      },
    });
    expect(redirectsSeen).toEqual(['manual', 'manual']);
    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThan(15);
    expect(poll.indicator).toBe('minor');
  });

  it('uses ISO-8601 bounds in getStatusHistory and Promise.allSettled in pollAllStatusTargets', async () => {
    const db = createTestDb();
    try {
      const now = Date.now();
      const oldTs = new Date(now - 3 * 3_600_000).toISOString();
      const recentTs = new Date(now - 10 * 60_000).toISOString();
      recordStatusPoll(db, { targetId: 'anthropic', timestamp: oldTs, indicator: 'none', description: 'old', incidents: [], httpStatus: 200, latencyMs: 10 });
      recordStatusPoll(db, { targetId: 'anthropic', timestamp: recentTs, indicator: 'minor', description: 'recent', incidents: [], httpStatus: 200, latencyMs: 20 });

      const hist = getStatusHistory(db, 'anthropic', 1) as Array<{ timestamp: string; description: string }>;
      expect(hist).toHaveLength(1);
      expect(hist[0].description).toBe('recent');

      const polls = await pollAllStatusTargets(db, {
        fetchImpl: async (url) => {
          if (url.endsWith('/robots.txt')) return { status: 404, text: async () => '' };
          return { status: 503, text: async () => '' };
        },
      });
      expect(polls).toHaveLength(DEFAULT_STATUS_TARGETS.length);
    } finally {
      db.close();
    }
  });
});

describe('isBlockedIpv4 ranges and pollStatusTarget edge paths', () => {
  beforeEach(() => _resetRobotsCache());

  it('blocks private, loopback, zero, link-local, CGNAT, and multicast IPv4 ranges while allowing public boundaries', () => {
    for (const blocked of [
      'http://0.0.0.0/feed',
      'http://10.255.255.1/feed',
      'http://127.0.0.2/feed',
      'http://169.254.0.1/feed',
      'http://172.16.0.1/feed',
      'http://172.31.255.254/feed',
      'http://192.168.0.1/feed',
      'http://100.64.0.1/feed',
      'http://100.127.255.254/feed',
      'http://224.0.0.1/feed',
      'http://255.255.255.255/feed',
      'http://[::ffff:6440:1]/feed',     // 100.64.0.1 CGNAT in IPv6-mapped hex
      'http://[::ffff:7f00:1]/feed',     // 127.0.0.1 in IPv6-mapped hex
      'http://[::]/feed',
    ]) {
      expect(validateStatusTargetUrl(blocked).url, blocked).toBeNull();
    }

    for (const allowed of [
      'http://8.8.8.8/feed',
      'http://1.1.1.1/feed',
      'http://100.63.255.255/feed',
      'http://100.128.0.1/feed',
      'http://172.15.255.255/feed',
      'http://172.32.0.1/feed',
      'http://169.253.254.1/feed',
      'http://192.167.1.1/feed',
      'http://223.255.255.255/feed',
      'http://[::ffff:808:808]/feed',    // 8.8.8.8 in IPv6-mapped hex
    ]) {
      expect(validateStatusTargetUrl(allowed).url, allowed).not.toBeNull();
    }
  });

  it('handles redirect responses (3xx) without following and cancels their body', async () => {
    let feedCancelled = false;
    let probeCancelled = false;
    const feedTarget = DEFAULT_STATUS_TARGETS[0];
    const feedPoll = await pollStatusTarget(feedTarget, {
      fetchImpl: async (url) => {
        if (url.endsWith('/robots.txt')) return { status: 404, text: async () => '' };
        return { status: 302, text: async () => '', body: { cancel: async () => { feedCancelled = true; } } };
      },
    });
    expect(feedPoll.indicator).toBe('unreachable');
    expect(feedPoll.httpStatus).toBe(302);
    expect(feedPoll.description).toBe('HTTP 302');
    expect(feedCancelled).toBe(true);

    _resetRobotsCache();
    const nous = DEFAULT_STATUS_TARGETS.find((t) => t.id === 'nous')!;
    const probePoll = await pollStatusTarget(nous, {
      fetchImpl: async (url) => {
        if (url.endsWith('/robots.txt')) return { status: 404, text: async () => '' };
        return { status: 301, text: async () => '', body: { cancel: async () => { probeCancelled = true; } } };
      },
    });
    expect(probePoll.indicator).toBe('major');
    expect(probePoll.httpStatus).toBe(301);
    expect(probeCancelled).toBe(true);
  });

  it('reports timeout on AbortError and stringifies non-Error rejections', async () => {
    const target = DEFAULT_STATUS_TARGETS[0];
    const now = new Date('2026-10-01T00:00:00.000Z');
    const aborted = await pollStatusTarget(target, {
      timeoutMs: 250,
      now,
      fetchImpl: async (url) => {
        if (url.endsWith('/robots.txt')) return { status: 404, text: async () => '' };
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      },
    });
    expect(aborted.indicator).toBe('unreachable');
    expect(aborted.description).toBe('timeout after 250ms');
    expect(aborted.timestamp).toBe('2026-10-01T00:00:00.000Z');
    expect(aborted.httpStatus).toBeNull();

    _resetRobotsCache();
    const nonError = await pollStatusTarget(target, {
      fetchImpl: async (url) => {
        if (url.endsWith('/robots.txt')) return { status: 404, text: async () => '' };
        throw 'socket hang up';
      },
    });
    expect(nonError.indicator).toBe('unreachable');
    expect(nonError.description).toBe('socket hang up');
  });

  it('covers http-probe model shapes (models key, array, singular, non-JSON), custom expect, and slow probes', async () => {
    const nous = DEFAULT_STATUS_TARGETS.find((t) => t.id === 'nous')!;
    const mkProbe = (status: number, body: string) => async (url: string) =>
      url.endsWith('/robots.txt') ? { status: 404, text: async () => '' } : { status, text: async () => body };

    const single = await pollStatusTarget(nous, { fetchImpl: mkProbe(200, JSON.stringify({ models: [{ id: 'only' }] })) });
    expect(single.indicator).toBe('none');
    expect(single.description).toContain('1 model listed');

    _resetRobotsCache();
    const arr = await pollStatusTarget(nous, { fetchImpl: mkProbe(200, JSON.stringify([{ id: 'a' }, { id: 'b' }])) });
    expect(arr.indicator).toBe('none');
    expect(arr.description).toContain('2 models listed');

    _resetRobotsCache();
    const plain = await pollStatusTarget(
      { ...nous, expect: [200, 204] },
      { fetchImpl: mkProbe(204, 'ok') },
    );
    expect(plain.indicator).toBe('none');
    expect(plain.description).not.toContain('listed');

    // Slow probe (> PROBE_SLOW_MS) becomes minor with 'slow' marker
    _resetRobotsCache();
    const origNow = Date.now;
    let fakeNow = 90_000;
    Date.now = () => fakeNow;
    try {
      const slow = await pollStatusTarget(nous, {
        fetchImpl: async (url) => {
          if (url.endsWith('/robots.txt')) return { status: 404, text: async () => '' };
          fakeNow += 6_000;
          return { status: 200, text: async () => JSON.stringify({ data: [{ id: 'a' }] }) };
        },
      });
      expect(slow.indicator).toBe('minor');
      expect(slow.description).toContain('slow');
    } finally {
      Date.now = origNow;
    }
  });

  it('covers degraded-only Datadog component alert and operational/outage RSS feed polls', async () => {
    const or = DEFAULT_STATUS_TARGETS.find((t) => t.id === 'openrouter')!;
    const cfg = JSON.parse(DD_CONFIG);
    cfg.components[1].status = 'degraded';
    const deg = await pollStatusTarget(or, {
      fetchImpl: async (url) =>
        url.endsWith('/robots.txt') ? { status: 403, text: async () => '' } : { status: 200, text: async () => JSON.stringify(cfg) },
    });
    expect(deg.indicator).toBe('minor');
    expect(deg.description).toBe('degraded: Web & Application Services');

    _resetRobotsCache();
    const xai = DEFAULT_STATUS_TARGETS.find((t) => t.id === 'x-ai')!;
    const outage = await pollStatusTarget(xai, {
      fetchImpl: async (url) =>
        url.endsWith('/robots.txt') ? { status: 404, text: async () => '' } : { status: 200, text: async () => XAI_FEED },
    });
    expect(outage.indicator).toBe('major');
    expect(outage.description).toBe('Active: [Grok (Web)] Models outage');
  });

  it('parses Google Cloud Service Health incidents filtered to Gemini / Vertex AI', async () => {
    const sample = JSON.stringify([
      {
        id: 'inc-bq',
        external_desc: 'BigQuery query delays in us-central1',
        begin: '2026-12-24T01:00:00Z',
        modified: '2026-12-24T01:30:00Z',
        severity: 'high',
        status_impact: 'SERVICE_OUTAGE',
        affected_products: [{ title: 'Google BigQuery' }],
        uri: 'incidents/inc-bq',
      },
      {
        id: 'inc-gem-open',
        external_desc: 'Vertex AI Gemini API elevated error rates',
        begin: '2026-12-24T02:00:00Z',
        modified: '2026-12-24T02:15:00Z',
        severity: 'high',
        status_impact: 'SERVICE_OUTAGE',
        most_recent_update: { status: 'SERVICE_OUTAGE', when: '2026-12-24T02:15:00Z' },
        affected_products: [{ title: 'Vertex Gemini API' }],
        uri: 'incidents/inc-gem-open',
      },
      {
        id: 'inc-gem-closed',
        external_desc: 'Gemini API latency spike',
        begin: '2026-12-23T10:00:00Z',
        end: '2026-12-23T11:00:00Z',
        modified: '2026-12-23T11:05:00Z',
        severity: 'medium',
        status_impact: 'SERVICE_DISRUPTION',
        most_recent_update: { status: 'AVAILABLE', when: '2026-12-23T11:05:00Z' },
        affected_products: [{ title: 'Google Cloud Support' }],
        uri: 'incidents/inc-gem-closed',
      },
    ]);

    const parsed = parseGoogleCloudIncidents(sample, 'https://status.cloud.google.com');
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      title: 'Vertex AI Gemini API elevated error rates',
      status: 'Service outage',
      severity: 'outage',
      open: true,
      link: 'https://status.cloud.google.com/incidents/inc-gem-open',
    });
    expect(parsed[1]).toMatchObject({
      title: 'Gemini API latency spike',
      status: 'Resolved',
      severity: 'degraded',
      open: false,
    });
    expect(parseGoogleCloudIncidents('not json', 'https://status.cloud.google.com')).toEqual([]);
    expect(targetKind('google-cloud-incidents')).toBe('google-cloud-incidents');

    const google = DEFAULT_STATUS_TARGETS.find((t) => t.id === 'google')!;
    const poll = await pollStatusTarget(google, {
      fetchImpl: async (url) =>
        url.endsWith('/robots.txt')
          ? { status: 200, text: async () => 'User-agent: *\nDisallow:\n' }
          : { status: 200, text: async () => sample },
    });
    expect(poll.indicator).toBe('major');
    expect(poll.description).toContain('Vertex AI Gemini API elevated error rates');

    _resetRobotsCache();
    const bad = await pollStatusTarget(google, {
      fetchImpl: async (url) =>
        url.endsWith('/robots.txt')
          ? { status: 200, text: async () => 'User-agent: *\nDisallow:\n' }
          : { status: 200, text: async () => '<html>oops</html>' },
    });
    expect(bad.indicator).toBe('unknown');
  });
});
