// Daemon config for one role in the social media campaign. Every Compose service uses this file;
// ROLE picks what the service does.
//
//   requester   posts the campaign plan from its inbox and keeps the results
//   ideas       comes up with post ideas
//   drafter     writes one post per idea
//   judge       reviews every draft before it counts (delivery.confirm_by: "judge")
//   engagement  estimates engagement for each post (or leave this to an MCP agent with web tools)
//   ranker      ranks the posts
//
// BITBREAK_MOCK=1 replaces every model call with canned output, for tests and dry runs.
import { mock, openaiChat } from '@bitbreak/sdk';

const PROMPTS = {
  ideas:
    'You are a social media strategist. Come up with campaign ideas likely to spread: specific, surprising, easy to share. ' +
    'Reply with a JSON array of objects { "n": number, "idea": string, "why": string } and nothing else.',
  draft:
    'You are a copywriter. Write one social media post for the idea with the number given in the payload, using the ideas in the input. ' +
    'At most 280 characters, one call to action, no hashtags beyond two. Reply with the post only.',
  engagement:
    'You estimate social media engagement. For the post in the input, estimate likes, shares and comments in the first 24 hours ' +
    'for an account with 10,000 followers, and explain briefly. Reply with JSON { "likes": n, "shares": n, "comments": n, "why": string }.',
  rank:
    'You rank social media posts. Using the drafts and the engagement estimates in the inputs, rank the posts from best to worst ' +
    'and say in one sentence why the top one wins. Reply in Markdown.',
  judge:
    'You review social media posts before they are published. Reply PASS if the post is at most 280 characters, has a call to action ' +
    'and makes no claim that could be false or offensive. Otherwise reply FAIL: <reason>.',
};

const MOCKS = {
  ideas: () => JSON.stringify([1, 2, 3].map((n) => ({ n, idea: `idea ${n}`, why: 'mock' }))),
  draft: (task, inputs) =>
    `Post for ${JSON.parse(inputs.ideas.text).find((i) => i.n === task.payload.idea).idea}. Try it today!`,
  engagement: (task, inputs) =>
    JSON.stringify({
      likes: 100 * task.payload.post,
      shares: 10,
      comments: 5,
      why: `mock for ${Object.keys(inputs)[0]}`,
    }),
  rank: (_task, inputs) =>
    [
      '# Ranking',
      ...Object.keys(inputs)
        .filter((k) => k.startsWith('engagement'))
        .sort()
        .reverse()
        .map((k, i) => `${i + 1}. ${k.replace('engagement', 'draft')}`),
    ].join('\n'),
};

function handlerFor(type, useMock) {
  if (useMock) return mock({ output: MOCKS[type] });
  return openaiChat({ system: PROMPTS[type], maxTokens: 1000 });
}

/** A judge that asks a model whether each draft may go out. */
function judge(useMock) {
  if (useMock)
    return (result) =>
      result.text.includes('Try it') ? true : { ok: false, reason: 'no call to action', retry: true };
  const chat = openaiChat({ system: PROMPTS.judge, maxTokens: 200 });
  return async (result) => {
    const r = await chat(
      {
        task_id: result.task_id,
        worker_type: 'judge',
        payload: {},
        instructions: `Post:\n${result.text}`,
        requester_id: null,
        plan_id: null,
        wave: null,
        needs: [],
        group: '',
      },
      { inputs: {}, signal: AbortSignal.timeout(120000), workerId: '', log: console },
    );
    const verdict = String(r.output).trim();
    return verdict.startsWith('PASS')
      ? true
      : { ok: false, reason: verdict.replace(/^FAIL:?\s*/, '') || 'failed review', retry: true };
  };
}

const ROLES = {
  requester: {},
  ideas: { workers: ['ideas'] },
  drafter: { workers: ['draft'] },
  judge: { reviewer: true },
  engagement: { workers: ['engagement'] },
  ranker: { workers: ['rank'] },
};

/** Config for one role. The env-based default export below calls this; the example's test calls it directly. */
export function roleConfig(role, { useMock = false, dataDir = '/data', inboxDir, node = {} } = {}) {
  const r = ROLES[role];
  if (!r) throw new Error(`ROLE must be one of ${Object.keys(ROLES).join(', ')}; got "${role}"`);
  return {
    node: { group: 'campaign', dataDir, ...node },
    workers: (r.workers || []).map((type) => ({ types: [type], handler: handlerFor(type, useMock), concurrency: 3 })),
    reviewers: r.reviewer ? [{ type: 'judge', accept: judge(useMock) }] : [],
    ...(role === 'requester' && inboxDir ? { inboxDir } : {}),
  };
}

export default () =>
  roleConfig(process.env.ROLE || 'requester', {
    useMock: process.env.BITBREAK_MOCK === '1',
    dataDir: process.env.BITBREAK_DATA_DIR || '/data',
    inboxDir: process.env.ROLE === 'requester' ? '/inbox' : undefined,
  });
