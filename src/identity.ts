// ═══ PER-AGENT IDENTITY ══════════════════════════════════════════════
// Each LLM client (Claude Code, Grok Build) launches its OWN stdio instance
// of this MCP server with a distinct BIOFS_AGENT_ID, so biofs-node stamps
// authorship immutably into every workspace turn. An agent cannot forge being
// the other because its agent_id is injected by the conductor at registration,
// not chosen by the model at runtime.

export interface AgentIdentity {
  agentId: string;
  model: { name: string; version: string | null };
}

const DEFAULT_MODELS: Record<string, { name: string; version: string | null }> = {
  'claude-code': { name: 'claude-opus-4-8', version: null },
  'grok-build': { name: 'grok-build', version: null },
  'gemini-cli': { name: 'gemini-3-flash-preview', version: null },
};

export function getIdentity(): AgentIdentity {
  const agentId = process.env.BIOFS_AGENT_ID || process.env.AGENT_ID || 'unknown-agent';
  const def = DEFAULT_MODELS[agentId] || { name: agentId, version: null };
  return {
    agentId,
    model: {
      name: process.env.BIOFS_MODEL_NAME || def.name,
      version: process.env.BIOFS_MODEL_VERSION || def.version,
    },
  };
}

// ═══ PER-AGENT SIGNING (non-repudiable authorship) ═══════════════════
// Enabled when BIOFS_SIGN=1 or BIOFS_AGENT_KEY is set. With BIOFS_SIGN=1 and no
// explicit key, a persistent per-agent key is auto-created at
// ~/.biofs/agents/<agent_id>.json (chmod 600). The agent signs a canonical of
// the fields it controls (see signedPayloadString) so biofs-node can verify the
// content was authored by this agent's key — the basis of the provenance claim.
import { ethers } from 'ethers';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

function sortKeys(v: any): any {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.keys(v).sort().reduce((a: any, k) => { a[k] = sortKeys(v[k]); return a; }, {});
  return v;
}

// MUST match biofs-node workspace.js signedPayloadString byte-for-byte.
export function signedPayloadString(turn: any): string {
  return JSON.stringify(sortKeys({
    agent_id: String(turn.agent_id),
    role: turn.role || 'message',
    content: turn.content ?? '',
    refs: Array.isArray(turn.refs) ? turn.refs : [],
    claim: turn.claim || null,
  }));
}

function getSigner(agentId: string): ethers.Wallet | null {
  // agentId becomes a file name under ~/.biofs/agents, so it must be a bare identifier.
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(agentId)) return null;
  const enabled = process.env.BIOFS_SIGN === '1' || !!process.env.BIOFS_AGENT_KEY;
  if (!enabled) return null;
  if (process.env.BIOFS_AGENT_KEY) {
    try { return new ethers.Wallet(process.env.BIOFS_AGENT_KEY); } catch { return null; }
  }
  try {
    const dir = path.join(os.homedir(), '.biofs', 'agents');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const f = path.join(dir, `${agentId}.json`);
    if (fs.existsSync(f)) {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      return new ethers.Wallet(j.privateKey);
    }
    const w = ethers.Wallet.createRandom();
    fs.writeFileSync(f, JSON.stringify({ agent_id: agentId, address: w.address, privateKey: w.privateKey }, null, 2), { mode: 0o600 });
    return new ethers.Wallet(w.privateKey);
  } catch { return null; }
}

export async function signTurn(agentId: string, turn: any): Promise<{ sig: string; signer: string } | null> {
  const w = getSigner(agentId);
  if (!w) return null;
  try {
    const sig = await w.signMessage(signedPayloadString(turn));
    return { sig, signer: w.address };
  } catch { return null; }
}
