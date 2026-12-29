#!/usr/bin/env node
// Entry point for the AI Development workflow.
// Usage: node cli.mjs <route|init|ci|prompt|tools|finish|resume|approve|revise|chain> [phase] [issue]
// Project inputs come from the environment: AI_CHECKS, AI_CI_CHECKS, AI_CI_WAIT_MINUTES, AI_TOOLS, AI_JOB_STATUS, AI_SETUP_ERROR, AI_SKIP_BUG_APPROVAL, AI_ALLOW_SPLIT.
import { readFileSync, writeFileSync, appendFileSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLES, PHASES, labelFor } from './lib/model.mjs';
import { route, isBug, bugMode, issueOfCiRun, eventAfterCi, TRIGGER_LABEL } from './lib/route.mjs';
import { hasAiBlock, initAiBlock, repairAiBlock, readState, writeState } from './lib/issue-body.mjs';
import { finishResult } from './lib/result.mjs';
import { planFinish, planResume, planApprove, planRevise } from './lib/finish.mjs';
import { buildPrompt } from './lib/prompt.mjs';
import { parseChecks, parseTools, toolsFor } from './lib/tools.mjs';
import { usageFromClaude, readUsage, writeUsage } from './lib/usage.mjs';
import { writeStatus } from './lib/status.mjs';
import { shouldSaveWip, wipCommitMessage, agentStopReason } from './lib/wip.mjs';
import { saveWip, headSha, remoteSha } from './lib/git.mjs';
import { CI_PHASES, waitForChecks, ciStillRunning, waitedTooLong, MAX_CI_WAIT_HOURS, logExcerpt } from './lib/ci.mjs';
import {
  mergeFollowUps, readFollowUps, writeFollowUps, publishable, searchQuery, findDuplicate,
  issueDraft, duplicateComment, readCriteria, closingComment, PROPOSED_LABEL,
} from './lib/follow-ups.mjs';
import { nextSplitStep, partBody, splitComment, splitFailedComment, chainNext, readSplitMarker } from './lib/split.mjs';
import * as github from './lib/github.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROLES_DIR = join(here, '..', 'ai-roles');
const ALL_LABELS = [TRIGGER_LABEL, ...PHASES.map(labelFor), ...['awaiting-approval', 'needs-human', 'ready-to-merge', 'failed'].map(labelFor), PROPOSED_LABEL];
const TRUSTED = ['admin', 'maintain', 'write'];

const branchFor = (issue) => `ai/issue-${issue}`;
const log = (msg) => console.log(`[ai] ${msg}`);

// The issue with an intact AI block in its description, see repairAiBlock.
function getIssue(issue) {
  const current = github.getIssue(issue);
  const body = repairAiBlock(current.body);
  if (body !== current.body) log('the end marker of the AI block was missing, restored');
  return { ...current, body };
}

const issueBody = (issue) => getIssue(issue).body;

function withStatus(body, issue, state) {
  const branch = branchFor(issue);
  let pr = null;
  try {
    pr = github.findPr(branch);
  } catch (e) {
    log(`could not look up PR: ${e.message}`);
  }
  return writeStatus(body, { state, branch, pr });
}

function output(values) {
  for (const [key, value] of Object.entries(values)) {
    log(`${key}=${value}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
}

// AI_EVENT_*: set by the route action when a finished CI run continues a waiting phase, see keepEvent.
function eventPayload() {
  return JSON.parse(readFileSync(process.env.AI_EVENT_PATH || process.env.GITHUB_EVENT_PATH, 'utf8'));
}

const eventName = () => process.env.AI_EVENT_NAME || process.env.GITHUB_EVENT_NAME;

const runBugMode = () => bugMode(eventPayload(), process.env.AI_SKIP_BUG_APPROVAL);

// The label event of the phase with which the issue waits for CI, null if it does not wait. It is kept for
// the later steps of the job (run action): they must not depend on what the issue looks like by then.
function waitingEvent(payload, nr) {
  const { body, labels, state } = getIssue(nr);
  return eventAfterCi(payload, nr, { labels, state: readState(body), open: state === 'OPEN' });
}

function keepEvent(event) {
  const file = join(process.env.RUNNER_TEMP ?? '.', 'ai-event.json');
  writeFileSync(file, JSON.stringify(event));
  if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `AI_EVENT_NAME=issues\nAI_EVENT_PATH=${file}\n`);
}

const ciRunning = (names, sha, options) => ciStillRunning(names, {
  fetchRuns: () => github.checkRuns(sha),
  sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  now: Date.now,
  log,
  ...options,
});

// Hourly check (event schedule) for phases that wait although their CI run has ended, e.g. because its event was
// lost. Returns the event of the first one; the next check finds the others. Phases that wait too long fail.
async function overdueEvent(payload) {
  const names = parseChecks(process.env.AI_CI_CHECKS);
  if (!names.length) return null;
  for (const nr of CI_PHASES.flatMap((phase) => github.openIssuesWithLabel(labelFor(phase)))) {
    try {
      const event = waitingEvent(payload, nr);
      if (!event) continue;
      const sha = remoteSha(branchFor(nr));
      if (!sha || !(await ciRunning(names, sha, { missingMs: 0 }))) {
        log(`#${nr} waits although CI is not running (any more)`);
        // A schedule has no sender. The phase was marked by an authorized event.
        return { ...event, sender: { login: github.currentUser() } };
      }
      const { body } = getIssue(nr);
      const state = readState(body);
      if (!waitedTooLong(state.waitingSince, Date.now())) continue;
      const plan = planFinish(state, state.waitingForCi, {
        ok: false,
        error: `No agent was started: CI was not finished after ${MAX_CI_WAIT_HOURS} hours (${names.join(', ')}). Check that the runner of the CI job is online`,
      });
      github.setIssueBody(nr, withStatus(writeState(body, plan.state), nr, plan.state));
      github.comment(nr, plan.failureComment);
      github.swapLabels(nr, plan.removeLabel, plan.addLabel);
      log(`#${nr} waited too long for CI, marked as failed`);
    } catch (e) {
      log(`could not check #${nr}: ${e.message}`);
    }
  }
  return null;
}

// Reviewers do not hold the runner while CI is running: the phase is marked as waiting, and the end of the CI
// workflow (event workflow_run) starts it. Returns the reason why no agent starts now, or null to start it.
async function deferForCi(phase, issue) {
  const names = parseChecks(process.env.AI_CI_CHECKS);
  if (!names.length || !CI_PHASES.includes(phase)) return null;
  const mark = (waiting) => {
    const body = issueBody(issue);
    const { waitingForCi, waitingSince, ...state } = readState(body) ?? {};
    if (waiting === (waitingForCi ?? null)) return;
    const next = waiting ? { ...state, waitingForCi: waiting, waitingSince: new Date().toISOString() } : state;
    github.setIssueBody(issue, withStatus(writeState(body, next), issue, next));
  };
  const sha = remoteSha(branchFor(issue));
  const running = () => ciRunning(names, sha);
  // Without a state there is no place for the mark: then the run action waits.
  if (!readState(issueBody(issue))) return null;
  if (sha && await running()) {
    mark(phase);
    // CI may have finished before the mark was set; its event then found nothing to continue.
    if (await running()) return `${phase} waits for CI, it starts when CI has finished`;
    if (readState(issueBody(issue))?.waitingForCi !== phase) return `${phase} was already started by the end of CI`;
  }
  mark(null);
  return null;
}

async function cmdRoute() {
  let payload = eventPayload();
  let decision;
  if (['workflow_run', 'schedule'].includes(eventName())) {
    let event = null;
    if (eventName() === 'schedule') {
      event = await overdueEvent(payload);
    } else {
      const nr = issueOfCiRun(payload);
      if (nr) event = waitingEvent(payload, nr);
    }
    if (event) keepEvent(event);
    decision = event ? route('issues', event) : { action: 'skip', reason: 'no phase to continue after CI' };
    payload = event ?? payload;
  } else {
    decision = route(eventName(), payload);
  }

  if (decision.action !== 'skip' && process.env.AI_SKIP_PERMISSION !== '1') {
    const login = payload.sender?.login;
    let level = 'none';
    try {
      if (login) level = github.permission(login);
    } catch (e) {
      log(`could not read the permission of ${login}: ${e.message}`);
    }
    if (!TRUSTED.includes(level)) decision = { action: 'skip', reason: `sender ${login} has permission "${level}"` };
  }
  const issue = payload.issue?.number ?? '';
  if (decision.action === 'run') {
    let waiting = null;
    try {
      waiting = await deferForCi(decision.phase, issue);
    } catch (e) {
      // Then the run action waits for CI on the runner.
      log(`could not let ${decision.phase} wait for CI: ${e.message}`);
    }
    if (waiting) decision = { action: 'skip', reason: waiting };
  }
  if (decision.reason) log(`skip: ${decision.reason}`);

  const role = decision.phase ? ROLES[decision.phase] : null;
  output({
    action: decision.action,
    phase: decision.phase ?? '',
    issue,
    branch: issue ? branchFor(issue) : '',
    role_name: role?.name ?? '',
    max_turns: role?.maxTurns ?? '',
    run: decision.action === 'run' ? 'true' : 'false',
  });
}

function cmdInit(issue) {
  const body = issueBody(issue);
  if (hasAiBlock(body)) {
    log('AI block already exists, nothing to do');
    return;
  }
  github.ensureLabels(ALL_LABELS);
  github.setIssueBody(issue, initAiBlock(body, branchFor(issue), { next: readSplitMarker(body) }));
  github.addLabel(issue, labelFor('requirements'));
}

const ciFile = () => join(process.env.RUNNER_TEMP ?? '.', 'ci-results.json');

// Before a reviewer starts: wait for the CI jobs of the commit and store their results for the prompt.
async function cmdCi(phase) {
  rmSync(ciFile(), { force: true });
  const names = parseChecks(process.env.AI_CI_CHECKS);
  if (!names.length || !CI_PHASES.includes(phase)) return;
  const minutes = Number(process.env.AI_CI_WAIT_MINUTES || 60);
  if (!(minutes > 0)) throw new Error(`Invalid value "${process.env.AI_CI_WAIT_MINUTES}" for input "ci_wait_minutes"`);
  const sha = headSha();
  log(`waiting for CI of ${sha}`);
  const results = await waitForChecks(names, {
    fetchRuns: () => github.checkRuns(sha),
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    now: Date.now,
    waitMs: minutes * 60_000,
    log,
  });
  for (const r of results.filter((x) => x.result === 'failure')) {
    try {
      r.log = logExcerpt(github.jobLog(r.id));
    } catch (e) {
      log(`could not read the log of "${r.name}": ${e.message}`);
    }
  }
  writeFileSync(ciFile(), JSON.stringify({ sha, results }));
}

function cmdPrompt(phase, issue) {
  const state = readState(issueBody(issue));
  const { bug, skipApproval } = runBugMode();
  const prompt = buildPrompt(phase, {
    repo: process.env.GITHUB_REPOSITORY,
    issue,
    branch: branchFor(issue),
    iteration: state?.iteration ?? 0,
    checks: parseChecks(process.env.AI_CHECKS),
    ciChecks: parseChecks(process.env.AI_CI_CHECKS),
    ci: existsSync(ciFile()) ? JSON.parse(readFileSync(ciFile(), 'utf8')) : null,
    bug,
    skipBugApproval: skipApproval,
    allowSplit: process.env.AI_ALLOW_SPLIT === 'true',
    splitDone: state?.splitDone === true,
  }, ROLES_DIR);
  const file = join(process.env.RUNNER_TEMP ?? '.', 'prompt.md');
  writeFileSync(file, prompt);
  log(`prompt written to ${file}`);
}

function cmdTools(phase) {
  const tools = toolsFor(phase, {
    extraTools: parseTools(process.env.AI_TOOLS),
    checks: parseChecks(process.env.AI_CHECKS),
  });
  output({ tools: tools.join(',') });
}

function cmdFinish(phase, issue) {
  const resultFile = join(process.cwd(), '.ai-result.json');
  const outputFile = join(process.env.RUNNER_TEMP ?? '.', 'claude-output.json');
  const claudeOutput = existsSync(outputFile) ? readFileSync(outputFile, 'utf8') : null;
  const agentRan = process.env.AI_JOB_STATUS === 'success' && !process.env.AI_SETUP_ERROR;
  let result = finishResult({
    phase,
    jobStatus: process.env.AI_JOB_STATUS,
    setupError: process.env.AI_SETUP_ERROR,
    resultText: existsSync(resultFile) ? readFileSync(resultFile, 'utf8') : null,
  });
  const stopReason = agentRan ? agentStopReason(claudeOutput, phase) : null;
  if (!result.ok && stopReason) result = { ...result, error: `${result.error} (${stopReason}).` };
  log(`result: ${JSON.stringify(result)}`);
  output({ ok: result.ok ? 'true' : 'false' });

  // Keep the changes of an interrupted run, so a retry can continue from there.
  let wip = null;
  if (shouldSaveWip({ phase, agentRan, result })) {
    try {
      const saved = saveWip(branchFor(issue), wipCommitMessage(phase, result.error));
      if (saved) wip = { branch: branchFor(issue), sha: saved.sha };
      log(saved ? `unfinished work saved as ${saved.sha} on ${branchFor(issue)}` : 'no unfinished work to save');
    } catch (e) {
      log(`could not save unfinished work: ${e.message}`);
    }
  }

  // Re-read right before writing so agent edits to the description are kept.
  const { body, labels } = getIssue(issue);
  // A person may have removed the bug label during the run.
  const skipApproval = runBugMode().skipApproval && isBug({ issue: { labels: labels.map((name) => ({ name })) } });
  const plan = planFinish(readState(body), phase, result, { wip, skipApproval });
  if (hasAiBlock(body)) {
    const usage = usageFromClaude(claudeOutput);
    const rows = [...readUsage(body), { role: ROLES[phase].name, result: result.ok ? result.status : 'failed', ...usage }];
    let next = writeUsage(writeState(body, plan.state), rows);
    if (result.ok && result.followUps) {
      const { items, unknown } = mergeFollowUps(readFollowUps(next), result, ROLES[phase].name);
      if (unknown.length) log(`unknown follow-up ids ignored: ${unknown.join(', ')}`);
      next = writeFollowUps(next, items);
    }
    github.setIssueBody(issue, withStatus(next, issue, plan.state));
  }
  if (plan.failureComment) github.comment(issue, plan.failureComment);
  if (result.splitWarning) log(`split ignored: ${result.splitWarning}`);
  // A pending split (state.splitParts) is always continued; a new one needs the switch.
  if (phase === 'requirements' && result.ok && !plan.state.splitDone
    && (splitPending(plan.state) || (result.split && process.env.AI_ALLOW_SPLIT === 'true'))) {
    createSplit(issue, result.split ?? null);
  }
  if (plan.markReady) {
    try {
      github.prReady(branchFor(issue));
    } catch (e) {
      log(`could not mark PR ready: ${e.message}`);
    }
    publishFollowUps(issue);
  }
  // Issues started before a phase existed have no label for it yet.
  github.ensureLabels([plan.addLabel]);
  github.swapLabels(issue, plan.removeLabel, plan.addLabel);
}

const splitPending = (state) => Array.isArray(state?.splitParts) && !state.splitDone;

// Creates the further parts of a split as a chain of issues. Never fails the run: problems are logged and
// commented. The parts are stored in the state first (splitParts), so a later run (requirements or approval)
// continues exactly this list from the parts already created (splitCreated).
function createSplit(issue, reported) {
  const update = (change) => {
    const body = issueBody(issue);
    const state = { ...readState(body), ...change };
    github.setIssueBody(issue, writeState(body, state));
    return state;
  };
  let state = readState(issueBody(issue)) ?? {};
  if (state.splitParts && reported && JSON.stringify(reported) !== JSON.stringify(state.splitParts)) {
    log('a different split was reported, continuing the stored one');
  }
  const parts = state.splitParts ?? reported;
  try {
    if (!state.splitParts) state = update({ splitParts: parts });
    for (let step = nextSplitStep(parts, state); step; step = nextSplitStep(parts, state)) {
      const part = parts[step.index];
      const nr = github.createIssue(part.title, partBody(part, {
        origin: issue, next: step.next, position: step.index + 2, total: parts.length + 1,
      }));
      log(`split part ${step.index + 2}: #${nr}`);
      state = update({ splitCreated: [...(state.splitCreated ?? []), nr] });
    }
    const created = state.splitCreated ?? [];
    const { splitCreated, splitParts, ...rest } = state;
    const final = { ...rest, next: created.at(-1), splitDone: true };
    github.setIssueBody(issue, withStatus(writeState(issueBody(issue), final), issue, final));
    github.comment(issue, splitComment([...created].reverse()));
  } catch (e) {
    log(`could not create the split: ${e.message}`);
    try {
      github.comment(issue, splitFailedComment(state.splitCreated ?? [], parts));
    } catch (e2) {
      log(`could not comment on the incomplete split: ${e2.message}`);
    }
  }
}

// Turns open follow-ups into issue drafts (or comments on an existing issue with the same title)
// and posts a closing summary on the PR. Never fails the run: problems are only logged.
function publishFollowUps(issue) {
  try {
    publishFollowUpsUnsafe(issue);
  } catch (e) {
    log(`could not publish follow-ups: ${e.message}`);
  }
}

function publishFollowUpsUnsafe(issue) {
  let pr = null;
  try {
    pr = github.findPr(branchFor(issue));
  } catch (e) {
    log(`could not look up PR: ${e.message}`);
  }
  const ctx = { issue, pr };
  const items = readFollowUps(issueBody(issue));
  // Save after every change, re-reading first so agent edits to the description are kept.
  // A lost issue number would create the issue again on a later run.
  const save = () => {
    try {
      github.setIssueBody(issue, writeFollowUps(issueBody(issue), items));
    } catch (e) {
      log(`could not save follow-ups: ${e.message}`);
    }
  };
  if (publishable(items).length) {
    try {
      github.ensureLabels([PROPOSED_LABEL]);
    } catch (e) {
      log(`could not create label ${PROPOSED_LABEL}: ${e.message}`);
    }
  }
  // Issues created in this run, which the search index may not know yet.
  const created = [];
  for (const item of publishable(items)) {
    try {
      const dup = findDuplicate(item.title, [...created, ...github.searchIssues(searchQuery(item.title))]);
      if (dup) {
        github.comment(dup, duplicateComment(item, ctx));
        Object.assign(item, { issue: dup, action: 'commented' });
      } else {
        const draft = issueDraft(item, ctx);
        Object.assign(item, { issue: github.createIssue(draft.title, draft.body, [PROPOSED_LABEL]), action: 'created' });
        created.push({ number: item.issue, title: item.title });
      }
      log(`follow-up ${item.id}: #${item.issue} (${item.action})`);
      save();
    } catch (e) {
      log(`could not publish follow-up ${item.id}: ${e.message}`);
    }
  }
  if (!pr) {
    log('no PR found, closing comment skipped');
    return;
  }
  github.commentPr(pr, closingComment({ criteria: readCriteria(issueBody(issue)), items }));
}

// The issue was closed as completed: start the next part of its split, if there is one.
function cmdChain(issue) {
  const body = issueBody(issue);
  const next = chainNext(readState(body), body);
  if (!next) {
    log('no next part, nothing to start');
    return;
  }
  if (!github.prMerged(branchFor(issue))) {
    log(`the PR of #${issue} was not merged, next part #${next} not started`);
    return;
  }
  const successor = github.getIssue(next);
  if (successor.author !== github.currentUser()) {
    log(`next part #${next} was not created by the workflow (author ${successor.author}), not started`);
    return;
  }
  if (successor.state !== 'OPEN') {
    log(`next part #${next} is ${successor.state}, not started`);
    return;
  }
  if (successor.labels.includes(TRIGGER_LABEL)) {
    log(`next part #${next} already has ${TRIGGER_LABEL}`);
    return;
  }
  github.ensureLabels([TRIGGER_LABEL]);
  github.addLabel(next, TRIGGER_LABEL);
  log(`next part #${next} started`);
}

// Applies a label change that needs no agent run (resume, approve, revise).
function applyPlan(issue, planner) {
  const body = issueBody(issue);
  const plan = planner(readState(body));
  if (hasAiBlock(body)) github.setIssueBody(issue, withStatus(writeState(body, plan.state), issue, plan.state));
  github.swapLabels(issue, plan.removeLabel, plan.addLabel);
}

const [command, ...args] = process.argv.slice(2);
const commands = {
  route: () => cmdRoute(),
  init: () => cmdInit(Number(args[0])),
  ci: () => cmdCi(args[0]),
  prompt: () => cmdPrompt(args[0], Number(args[1])),
  tools: () => cmdTools(args[0]),
  finish: () => cmdFinish(args[0], Number(args[1])),
  resume: () => applyPlan(Number(args[0]), planResume),
  approve: () => {
    const issue = Number(args[0]);
    if (splitPending(readState(issueBody(issue)))) createSplit(issue, null);
    applyPlan(issue, planApprove);
  },
  revise: () => applyPlan(Number(args[0]), planRevise),
  chain: () => cmdChain(Number(args[0])),
};

if (!commands[command]) {
  console.error(`Unknown command "${command}". Use one of: ${Object.keys(commands).join(', ')}`);
  process.exit(2);
}
try {
  await commands[command]();
} catch (e) {
  // The run action shows this line as the reason, see "Check preconditions".
  if (command === 'ci' && process.env.RUNNER_TEMP) writeFileSync(join(process.env.RUNNER_TEMP, 'ci-error.txt'), e.message);
  throw e;
}
