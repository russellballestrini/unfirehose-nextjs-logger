import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { ROOT } from './workspaces.ts';
import { loadCoverage } from './coverage.ts';

/**
 * The reports themselves run.
 *
 * Their bodies used to execute on import, so nothing could call one without
 * printing to a terminal and exiting — which is why the tools that measure
 * this repo were the least measured code in it. Each now has a `main`, and
 * these call it.
 *
 * The assertion is the JSON each writes, not the terminal output: the shape
 * of that file is what a later run reads back, and what the Makefile's
 * `report` target leaves behind.
 */

/**
 * Half of these read what a coverage run left on disk: the CRAP score is
 * complexity weighed by how much of each function ran, and the coverage
 * report is that measurement summed. A fresh clone has none, so on one they
 * cannot pass and have nothing to say — they skip, and say why in their
 * name. CI runs them for real: the GitHub workflow downloads the coverage
 * the core, ui and web jobs measured and sets UNFIREHOSE_REQUIRE_COVERAGE=1,
 * under which a missing measurement fails here instead of skipping, so a
 * broken hand-off cannot turn into a quietly green suite. GitLab's
 * `make quality-gate` measures every workspace before this one runs.
 */
const measured = loadCoverage().found.length > 0;
const required = process.env.UNFIREHOSE_REQUIRE_COVERAGE === '1';
const NO_COVERAGE = 'skipped: no coverage on disk, run `make coverage` first';
const withCoverage = (title: string, fn: () => unknown, timeout?: number) =>
  measured || required ? it(title, fn, timeout) : it.skip(`${title} (${NO_COVERAGE})`, fn, timeout);

/**
 * What a report call does is fixed; how long it takes is not. Each walks
 * and parses every source file in the repo: 4 to 8 s on an idle four-core
 * box, and 130 s for report-cc, 95 s for report-dupes with the suites run
 * at once beside 24 busy processes on two cores (2026-10-23) — the same
 * 50 to 120 s that failed `make test` on a busy box the day before, against
 * this config's 60 s. Every test that runs a whole report gets a deadline
 * sized for that box, with room to spare; one that hangs still fails.
 */
const REPORT_DEADLINE_MS = 300_000;
if (!measured && !required) console.warn(`reports.test.ts: coverage-reading tests ${NO_COVERAGE}`);

it.runIf(required)('finds the coverage CI promised it', () => {
  expect(measured, 'UNFIREHOSE_REQUIRE_COVERAGE=1 but no workspace has coverage/coverage-final.json').toBe(true);
});

let out: string;
const quiet = { log: console.log, error: console.error };

beforeAll(() => {
  out = fs.mkdtempSync(path.join(os.tmpdir(), 'unfirehose-reports-'));
  console.log = vi.fn();
  console.error = vi.fn();
});

afterAll(() => {
  console.log = quiet.log;
  console.error = quiet.error;
  fs.rmSync(out, { recursive: true, force: true });
});

const jsonAt = (name: string) => path.relative(ROOT, path.join(out, name));
const read = (name: string) => JSON.parse(fs.readFileSync(path.join(out, name), 'utf8'));

describe('report-cc', () => {
  it('writes every function it scored, worst first', async () => {
    const { main } = await import('./report-cc.ts');
    main(['--json', jsonAt('cc.json'), '--top', '5']);

    const report = read('cc.json');
    expect(report.functions.length).toBeGreaterThan(100);
    expect(report.bands.simple).toBeGreaterThan(0);
    for (let i = 1; i < 50; i += 1) {
      expect(report.functions[i - 1].complexity).toBeGreaterThanOrEqual(report.functions[i].complexity);
    }
  }, REPORT_DEADLINE_MS);

  it('narrows to one workspace when asked', async () => {
    const { main } = await import('./report-cc.ts');
    main(['--json', jsonAt('cc-core.json'), '--dir', 'packages/core']);
    for (const fn of read('cc-core.json').functions) {
      expect(fn.path.startsWith('packages/core')).toBe(true);
    }
  }, REPORT_DEADLINE_MS);
});

describe('report-dupes', () => {
  it('writes the clones and what they cost', async () => {
    const { main } = await import('./report-dupes.ts');
    main(['--json', jsonAt('dupes.json'), '--min', '120']);

    const report = read('dupes.json');
    expect(report.minTokens).toBe(120);
    expect(typeof report.redundantTokens).toBe('number');
    for (const clone of report.clones) {
      expect(clone.instances.length).toBeGreaterThan(1);
      expect(clone.tokens).toBeGreaterThanOrEqual(120);
    }
  }, REPORT_DEADLINE_MS);
});

describe('report-orphans', () => {
  it('writes what nothing reaches', async () => {
    const { main } = await import('./report-orphans.ts');
    main(['--json', jsonAt('orphans.json')]);

    const report = read('orphans.json');
    expect(report.files).toBeGreaterThan(100);
    expect(Array.isArray(report.orphaned)).toBe(true);
    expect(Array.isArray(report.deadFunctions)).toBe(true);
    // The repo is clean today, and this is the assertion that says so —
    // a future orphan fails here rather than waiting to be noticed.
    expect(report.orphaned).toEqual([]);
    expect(report.deadFunctions).toEqual([]);
  }, REPORT_DEADLINE_MS);
});

function createCrapFixture(baseDir: string) {
  const fixtureRoot = path.join(baseDir, 'crap-fixture');
  const pkgDir = path.join(fixtureRoot, 'pkg');
  const covDir = path.join(pkgDir, 'coverage');
  fs.mkdirSync(covDir, { recursive: true });
  const srcFile = path.join(pkgDir, 'sample.ts');
  fs.writeFileSync(srcFile, [
    'export function covered(x: number): number {',
    '  if (x > 10) return x * 2;',
    '  if (x > 0) return x + 1;',
    '  return 0;',
    '}',
    '',
    'export function partial(a: boolean, b: boolean, c: boolean): number {',
    '  let n = 0;',
    '  if (a) n += 1;',
    '  if (b) n += 2;',
    '  if (c) n += 4;',
    '  return n;',
    '}',
    '',
    'export function uncovered(x: number): string {',
    '  if (x === 1) return "a";',
    '  if (x === 2) return "b";',
    '  if (x === 3) return "c";',
    '  if (x === 4) return "d";',
    '  return "other";',
    '}',
  ].join('\n'));
  const covFile = path.join(covDir, 'coverage-final.json');
  fs.writeFileSync(covFile, JSON.stringify({
    [srcFile]: {
      path: srcFile,
      statementMap: {
        '0': { start: { line: 2 }, end: { line: 2 } },
        '1': { start: { line: 3 }, end: { line: 3 } },
        '2': { start: { line: 4 }, end: { line: 4 } },
        '3': { start: { line: 8 }, end: { line: 8 } },
        '4': { start: { line: 9 }, end: { line: 9 } },
        '5': { start: { line: 10 }, end: { line: 10 } },
        '6': { start: { line: 11 }, end: { line: 11 } },
        '7': { start: { line: 12 }, end: { line: 12 } },
        '8': { start: { line: 16 }, end: { line: 16 } },
        '9': { start: { line: 17 }, end: { line: 17 } },
        '10': { start: { line: 18 }, end: { line: 18 } },
        '11': { start: { line: 19 }, end: { line: 19 } },
        '12': { start: { line: 20 }, end: { line: 20 } },
      },
      s: {
        '0': 2, '1': 2, '2': 1,
        '3': 1, '4': 1, '5': 0, '6': 0, '7': 1,
        '8': 0, '9': 0, '10': 0, '11': 0, '12': 0,
      },
      branchMap: {},
      b: {},
      fnMap: {},
      f: {},
    },
  }));
  const tSrc = new Date('2026-10-01T00:00:00Z');
  const tCov = new Date('2026-10-01T00:05:00Z');
  fs.utimesSync(srcFile, tSrc, tSrc);
  fs.utimesSync(covFile, tCov, tCov);
  return {
    root: fixtureRoot,
    srcFile,
    covFile,
    workspaces: [{ name: 'fixture-pkg', dir: 'pkg', src: ['.'], tested: true }],
  };
}

describe('report-crap', () => {
  it('scores every function in a self-contained fixture and writes them worst first', async () => {
    const fixture = createCrapFixture(out);
    const { main } = await import('./report-crap.ts');
    main(['--json', jsonAt('crap.json')], { root: fixture.root, workspaces: fixture.workspaces });
    const r = read('crap.json');
    expect(r.functions.map((f: { name: string }) => f.name)).toEqual(['uncovered', 'partial', 'covered']);
    const craps = r.functions.map((f: { crap: number }) => f.crap);
    expect([...craps].sort((a: number, b: number) => b - a)).toEqual(craps);
    expect(r.stale).toEqual([]);
  });

  it('scores a fully covered function at exactly its complexity', () => {
    const r = read('crap.json');
    const covered = r.functions.filter((f: { coverage: number }) => f.coverage === 1);
    expect(covered).toHaveLength(1);
    expect(covered[0].crap).toBe(covered[0].complexity);
  });

  it('never scores a function below its own complexity', () => {
    const r = read('crap.json');
    for (const f of r.functions) expect(f.crap).toBeGreaterThanOrEqual(f.complexity);
  });

  it('carries the threshold it judged by, and counts what failed it', () => {
    const r = read('crap.json');
    expect(typeof r.threshold).toBe('number');
    expect(r.over).toBe(r.functions.filter((f: { crap: number }) => f.crap > r.threshold).length);
  });

  it('reports a total that is the sum of what it wrote', () => {
    const r = read('crap.json');
    const sum = r.functions.reduce((a: number, f: { crap: number }) => a + f.crap, 0);
    expect(r.total).toBeCloseTo(sum, 6);
  });

  it('honours a threshold given on the command line without reading live repo coverage', async () => {
    const fixture = createCrapFixture(out);
    const { main } = await import('./report-crap.ts');
    main(['--threshold', '10', '--json', jsonAt('crap-low.json')], { root: fixture.root, workspaces: fixture.workspaces });
    expect(read('crap-low.json').threshold).toBe(10);
    expect(read('crap-low.json').over).toBe(1);

    main(['--threshold', '50', '--json', jsonAt('crap-high.json')], { root: fixture.root, workspaces: fixture.workspaces });
    expect(read('crap-high.json').threshold).toBe(50);
    expect(read('crap-high.json').over).toBe(0);
  });

  it('warns when coverage-final.json is older than the newest source file it scores', async () => {
    const fixture = createCrapFixture(out);
    const { main } = await import('./report-crap.ts');
    const errSpy = vi.mocked(console.error);
    errSpy.mockClear();

    // Fresh coverage: no staleness warning.
    main(['--json', jsonAt('crap-fresh.json')], { root: fixture.root, workspaces: fixture.workspaces });
    expect(errSpy.mock.calls.flat().join('\n')).not.toMatch(/stale coverage/i);
    expect(read('crap-fresh.json').stale).toEqual([]);

    // Touch source newer than coverage-final.json: emits clear staleness warning.
    const newer = new Date('2026-10-01T01:00:00Z');
    fs.utimesSync(fixture.srcFile, newer, newer);
    errSpy.mockClear();
    main(['--json', jsonAt('crap-stale.json')], { root: fixture.root, workspaces: fixture.workspaces });
    const stderr = errSpy.mock.calls.flat().join('\n');
    expect(stderr).toMatch(/stale coverage/i);
    expect(stderr).toContain('pkg/sample.ts');
    expect(read('crap-stale.json').stale).toEqual([{ workspace: 'pkg', newestFile: 'pkg/sample.ts' }]);
  });

  it('refuses a budget when a workspace was not measured', async () => {
    const fixture = createCrapFixture(out);
    const { main } = await import('./report-crap.ts');
    const withMissing = [
      ...fixture.workspaces,
      { name: 'missing-pkg', dir: 'missing', src: ['.'], tested: true },
    ];
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    expect(() => main(['--budget', '999999'], { root: fixture.root, workspaces: withMissing })).toThrow('exit');
    // Without a budget it warns and carries on, since a partial number is
    // still worth reading when nothing depends on it.
    exit.mockClear();
    expect(() => main([], { root: fixture.root, workspaces: withMissing })).not.toThrow();
    expect(exit).not.toHaveBeenCalled();
    exit.mockRestore();
  });

  it('refuses rather than reporting zeros when there is no coverage', async () => {
    // A report of 0% coverage and a report of no measurement look identical
    // afterwards, and only one of them means anything.
    const { main } = await import('./report-crap.ts');
    const { loadCoverage } = await import('./coverage.ts');
    const spy = vi.spyOn(await import('./coverage.ts'), 'loadCoverage')
      .mockReturnValue({ found: [], missing: [], files: new Map(), mtimes: new Map() } as ReturnType<typeof loadCoverage>);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    expect(() => main([])).toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    spy.mockRestore();
    exit.mockRestore();
  });
});

describe('report-coverage', () => {
  withCoverage('writes covered-of-total per workspace, not a percentage', async () => {
    // A percentage cannot be added up. Keeping both numbers is what lets
    // the overall figure be recomputed rather than averaged — averaging
    // workspace percentages weights a 40-file package the same as a 400.
    const { main } = await import('./report-coverage.ts');
    main(['--json', jsonAt('coverage.json')]);
    const r = read('coverage.json');
    expect(r.workspaces.length).toBeGreaterThan(0);
    for (const w of r.workspaces) {
      for (const metric of ['statements', 'branches', 'functions'] as const) {
        expect(w[metric].covered).toBeLessThanOrEqual(w[metric].total);
        expect(w[metric].covered).toBeGreaterThanOrEqual(0);
      }
    }
  }, REPORT_DEADLINE_MS);

  withCoverage('reports an overall figure that is the sum of the parts', async () => {
    const r = read('coverage.json');
    for (const metric of ['statements', 'branches', 'functions'] as const) {
      const summed = r.workspaces.reduce(
        (a: number, w: Record<string, { total: number }>) => a + w[metric].total, 0);
      expect(r.overall[metric].total).toBe(summed);
    }
  });

  withCoverage('lists the files it measured', async () => {
    const r = read('coverage.json');
    expect(r.files.length).toBeGreaterThan(100);
    expect(r.files[0]).toHaveProperty('path');
  });

  it('refuses rather than reporting zeros when there is no coverage', async () => {
    const { main } = await import('./report-coverage.ts');
    const { loadCoverage } = await import('./coverage.ts');
    const spy = vi.spyOn(await import('./coverage.ts'), 'loadCoverage')
      .mockReturnValue({ found: [], files: new Map() } as ReturnType<typeof loadCoverage>);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    expect(() => main([])).toThrow('exit');
    spy.mockRestore();
    exit.mockRestore();
  }, REPORT_DEADLINE_MS);
});

/**
 * The budgets, which are the only part of these reports CI reads.
 *
 * A report that prints a number nobody checks is a report. A budget that
 * cannot fail is worse than none, because it looks like a gate — which is
 * exactly what our coverage thresholds had become, sitting at 5% functions
 * while the real number climbed to seventy.
 */
describe('budgets', () => {
  const run = (script: string, args: string[]) => {
    const res = spawnSync('npx', ['tsx', `scripts/quality/${script}`, ...args], {
      cwd: ROOT, encoding: 'utf-8', timeout: REPORT_DEADLINE_MS - 30_000,
    });
    return { code: res.status, out: (res.stdout ?? '') + (res.stderr ?? '') };
  };

  // Checked in-process against our own fixture so neither stale coverage on
  // disk nor parallel workspace coverage runs can flake or mask a regression.
  it('fails the build when crap is over its budget', async () => {
    const fixture = createCrapFixture(out);
    const { main } = await import('./report-crap.ts');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    expect(() => main(['--budget', '1'], { root: fixture.root, workspaces: fixture.workspaces })).toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    exit.mockRestore();
  });

  it('passes, and says so, when crap is under it', async () => {
    const fixture = createCrapFixture(out);
    const { main } = await import('./report-crap.ts');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    expect(() => main(['--budget', '1000'], { root: fixture.root, workspaces: fixture.workspaces })).not.toThrow();
    expect(exit).not.toHaveBeenCalled();
    exit.mockRestore();
  });

  it('fails the build when duplication is over its budget', () => {
    const r = run('report-dupes.ts', ['--budget', '1']);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/redundant tokens \d+ is over the budget/);
  }, REPORT_DEADLINE_MS);

  it('says nothing about budgets when none was asked for', () => {
    // The reports are read by people too, and a number with no budget
    // beside it should not imply one.
    const r = run('report-dupes.ts', []);
    expect(r.code).toBe(0);
    expect(r.out).not.toMatch(/budget/);
  }, REPORT_DEADLINE_MS);
});
