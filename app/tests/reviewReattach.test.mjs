import test from 'node:test';
import assert from 'node:assert/strict';

import { reattachRunningReviews } from '../src/reviewReattach.js';

function setup(responses, tracked = []) {
  const followed = new Map(tracked.map((id) => [id, 'old']));
  const asked = [];
  return {
    followed,
    asked,
    args: {
      fetchByNode: async (id) => { asked.push(id); const r = responses[id]; if (r instanceof Error) throw r; return r; },
      isTracked: (id) => followed.has(id),
      attach: (id, reviewId) => followed.set(id, reviewId),
    },
  };
}

test('an Optimize the backend still runs, or finished cleanly, is followed again', async () => {
  const s = setup({
    running: { status: 202, body: { review_id: 'r1', status: 'running', events: [] } },
    finished: { status: 200, body: { review_id: 'r2', status: 'done', events: [] } },
  });
  const attached = await reattachRunningReviews({ nodeIds: ['running', 'finished'], ...s.args });
  assert.deepEqual(attached, ['running', 'finished']);
  assert.equal(s.followed.get('running'), 'r1');
  assert.equal(s.followed.get('finished'), 'r2');
});

test('cancelled, failed, unknown or unreachable stays interrupted (Resume is offered)', async () => {
  const s = setup({
    cancelled: { status: 200, body: { review_id: 'r3', status: 'cancelled' } },
    failed: { status: 200, body: { review_id: 'r4', status: 'done', error: 'boom' } },
    unknown: { status: 404, body: { detail: 'No review found for this node' } },
    offline: new Error('network'),
  });
  const attached = await reattachRunningReviews({ nodeIds: ['cancelled', 'failed', 'unknown', 'offline'], ...s.args });
  assert.deepEqual(attached, []);
  assert.equal(s.followed.size, 0);
});

test('one this page already follows is not asked about; a project switch stops it', async () => {
  const s = setup({ a: { status: 202, body: { review_id: 'r5', status: 'running' } } }, ['tracked']);
  await reattachRunningReviews({ nodeIds: ['tracked', 'a'], ...s.args });
  assert.deepEqual(s.asked, ['a']);
  assert.equal(s.followed.get('tracked'), 'old');

  const t = setup({ b: { status: 202, body: { review_id: 'r6', status: 'running' } } });
  const attached = await reattachRunningReviews({ nodeIds: ['b'], ...t.args, isCurrent: () => false });
  assert.deepEqual(attached, []);
  assert.equal(t.followed.size, 0);
});
