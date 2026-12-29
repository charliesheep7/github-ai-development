// Maps a GitHub event to the orchestrator action to take.
import { phaseForLabel } from './model.mjs';

export const TRIGGER_LABEL = 'ai-development';
export const BUG_LABEL = 'bug';
export const AGENT_MARKER = '<!-- ai-agent -->';

const APPROVE_RE = /^\/approve(\s|$)/i;

// Read from the event, not from the live issue: an agent could change the labels during its run.
export function isBug(payload) {
  return (payload?.issue?.labels ?? []).some((l) => l.name?.toLowerCase() === BUG_LABEL);
}

// `optIn`: action input skip_bug_approval. Anything but 'true' keeps the approval.
export function bugMode(payload, optIn) {
  const bug = isBug(payload);
  return { bug, skipApproval: bug && optIn === 'true' };
}

// A CI workflow has finished (event workflow_run): the number of the issue whose branch it tested, otherwise null.
// Only pull requests from this repository count, a fork can use any branch name.
export function issueOfCiRun(payload) {
  const run = payload?.workflow_run;
  if (payload?.action !== 'completed' || run?.event !== 'pull_request') return null;
  if (!run.head_repository?.full_name || run.head_repository.full_name !== payload.repository?.full_name) return null;
  const match = /^ai\/issue-(\d+)$/.exec(run.head_branch ?? '');
  return match ? Number(match[1]) : null;
}

// The event that continues the phase an issue waits with (state.waitingForCi), as if its label had just been set.
// null: the issue does not wait for CI (any more).
export function eventAfterCi(payload, nr, { labels, state, open }) {
  const phase = state?.waitingForCi;
  if (!open || !phase || !labels.includes(`ai:${phase}`)) return null;
  return {
    action: 'labeled',
    label: { name: `ai:${phase}` },
    issue: { number: nr, labels: labels.map((name) => ({ name })) },
    sender: payload.sender,
    repository: payload.repository,
  };
}

const skip = (reason) => ({ action: 'skip', reason });

export function route(eventName, payload) {
  if (eventName === 'issues') {
    // Merging the PR closes the issue as completed: then the next part of a split may start.
    if (payload.action === 'closed') {
      if (payload.issue?.pull_request) return skip('closed pull request');
      if (payload.issue?.state_reason !== 'completed') return skip(`issue closed as ${payload.issue?.state_reason ?? 'unknown'}`);
      return { action: 'chain' };
    }
    if (payload.action !== 'labeled') return skip(`issues.${payload.action} is not handled`);
    const label = payload.label?.name ?? '';
    if (label === TRIGGER_LABEL) return { action: 'init' };
    const phase = phaseForLabel(label);
    if (phase) return { action: 'run', phase };
    return skip(`label "${label}" does not start a phase`);
  }

  if (eventName === 'issue_comment') {
    if (payload.action !== 'created') return skip(`issue_comment.${payload.action} is not handled`);
    if (payload.issue?.pull_request) return skip('comment on a pull request');
    const body = payload.comment?.body ?? '';
    if (body.includes(AGENT_MARKER)) return skip('comment written by an agent');
    const labels = (payload.issue?.labels ?? []).map((l) => l.name);
    if (labels.includes('ai:awaiting-approval')) {
      return { action: APPROVE_RE.test(body.trim()) ? 'approve' : 'revise' };
    }
    if (labels.includes('ai:needs-human')) return { action: 'resume' };
    return skip('issue is not waiting for a human');
  }

  return skip(`event "${eventName}" is not handled`);
}
