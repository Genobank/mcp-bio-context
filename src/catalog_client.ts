/**
 * catalog_client.ts — the self-describing capability catalog for bio_invoke.
 *
 * The slim MCP surface (BIOFS_MCP_SLIM=1) collapses ~16 visible tools down to a
 * tiny base set + one `bio_invoke` dispatcher. bio_invoke needs a catalog of
 * what it can reach, with the routing + skill-gating metadata attached AS DATA:
 *
 *   - LOCAL_CAPS: this server's own handlers (resolve / stream / run_skill /
 *     workspace_*), expressed as capabilities. These work offline — no biofs-node
 *     /catalog endpoint required — so the slim surface is usable immediately.
 *   - remote caps: merged in from `${BIOFS_NODE_BASE}/catalog` when biofs-node
 *     publishes one (Campaign C/E node routes). Each carries its own
 *     dependencyContract.endpoint that bio_invoke dispatches to. Degrades to []
 *     when the endpoint is absent/unreachable, so nothing breaks before the node
 *     ships the route.
 *
 * Skill-gating: clinical / mutating / on-chain capabilities reference a skill
 * doc (skills/<skill>.SKILL.md). The doc's sha256 is the ack_token an agent must
 * echo back (skill_ack) before bio_invoke will dispatch — pinning the agent to
 * the CURRENT version of the safety doc.
 */

import axios from 'axios';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// dist/catalog_client.js -> package root -> skills/.  Works from src too.
const PKG_ROOT = path.resolve(__dirname, '..');
const SKILLS_DIR = path.join(PKG_ROOT, 'skills');

const BIOFS_NODE_BASE = (
  process.env.BIOFS_NODE_BASE || 'https://genobank.app/api_biofs_node'
).replace(/\/+$/, '');

// The catalog schema version THIS MCP build understands. If biofs-node advertises
// a higher schema_version, bio_invoke returns mcp_upgrade_required rather than
// dispatching against a contract it cannot interpret.
export const MCP_CATALOG_SCHEMA = 1;

export type CapKind = 'data' | 'compute' | 'payment' | 'workspace' | 'meta';

export interface Capability {
  capability: string; // stable id used by bio_invoke({capability})
  tool?: string; // local handler key (omitted for remote caps)
  dispatch: 'local' | 'remote';
  endpoint?: string; // remote only: dependencyContract.endpoint (path or same-origin URL)
  kind: CapKind;
  mutating: boolean;
  clinical: boolean;
  onchain?: boolean; // commits to an immutable on-chain anchor (drives the gated-reason message)
  gated: boolean; // requires a matching skill_ack before dispatch
  skill?: string; // skills/<skill>.SKILL.md base name
  description: string;
  not_for?: string[]; // routing guardrail: intents this capability is the WRONG tool for
  use_instead?: string; // capability to use instead when an intent is in not_for
}

// ── LOCAL capability registry (this server's own handlers) ───────────────────
// `tool` is the key into the localHandlers map wired in index.ts. `gated` marks
// the PHI-access / real-compute / clinical-verdict / on-chain capabilities.
export const LOCAL_CAPS: Capability[] = [
  {
    capability: 'load_manifest',
    tool: 'load_manifest',
    dispatch: 'local',
    kind: 'data',
    mutating: false,
    clinical: false,
    gated: false,
    description:
      'Fetch + fully verify a .bionft manifest (EIP-712 sig, deadline, hashes). Never returns raw bytes.'
  },
  {
    capability: 'resolve',
    tool: 'resolve',
    dispatch: 'local',
    kind: 'data',
    mutating: false,
    clinical: true,
    gated: true,
    skill: 'data-access',
    description:
      'Probe a BioCID against live 4-tier authorization. Returns authorized/payment_required/license_required/revoked. Never returns a storage URL or file bytes.',
    not_for: ['bulk-download', 'wgs-download', 'acmg-classification', 'variant-calling'],
    use_instead: 'run_skill'
  },
  {
    capability: 'stream_chunk',
    tool: 'stream_chunk',
    dispatch: 'local',
    kind: 'data',
    mutating: false,
    clinical: true,
    gated: true,
    skill: 'data-access',
    description:
      'REFUSED. Genomic bytes do not leave the vault through MCP. Use run_skill so compute stays next to the data.',
    not_for: ['bulk-download', 'wgs-download', 'whole-file-download'],
    use_instead: 'run_skill'
  },
  {
    capability: 'run_skill',
    tool: 'run_skill',
    dispatch: 'local',
    kind: 'compute',
    mutating: true,
    clinical: true,
    gated: true,
    skill: 'run-skill',
    description:
      'Execute a manifest-allowed skill in a NemoClaw sandbox next to the data. The data never leaves its bucket. Returns structured output + audit id.'
  },
  {
    capability: 'pay_x402',
    tool: 'pay_x402',
    dispatch: 'local',
    kind: 'payment',
    mutating: false, // prepares an UNSIGNED tx; never signs or broadcasts
    clinical: false,
    gated: false,
    description:
      'Prepare an unsigned x402 payment tx for commercial BioCID access. The MCP never signs or broadcasts; the user wallet does.'
  },
  {
    capability: 'ws_open',
    tool: 'ws_open',
    dispatch: 'local',
    kind: 'workspace',
    mutating: true,
    clinical: false,
    gated: false,
    description: 'Open or create a shared case workspace; returns header + ordered turn log + cursor.'
  },
  {
    capability: 'ws_read',
    tool: 'ws_read',
    dispatch: 'local',
    kind: 'workspace',
    mutating: false,
    clinical: false,
    gated: false,
    description: 'Read shared turns with seq > since_seq (how you see the other agent’s new turns).'
  },
  {
    capability: 'ws_append',
    tool: 'ws_append',
    dispatch: 'local',
    kind: 'workspace',
    mutating: true,
    clinical: false,
    gated: false,
    description: 'Append exactly one turn to the shared case (append-only, hash-chained, agent_id auto-stamped).'
  },
  {
    capability: 'ws_case',
    tool: 'ws_case',
    dispatch: 'local',
    kind: 'workspace',
    mutating: true,
    clinical: false,
    gated: false,
    description: 'Update the small shared case header with optimistic concurrency (expected_version).'
  },
  {
    capability: 'ws_lease',
    tool: 'ws_lease',
    dispatch: 'local',
    kind: 'workspace',
    mutating: true,
    clinical: false,
    gated: false,
    description: 'Advisory turn-taking lease on a named resource (claim/release). Not a hard lock.'
  },
  {
    capability: 'ws_classify',
    tool: 'ws_classify',
    dispatch: 'local',
    kind: 'workspace',
    mutating: true,
    clinical: true,
    gated: true,
    skill: 'clinical-assertion',
    description:
      'Record a structured clinical assertion (e.g. an ACMG classification) so the other agent’s call is machine-comparable.'
  },
  {
    capability: 'ws_consensus',
    tool: 'ws_consensus',
    dispatch: 'local',
    kind: 'workspace',
    mutating: false,
    clinical: false,
    gated: false,
    description: 'Compute cross-agent consensus from all workspace_classify claims.'
  },
  {
    capability: 'ws_replay',
    tool: 'ws_replay',
    dispatch: 'local',
    kind: 'workspace',
    mutating: false,
    clinical: false,
    gated: false,
    description: 'Return the full ordered turn log AND verify the hash chain end-to-end (tamper-evident).'
  },
  {
    capability: 'ws_anchor',
    tool: 'ws_anchor',
    dispatch: 'local',
    kind: 'workspace',
    mutating: true,
    clinical: false,
    onchain: true,
    gated: true,
    skill: 'anchor',
    description:
      'Record a digest of the case turn-log segment for on-chain (Sequentia) anchoring. Immutable once anchored.'
  },
  {
    capability: 'humanmark.verify',
    tool: 'humanmark_verify',
    dispatch: 'local',
    kind: 'data',
    mutating: false,
    clinical: false,
    gated: false,
    description:
      'Read ERC-8356 / C2PA / HumanMark provenance for a biocid or content commitment. Returns ownership, permissions, and the Bind digest check. Never returns file bytes.'
  },
  {
    capability: 'grant.prepare',
    tool: 'grant_prepare',
    dispatch: 'local',
    kind: 'data',
    mutating: false,
    clinical: false,
    gated: false,
    description:
      'Prepare an unsigned ERC-8356 READ grant to an AI agent (default: Claude agent). The MCP never signs or broadcasts.'
  }
];

// Capabilities always visible in the slim surface alongside the base tools.
export const META_CAPABILITIES = ['catalog'];

// ── Skill docs (sha256 == ack_token) ────────────────────────────────────────
export interface SkillDoc {
  uri: string;
  text: string | null;
  hash: string | null; // null when the doc is missing — there is NO ackable token
  missing: boolean;
}
const skillCache = new Map<string, SkillDoc>();

export function getSkillDoc(skill: string): SkillDoc {
  const cached = skillCache.get(skill);
  if (cached) return cached;
  // A remote catalog can name a skill; it must be a bare identifier so it cannot walk out of SKILLS_DIR.
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(skill))) {
    return { uri: 'invalid-skill-name', text: null, hash: null, missing: true };
  }
  const p = path.join(SKILLS_DIR, `${skill}.SKILL.md`);
  let doc: SkillDoc;
  try {
    const text = fs.readFileSync(p, 'utf8');
    const hash = '0x' + createHash('sha256').update(text, 'utf8').digest('hex');
    doc = { uri: `file://${p}`, text, hash, missing: false };
  } catch {
    // Fail CLOSED: a missing safety doc has NO valid ack_token. The gate must
    // refuse to dispatch rather than hand the model a guessable placeholder hash.
    doc = { uri: `file://${p}`, text: null, hash: null, missing: true };
  }
  skillCache.set(skill, doc);
  return doc;
}

// ── Remote catalog (biofs-node) ──────────────────────────────────────────────
let remoteCaps: Capability[] = [];
let remoteSchema: number | null = null;
let lastFetchMs = 0;

function normalizeRemoteCap(raw: any): Capability | null {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.capability || raw.name || '').trim();
  if (!name) return null;
  const endpoint =
    raw.endpoint ||
    raw.dependencyContract?.endpoint ||
    raw.dependency_contract?.endpoint;
  const mutating = !!(raw.mutating ?? raw.is_mutating);
  const clinical = !!(raw.clinical ?? raw.is_clinical);
  // SECURITY: the /catalog response is UN-VETTED network input (it is not
  // EIP-712 signed today, unlike .bionft manifests). A remote payload must only
  // be able to ADD gating, never lower it. Every remote capability is therefore
  // gated unconditionally — a remote `gated:false` is ignored. The skill doc is
  // pinned to a LOCAL file (the attacker cannot ship their own doc/hash); if the
  // node names a known local doc we honor it, otherwise we fall back to the
  // generic remote-dispatch doc. Missing doc => fail-closed in the gate.
  const declaredSkill = raw.skill || raw.skill_doc;
  const skill =
    declaredSkill && getSkillDoc(String(declaredSkill)).missing === false
      ? String(declaredSkill)
      : 'remote-dispatch';
  return {
    capability: name,
    dispatch: 'remote',
    endpoint: endpoint ? String(endpoint) : undefined,
    kind: (raw.kind as CapKind) || 'compute',
    mutating,
    clinical,
    onchain: !!(raw.onchain ?? raw.on_chain),
    gated: true, // non-negotiable for remote caps
    skill,
    description: String(raw.description || `Remote capability ${name}`),
    not_for: Array.isArray(raw.not_for) ? raw.not_for.map(String) : undefined,
    use_instead: raw.use_instead ? String(raw.use_instead) : undefined
  };
}

// ── Remote dispatch policy (secure default: OFF) ─────────────────────────────
// There is no live, signed biofs-node /catalog today, and an un-vetted catalog
// is the dispatcher's attack surface (catalog poisoning). Remote dispatch is
// therefore DISABLED unless the operator opts in via BIOFS_REMOTE_ALLOW:
//   unset / "0"        -> remote dispatch refused (local caps unaffected)
//   "1" / "*"          -> any same-origin biofs-node endpoint allowed
//   "/agent/x,/agent/y"-> only these path prefixes allowed (recommended)
export function remoteDispatchPolicy(): { enabled: boolean; prefixes: string[] } {
  const v = (process.env.BIOFS_REMOTE_ALLOW || '').trim();
  if (!v || v === '0' || v.toLowerCase() === 'false') return { enabled: false, prefixes: [] };
  if (v === '1' || v === '*' || v.toLowerCase() === 'true') return { enabled: true, prefixes: [] };
  return { enabled: true, prefixes: v.split(',').map(s => s.trim()).filter(Boolean) };
}

export async function fetchRemoteCatalog(): Promise<{
  ok: boolean;
  count: number;
  schema: number | null;
  detail?: string;
}> {
  try {
    const res = await axios.get(`${BIOFS_NODE_BASE}/catalog`, {
      timeout: 8000,
      maxRedirects: 0,
      validateStatus: () => true
    });
    if (res.status !== 200 || !res.data) {
      return { ok: false, count: 0, schema: remoteSchema, detail: `catalog status ${res.status}` };
    }
    const raw = Array.isArray(res.data.capabilities)
      ? res.data.capabilities
      : Array.isArray(res.data)
        ? res.data
        : [];
    remoteCaps = raw
      .map(normalizeRemoteCap)
      .filter((c: Capability | null): c is Capability => !!c && !!c.endpoint);
    if (typeof res.data.schema_version === 'number') remoteSchema = res.data.schema_version;
    lastFetchMs = Date.now();
    return { ok: true, count: remoteCaps.length, schema: remoteSchema };
  } catch (e: any) {
    return { ok: false, count: 0, schema: remoteSchema, detail: e?.message };
  }
}

export type SchemaState = 'current' | 'too_new' | 'needs_reparse' | 'unknown';

/**
 * Poll the lightweight version endpoint. `too_new` => the node's catalog schema
 * is ahead of this MCP build (caller surfaces mcp_upgrade_required).
 * `needs_reparse` => the version moved relative to our last full fetch (caller
 * refetches the catalog).
 */
export async function checkSchemaVersion(): Promise<SchemaState> {
  try {
    const res = await axios.get(`${BIOFS_NODE_BASE}/catalog/version`, {
      timeout: 5000,
      maxRedirects: 0,
      validateStatus: () => true
    });
    if (res.status !== 200) return 'unknown';
    const v = res.data?.schema_version;
    if (typeof v !== 'number') return 'unknown';
    if (v > MCP_CATALOG_SCHEMA) return 'too_new';
    if (remoteSchema !== null && v !== remoteSchema) return 'needs_reparse';
    return 'current';
  } catch {
    return 'unknown';
  }
}

export function remoteCatalogAgeMs(): number {
  return lastFetchMs ? Date.now() - lastFetchMs : Infinity;
}

// ── Merged catalog ───────────────────────────────────────────────────────────
// Local capabilities OVERRIDE any same-named remote entry: the handler stays
// in-process and a poisoned remote catalog can never re-point a local capability
// at an attacker endpoint.
export function getCatalog(): Capability[] {
  const byName = new Map<string, Capability>();
  for (const c of remoteCaps) byName.set(c.capability, c);
  for (const c of LOCAL_CAPS) byName.set(c.capability, c);
  return [...byName.values()];
}

export function findCap(name: string): Capability | null {
  return getCatalog().find(c => c.capability === name) || null;
}

/** A compact, model-facing listing for bio_invoke({capability:'catalog'}). */
export function listCapabilities(): any[] {
  return getCatalog()
    .map(c => ({
      capability: c.capability,
      kind: c.kind,
      mutating: c.mutating,
      clinical: c.clinical,
      gated: c.gated,
      skill: c.skill || null,
      dispatch: c.dispatch,
      not_for: c.not_for || [],
      use_instead: c.use_instead || null,
      description: c.description
    }))
    .sort((a, b) => a.capability.localeCompare(b.capability));
}

export { BIOFS_NODE_BASE };
