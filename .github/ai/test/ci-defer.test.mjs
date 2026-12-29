// A reviewer whose CI is still running gives the runner back and starts when the CI workflow has finished.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ciStillRunning, waitedTooLong } from '../lib/ci.mjs';
import { issueOfCiRun, eventAfterCi } from '../lib/route.mjs';
import { planFinish } from '../lib/finish.mjs';
import { renderStatus } from '../lib/status.mjs';
import { initAiBlock, readState, writeState } from '../lib/issue-body.mjs';

const cliPath = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const check = (status, conclusion = null) => ({ id: 5, name: 'Suite', status, conclusion, app: { slug: 'github-actions' } });
const QUEUED = check('queued');
const SUCCESS = check('completed', 'success');

const ciRun = (run = {}, payload = {}) => ({
  action: 'completed', repository: { full_name: 'o/r' }, sender: { login: 'me' },
  workflow_run: { event: 'pull_request', head_branch: 'ai/issue-7', head_repository: { full_name: 'o/r' }, ...run }, ...payload,
});

test('only finished runs of pull requests on issue branches of this repository count', () => {
  assert.equal(issueOfCiRun(ciRun()), 7);
  for (const run of [
    { event: 'push' }, { head_branch: 'main' }, { head_branch: 'ai/issue-7x' }, { head_branch: 'x/ai/issue-7' },
    { head_repository: { full_name: 'fork/r' } }, { head_repository: null },
  ]) assert.equal(issueOfCiRun(ciRun(run)), null, JSON.stringify(run));
  assert.equal(issueOfCiRun(ciRun({}, { action: 'requested' })), null);
  assert.equal(issueOfCiRun({}), null);
});

test('CI continues only an open issue that waits with the label of its phase', () => {
  const issue = { labels: ['ai-development', 'ai:review'], state: { waitingForCi: 'review' }, open: true };
  const event = eventAfterCi(ciRun(), 7, issue);
  assert.equal(event.label.name, 'ai:review');
  assert.equal(event.issue.number, 7);
  assert.equal(event.sender.login, 'me');
  for (const change of [{ state: {} }, { state: null }, { open: false }, { labels: ['ai:develop'] }]) {
    assert.equal(eventAfterCi(ciRun(), 7, { ...issue, ...change }), null, JSON.stringify(change));
  }
});

function probe(...answers) {
  let t = 0; let i = 0;
  return ciStillRunning(['Suite'], {
    fetchRuns: () => { const a = answers[Math.min(i++, answers.length - 1)]; if (a instanceof Error) throw a; return a; },
    sleep: async (ms) => { t += ms; }, now: () => t,
  }).then((running) => ({ running, t }));
}

test('running CI is recognized; a check that never appears or an error is left to the run action', async () => {
  assert.deepEqual(await probe([QUEUED]), { running: true, t: 0 });
  assert.deepEqual(await probe([SUCCESS]), { running: false, t: 0 });
  assert.deepEqual(await probe([check('completed', 'cancelled')]), { running: false, t: 0 });
  assert.deepEqual(await probe([], [QUEUED]), { running: true, t: 10_000 });
  assert.deepEqual(await probe([]), { running: false, t: 120_000 });
  assert.deepEqual(await probe(new Error('x')), { running: false, t: 0 });
});

test('the end of a phase clears the mark, the status shows it', () => {
  const state = { phase: 'review', iteration: 1, resume: null, waitingForCi: 'review', waitingSince: 'x' };
  for (const result of [{ ok: true, status: 'approved' }, { ok: false, error: 'x' }]) {
    const { state: next } = planFinish(state, 'review', result);
    assert.ok(!('waitingForCi' in next) && !('waitingSince' in next));
  }
  assert.match(renderStatus({ state, branch: 'b', pr: 1 }), /Reviewer \(waiting for CI\)/);
  assert.doesNotMatch(renderStatus({ state: { ...state, phase: 'develop' }, branch: 'b', pr: 1 }), /waiting for CI/);
});

// Runs `route` with a fake gh that keeps the issue in a file. `checks`: answers for the check runs, one per call.
function cli({ event, eventName, checks, waiting, since = new Date().toISOString(), labels = ['ai:review'], ciChecks = 'Suite', permission = 'write', onSecondCheck = '', again = false }) {
  const dir = mkdtempSync(join(tmpdir(), 'ai-defer-'));
  try {
    const file = (f) => join(dir, f);
    const text = (f) => (existsSync(file(f)) ? readFileSync(file(f), 'utf8') : '');
    const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('-c', 'user.name=x', '-c', 'user.email=x@example.test', 'commit', '-q', '--allow-empty', '-m', 'x');
    const sha = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/remotes/origin/ai/issue-7', sha);
    const state = { phase: 'review', iteration: 2, resume: null, next: 9 };
    const body = (s) => writeState(initAiBlock('Text', 'ai/issue-7'), s);
    writeFileSync(file('body.md'), body(waiting ? { ...state, waitingForCi: waiting, waitingSince: since } : state));
    writeFileSync(file('unmarked.md'), body(state));
    checks.forEach((c, i) => writeFileSync(file(`check${i + 1}`), JSON.stringify(c)));
    writeFileSync(file('event.json'), JSON.stringify(event));
    writeFileSync(file('gh'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2).join(' ');
const at = (f) => '${dir}/' + f;
fs.appendFileSync(at('log'), process.env.GH_TOKEN + ' ' + args + '\\n');
if (args.includes('/permission')) console.log(${JSON.stringify(permission)});
else if (args.includes('check-runs')) {
  const n = (fs.existsSync(at('n')) ? Number(fs.readFileSync(at('n'))) : 0) + 1;
  fs.writeFileSync(at('n'), String(n));
  if (n === 2 && ${JSON.stringify(onSecondCheck)}) fs.copyFileSync(at(${JSON.stringify(onSecondCheck)}), at('body.md'));
  console.log(fs.readFileSync(at('check' + Math.min(n, ${checks.length})), 'utf8'));
} else if (args.startsWith('issue list')) console.log(args.includes('--label ' + ${JSON.stringify(labels[0])}) ? '[{"number":7}]' : '[]');
else if (args.startsWith('api user')) console.log('bot');
else if (args.startsWith('issue comment')) fs.appendFileSync(at('log'), 'COMMENT ' + fs.readFileSync(0, 'utf8') + '\\n');
else if (args.startsWith('issue view')) {
  console.log(JSON.stringify({ body: fs.readFileSync(at('body.md'), 'utf8'), labels: ${JSON.stringify(labels.map((name) => ({ name })))}, state: 'OPEN', author: { login: 'me' } }));
} else if (args.startsWith('issue edit') && args.includes('--body-file')) fs.writeFileSync(at('body.md'), fs.readFileSync(0, 'utf8'));
`, { mode: 0o755 });
    const env = {
      ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_REPOSITORY: 'o/r',
      GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: file('event.json'), GITHUB_OUTPUT: file('out'), GITHUB_ENV: file('env'),
      GH_TOKEN: 'pat', CI_TOKEN: 'wf', AI_CI_CHECKS: ciChecks, AI_EVENT_NAME: '', AI_EVENT_PATH: '',
    };
    const route = (extra) => {
      rmSync(file('out'), { force: true });
      const r = spawnSync(process.execPath, [cliPath, 'route'], { cwd: dir, encoding: 'utf8', env: { ...env, ...extra } });
      assert.equal(r.status, 0, r.stderr);
      return Object.fromEntries(text('out').trim().split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2)));
    };
    const first = route({});
    // The run action routes again: without ci_checks, with the environment the route action left behind.
    const jobEnv = Object.fromEntries(text('env').trim().split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
    const second = again ? route({ ...jobEnv, AI_CI_CHECKS: '' }) : null;
    return { ...first, second, state: readState(text('body.md')), body: text('body.md'), log: text('log'), sha };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const labeled = (name = 'ai:review') => ({
  eventName: 'issues', event: { action: 'labeled', label: { name }, issue: { number: 7, labels: [{ name }] }, sender: { login: 'me' } },
});
const finished = { eventName: 'workflow_run', event: ciRun() };

test('cli: while CI runs no agent starts, and the issue remembers the phase', () => {
  const r = cli({ ...labeled(), checks: [QUEUED] });
  assert.equal(r.run, 'false');
  const { waitingSince, ...state } = r.state;
  assert.deepEqual(state, { phase: 'review', iteration: 2, resume: null, next: 9, waitingForCi: 'review' });
  assert.ok(Date.now() - Date.parse(waitingSince) < 60_000);
  assert.match(r.body, /Reviewer \(waiting for CI\)/);
  assert.match(r.log, new RegExp(`^wf api .*commits/${r.sha}/check-runs`, 'm'));
  assert.doesNotMatch(r.log, /--(add|remove)-label/);
});

test('cli: with results, or without a usable one, the phase starts at once', () => {
  for (const c of [SUCCESS, check('completed', 'failure'), check('completed', 'cancelled')]) {
    const r = cli({ ...labeled(), checks: [c] });
    assert.equal(r.run, 'true');
    assert.equal(r.state.waitingForCi, undefined);
    assert.doesNotMatch(r.log, /issue edit/);
  }
});

test('cli: the end of CI starts the waiting phase, also for the later steps of the job', () => {
  for (const c of [SUCCESS, check('completed', 'cancelled')]) {
    const r = cli({ ...finished, checks: [c], waiting: 'review', again: true });
    for (const step of [r, r.second]) {
      assert.deepEqual([step.run, step.action, step.phase, step.issue, step.branch], ['true', 'run', 'review', '7', 'ai/issue-7']);
    }
    assert.equal(r.state.waitingForCi, undefined);
    assert.equal(r.state.next, 9);
  }
});

test('cli: the end of CI starts nothing if no phase waits, a newer commit is being tested, or the sender has no rights', () => {
  assert.equal(cli({ ...finished, checks: [SUCCESS] }).run, 'false');
  assert.equal(cli({ ...finished, checks: [SUCCESS], waiting: 'review', labels: ['ai:develop'] }).run, 'false');
  const newer = cli({ ...finished, checks: [QUEUED], waiting: 'review' });
  assert.equal(newer.run, 'false');
  assert.equal(newer.state.waitingForCi, 'review');
  const stranger = cli({ ...finished, checks: [SUCCESS], waiting: 'review', permission: 'read' });
  assert.equal(stranger.run, 'false');
  assert.equal(stranger.state.waitingForCi, 'review');
});

test('cli: CI that finishes while the mark is being set starts the phase exactly once', () => {
  const own = cli({ ...labeled(), checks: [QUEUED, SUCCESS] });
  assert.equal(own.run, 'true');
  assert.equal(own.state.waitingForCi, undefined);
  // The job for the end of CI was faster and has taken the mark.
  assert.equal(cli({ ...labeled(), checks: [QUEUED, SUCCESS], onSecondCheck: 'unmarked.md' }).run, 'false');
});

const hourly = { eventName: 'schedule', event: { schedule: '23 * * * *', repository: { full_name: 'o/r' } } };
const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString();

test('waiting ends after four hours; without a start time it never does', () => {
  assert.equal(waitedTooLong(hoursAgo(3.9), Date.now()), false);
  assert.equal(waitedTooLong(hoursAgo(4.1), Date.now()), true);
  assert.equal(waitedTooLong(undefined, Date.now()), false);
});

test('cli: the hourly check starts a phase whose CI has ended, also for the later steps of the job', () => {
  for (const [phase, checks] of [['review', [SUCCESS]], ['security', [check('completed', 'cancelled')]]]) {
    const r = cli({ ...hourly, checks, waiting: phase, labels: [`ai:${phase}`], since: hoursAgo(9), again: true });
    for (const step of [r, r.second]) assert.deepEqual([step.run, step.phase, step.issue], ['true', phase, '7']);
    assert.equal(r.state.waitingForCi, undefined);
    assert.match(r.log, /collaborators\/bot\/permission/);
    assert.doesNotMatch(r.log, /COMMENT|-label ai:failed/);
  }
});

test('cli: the hourly check leaves running CI alone until the limit, then the issue fails with a reason', () => {
  const early = cli({ ...hourly, checks: [QUEUED], waiting: 'review', since: hoursAgo(3) });
  assert.equal(early.run, 'false');
  assert.equal(early.state.waitingForCi, 'review');
  assert.doesNotMatch(early.log, /issue edit|COMMENT/);
  const late = cli({ ...hourly, checks: [QUEUED], waiting: 'review', since: hoursAgo(5) });
  assert.equal(late.run, 'false');
  assert.deepEqual(late.state, { phase: 'failed', iteration: 2, resume: null, next: 9 });
  assert.match(late.log, /COMMENT <!-- ai-agent -->[\s\S]*not finished after 4 hours \(Suite\)/);
  assert.match(late.log, /--remove-label ai:review[\s\S]*--add-label ai:failed/);
});

test('cli: the hourly check ignores issues that do not wait and does nothing without ci_checks', () => {
  assert.equal(cli({ ...hourly, checks: [SUCCESS] }).run, 'false');
  const off = cli({ ...hourly, checks: [SUCCESS], waiting: 'review', ciChecks: '' });
  assert.equal(off.run, 'false');
  assert.equal(off.log, '');
});

test('cli: without ci_checks and for other phases nothing changes', () => {
  for (const c of [{ ...labeled(), ciChecks: '' }, labeled('ai:develop'), labeled('ai:test')]) {
    const r = cli({ ...c, checks: [QUEUED] });
    assert.equal(r.run, 'true');
    assert.doesNotMatch(r.log, /check-runs|issue/);
  }
});
