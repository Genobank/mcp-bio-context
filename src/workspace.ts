// ═══ WORKSPACE CLIENT ════════════════════════════════════════════════
// Thin typed client for biofs-node's shared intra-LLM case workspace
// (/agent/workspace/*). biofs-node is the single authority for the monotonic
// per-case sequence and the tamper-evident hash chain; this client never
// computes either. Both LLM clients call the SAME biofs-node, so the
// conversation log they share is server-side, not in either process.

import axios from 'axios';

const BIOFS_NODE_BASE = (
  process.env.BIOFS_NODE_BASE || 'https://genobank.app/api_biofs_node'
).replace(/\/$/, '');

export interface WsTurnInput {
  agent_id: string;
  model?: { name: string; version: string | null } | null;
  role?: string;
  content?: string;
  refs?: Array<{ biocid?: string; content_hash?: string; kind?: string }>;
  tool_calls?: any[];
  tool_results?: any[];
  claim?: any;
  meta?: any;
  sig?: string;
  signer?: string;
}

interface WsResponse {
  status: number;
  data: any;
}

async function call(method: 'GET' | 'POST', path: string, body?: any): Promise<WsResponse> {
  try {
    const res = await axios({
      method,
      url: `${BIOFS_NODE_BASE}${path}`,
      data: body,
      timeout: 60000,
      maxRedirects: 0,
      validateStatus: () => true,
    });
    return { status: res.status, data: res.data };
  } catch (e: any) {
    return { status: 502, data: { error: 'biofs_node_unreachable', detail: e?.message, base: BIOFS_NODE_BASE } };
  }
}

export const wsClient = {
  base: BIOFS_NODE_BASE,
  open: (case_id: string, init?: any) =>
    call('POST', '/workspace/open', { case_id, init }),
  read: (case_id: string, since_seq = 0, limit = 500) =>
    call('GET', `/workspace/read?case_id=${encodeURIComponent(case_id)}&since_seq=${since_seq}&limit=${limit}`),
  append: (case_id: string, turn: WsTurnInput) =>
    call('POST', '/workspace/append', { case_id, turn }),
  updateCase: (case_id: string, patch: any, expected_version: number) =>
    call('POST', '/workspace/case', { case_id, patch, expected_version }),
  lease: (action: 'claim' | 'release', resource: string, holder: string, ttl_sec?: number) =>
    call('POST', '/workspace/lease', { action, resource, holder, ttl_sec }),
  replay: (case_id: string) =>
    call('GET', `/workspace/replay?case_id=${encodeURIComponent(case_id)}`),
  consensus: (case_id: string) =>
    call('GET', `/workspace/consensus?case_id=${encodeURIComponent(case_id)}`),
  anchor: (case_id: string, up_to_seq?: number) =>
    call('POST', '/workspace/anchor', { case_id, up_to_seq }),
};
