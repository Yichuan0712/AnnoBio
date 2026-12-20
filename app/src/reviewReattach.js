/**
 * After the page reloads or a project is reopened, an Optimize that was still running looks interrupted:
 * the page forgot it, but the backend kept running it (and may have finished it). Ask the backend for each
 * such node's latest Optimize and pick it up again: one still running, or one that finished cleanly while
 * the page was away (its events are then read once and saved as usual). A cancelled or failed one, or one
 * the backend no longer knows (it restarted), stays interrupted so Resume is offered.
 *
 * fetchByNode(nodeId) → {status: HTTP status, body} from GET /api/review/result/by-node/{nodeId}.
 * isTracked(nodeId): already followed by this page. attach(nodeId, reviewId): follow it again.
 * isCurrent(): the same project is still open (checked after each request).
 * Returns the node ids picked up again.
 */
export async function reattachRunningReviews({ nodeIds, fetchByNode, isTracked, attach, isCurrent = () => true }) {
  const attached = [];
  for (const nodeId of nodeIds) {
    if (!nodeId || isTracked(nodeId)) continue;
    let res;
    try { res = await fetchByNode(nodeId); } catch (_) { continue; }
    if (!isCurrent()) return attached;
    const body = res?.body || {};
    const reviewId = String(body.review_id || '').trim();
    if (!reviewId) continue;
    const running = res.status === 202 && body.status === 'running';
    const finished = res.status === 200 && body.status === 'done' && !body.error;
    if (!running && !finished) continue;
    if (isTracked(nodeId)) continue;
    attach(nodeId, reviewId);
    attached.push(nodeId);
  }
  return attached;
}
