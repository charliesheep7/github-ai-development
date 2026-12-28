import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateChecks, waitForChecks, logExcerpt, ciPrompt } from '../lib/ci.mjs';
import { buildPrompt } from '../lib/prompt.mjs';

const app = { slug: 'github-actions' };
const run = (o) => ({ id: 1, name: 'Suite', status: 'completed', conclusion: 'success', html_url: 'u', app, ...o });
const stateOf = (...runs) => evaluateChecks(['Suite'], runs).state;

test('success and failure are results, everything unclear is not', () => {
  assert.equal(evaluateChecks(['Suite'], [run()]).results[0].result, 'success');
  for (const conclusion of ['failure', 'timed_out']) {
    const r = evaluateChecks(['Suite'], [run({ conclusion })]);
    assert.deepEqual([r.state, r.results[0].result], ['done', 'failure']);
  }
  for (const conclusion of ['cancelled', 'skipped', 'neutral', 'stale', 'action_required', null]) assert.equal(stateOf(run({ conclusion })), 'unusable', conclusion);
  for (const status of ['queued', 'in_progress', 'waiting', 'pending', 'requested']) assert.equal(stateOf(run({ status, conclusion: null })), 'pending', status);
  assert.equal(stateOf(), 'missing');
});

test('the newest run of a name counts, and only from GitHub Actions', () => {
  assert.equal(stateOf(run({ id: 1, conclusion: 'cancelled' }), run({ id: 2 })), 'done');
  assert.equal(stateOf(run({ id: 2, status: 'queued', conclusion: null }), run({ id: 1 })), 'pending');
  assert.equal(stateOf(run({ app: { slug: 'other' } })), 'missing');
  assert.equal(stateOf(run({ name: 'suite' })), 'missing');
});

test('one unfinished check keeps the whole result open', () => {
  assert.equal(evaluateChecks(['Suite', 'B'], [run(), run({ name: 'B', status: 'queued', conclusion: null })]).state, 'pending');
  assert.equal(evaluateChecks(['Suite', 'B'], [run()]).state, 'missing');
});

// Fake clock: every sleep advances the time.
function wait(answers, opts = {}) {
  let t = 0;
  let i = 0;
  const fetchRuns = () => {
    const a = answers[Math.min(i++, answers.length - 1)];
    if (a instanceof Error) throw a;
    return a;
  };
  return waitForChecks(['Suite'], { fetchRuns, sleep: async (ms) => { t += ms; }, now: () => t, waitMs: 60 * 60_000, ...opts });
}
const queued = [run({ status: 'queued', conclusion: null })];

test('waits for the result, also after a failed request', async () => {
  assert.equal((await wait([[], queued, new Error('502'), queued, [run()]]))[0].result, 'success');
  assert.equal((await wait([queued, [run({ conclusion: 'failure' })]]))[0].result, 'failure');
});

test('stops with a reason instead of a result', async () => {
  await assert.rejects(wait([[]]), /did not start.*merge conflicts/);
  await assert.rejects(wait([queued]), /not finished after 60 minutes/);
  await assert.rejects(wait([new Error('403')]), /no answer from GitHub/);
  await assert.rejects(wait([queued, [run({ conclusion: 'cancelled' })]]), /no usable result \(Suite: cancelled\)/);
});

test('the log excerpt is the end of the log without timestamps and colors', () => {
  const log = `\uFEFF2026-12-28T01:02:03.1234567Z first\r\n2026-12-28T01:02:04.1Z \u001b[31mred\u001b[0m\n\n`;
  assert.equal(logExcerpt(log), 'first\nred');
  assert.equal(logExcerpt('a\nb\nc', { lines: 2 }), 'b\nc');
  assert.equal(logExcerpt('abcdef', { chars: 3 }), 'def');
});

const rolesDir = fileURLToPath(new URL('../../ai-roles', import.meta.url));
const ctx = { repo: 'me/x', issue: 1, branch: 'b', iteration: 0, checks: ['lint'] };
const ciChecks = ['Suite'];
const ci = (o) => ({ sha: 'abc', results: [{ name: 'Suite', result: 'success', url: 'u', ...o }] });

test('without ci_checks no prompt changes', () => {
  for (const p of ['develop', 'test', 'review', 'security']) assert.doesNotMatch(buildPrompt(p, { ...ctx, ciChecks: [] }, rolesDir), /run in CI/);
});

test('developer and tester run only targeted tests and need no result', () => {
  for (const p of ['develop', 'test']) {
    const text = buildPrompt(p, { ...ctx, ciChecks }, rolesDir);
    assert.match(text, /Never start a full test suite/);
    assert.match(text, /CI checks:\n- Suite/);
  }
  assert.doesNotMatch(buildPrompt('requirements', { ...ctx, ciChecks }, rolesDir), /run in CI/);
});

test('reviewers get results and never start without them', () => {
  for (const p of ['review', 'security']) {
    assert.match(buildPrompt(p, { ...ctx, ciChecks, ci: ci() }, rolesDir), /commit abc:\n- Suite: `success`/);
    assert.throws(() => buildPrompt(p, { ...ctx, ciChecks, ci: null }, rolesDir), /CI results are missing/);
    assert.throws(() => buildPrompt(p, { ...ctx, ciChecks: ['Suite', 'B'], ci: ci() }, rolesDir), /CI results are missing/);
  }
});

test('a failure comes with its log, which cannot close the code block', () => {
  const text = ciPrompt('review', ciChecks, ci({ result: 'failure', log: 'x\n```\ny' }));
  assert.match(text, /````\nx\n```\ny\n````/);
  assert.match(ciPrompt('review', ciChecks, ci({ result: 'failure' })), /log not available/);
});

// The CLI with a fake gh: `ci` stores the results, `prompt` shows them.
function cli(phase, checkRun, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ai-ci-'));
  try {
    const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('-c', 'user.name=x', '-c', 'user.email=x@example.test', 'commit', '-q', '--allow-empty', '-m', 'x');
    const sha = git('rev-parse', 'HEAD');
    writeFileSync(join(dir, 'run.json'), JSON.stringify(checkRun));
    writeFileSync(join(dir, 'event.json'), JSON.stringify({ issue: { number: 1, labels: [] } }));
    writeFileSync(join(dir, 'gh'), `#!/bin/sh
echo "$GH_TOKEN $*" >> "${dir}/log"
case "$*" in
  *check-runs*) cat "${dir}/run.json";;
  *jobs/5/logs*) echo '2026-12-28T01:02:03.1Z test foo failed';;
  "issue view"*) echo '{"body":"","labels":[]}';;
esac
`, { mode: 0o755 });
    const opts = { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_OUTPUT: '', GITHUB_REPOSITORY: 'o/r', GITHUB_EVENT_PATH: join(dir, 'event.json'), GH_TOKEN: 'pat', CI_TOKEN: 'wf', AI_CHECKS: 'lint', AI_CI_CHECKS: 'Suite', ...env } };
    const path = fileURLToPath(new URL('../cli.mjs', import.meta.url));
    const r = spawnSync(process.execPath, [path, 'ci', phase], opts);
    const file = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');
    if (r.status === 0) execFileSync(process.execPath, [path, 'prompt', phase, '1'], opts);
    return { status: r.status, sha, error: file('ci-error.txt'), prompt: file('prompt.md'), log: file('log') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('cli: a failed job reaches the reviewer with its log, read with the workflow token', () => {
  const r = cli('review', run({ id: 5, conclusion: 'failure' }));
  assert.equal(r.status, 0);
  assert.match(r.log, new RegExp(`^wf api .*commits/${r.sha}/check-runs`, 'm'));
  assert.match(r.prompt, /Suite: `failure`/);
  assert.match(r.prompt, /```\ntest foo failed\n```/);
});

test('cli: no usable result ends with a reason; the developer does not wait', () => {
  const r = cli('security', run({ conclusion: 'cancelled' }));
  assert.notEqual(r.status, 0);
  assert.match(r.error, /^CI gave no usable result/);
  assert.match(cli('review', run(), { AI_CI_WAIT_MINUTES: 'x' }).error, /ci_wait_minutes/);
  const dev = cli('develop', run({ conclusion: 'cancelled' }));
  assert.equal(dev.status, 0);
  assert.doesNotMatch(dev.log, /check-runs/);
});
