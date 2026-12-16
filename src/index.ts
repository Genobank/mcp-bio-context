#!/usr/bin/env node
/**
 * @genobank/mcp-bio-context
 *
 * MCP server exposing BioContext (.bionft) manifests to any MCP-aware LLM.
 * Wraps biorouter.genobank.app — never handles raw keys, never returns raw
 * files directly to the model (only via bio_stream_chunk with Range bounds).
 *
 * Configure in Claude Code / Cursor / etc:
 *
 *   ~/.claude.json → mcpServers:
 *     "bio-context": {
 *       "command": "npx",
 *       "args": ["-y", "@genobank/mcp-bio-context"],
 *       "env": { "BIOROUTER_URL": "https://biorouter.genobank.app" }
 *     }
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema
} from '@modelcontextprotocol/sdk/types.js';
import axios, { AxiosError } from 'axios';
import { ethers } from 'ethers';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { getIdentity, signTurn } from './identity.js';
import { wsClient } from './workspace.js';
import { handleBioInvoke, schemaHeartbeat, resolveSameOriginEndpoint } from './skill_gate.js';
import { fetchRemoteCatalog } from './catalog_client.js';
import { verifyHumanmark, prepareReadGrant } from './humanmark.js';

// ═══ CONFIG ══════════════════════════════════════════════════════════
const PKG_VERSION: string = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const BIOROUTER_URL =
  process.env.BIOROUTER_URL || 'https://biorouter.genobank.app';
const GENOCLAW_URL =
  process.env.GENOCLAW_URL || 'https://genoclaw.genobank.app';
const SEQUENTIA_CHAIN_ID = 15132025;
const BIODATA_ROUTER_ADDRESS =
  '0x678d668ECAB612390bF60F6eB04d9e9f5398f2F3';

// EIP-712 types must match api_biorouter_resolve.py and biofs-context/manifest.ts
const EIP712_DOMAIN = {
  name: 'GenoBank-BioContext',
  version: '1',
  chainId: SEQUENTIA_CHAIN_ID,
  verifyingContract: BIODATA_ROUTER_ADDRESS
};

const EIP712_TYPES = {
  BioContext: [
    { name: 'caseId', type: 'string' },
    { name: 'kind', type: 'string' },
    { name: 'owner', type: 'address' },
    { name: 'agentId', type: 'string' },
    { name: 'consent', type: 'Consent' },
    { name: 'skillsAllowHash', type: 'bytes32' },
    { name: 'skillsDenyHash', type: 'bytes32' },
    { name: 'assetsRoot', type: 'bytes32' },
    { name: 'narrativeHash', type: 'bytes32' },
    { name: 'loaderEndpoint', type: 'string' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' }
  ],
  Consent: [
    { name: 'bioPilId', type: 'uint8' },
    { name: 'commercial', type: 'bool' },
    { name: 'expiresAt', type: 'uint64' },
    { name: 'deniedPurposesHash', type: 'bytes32' }
  ]
};

// ═══ SESSION STATE (in-memory only — NEVER on disk) ══════════════════
interface Session {
  wallet: string;
  signature: string; // ECDSA of "I want to proceed"
  expiresAt: number;
  // Loaded manifest cache (invalidated on wallet change)
  manifests: Map<string, any>;
}

// Keyed by wallet so a single process can hold more than one identity without
// the second bio_authenticate clobbering the first (the documented singleton
// bug). In the subscription-CLI model each LLM runs its OWN stdio instance, so
// there is normally one session here; the map future-proofs an HTTP transport.
const sessions = new Map<string, Session>();
let activeWallet: string | null = null;

function setSession(s: Session): void {
  sessions.set(s.wallet, s);
  activeWallet = s.wallet;
}

function currentSession(): Session | null {
  if (!activeWallet) return null;
  const s = sessions.get(activeWallet);
  if (!s) return null;
  if (s.expiresAt < Math.floor(Date.now() / 1000)) {
    sessions.delete(activeWallet);
    activeWallet = null;
    return null;
  }
  return s;
}

// Opt-in: let an unattended agent resolve REAL consented data using the
// operator's stored session (the operator authorizes the agents to read on its
// behalf; biorouter still enforces 4-tier consent + GDPR revocation). OFF by
// default — without BIOFS_AUTORESOLVE=1 the agents stay at the methodology level
// and no raw bytes can leave. Routing real clinical data to a third-party model
// (e.g. xAI/Grok) is a BAA/PHI decision the operator makes by enabling this.
function tryAutoSession(): void {
  if (process.env.BIOFS_AUTORESOLVE !== '1') return;
  if (currentSession()) return;
  try {
    const credPath = process.env.BIOFS_CREDENTIALS || path.join(os.homedir(), '.biofs', 'credentials.json');
    if (!fs.existsSync(credPath)) return;
    const j = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    const sig = j.user_signature || j.signature;
    const wallet = j.wallet_address || j.wallet;
    if (!sig || !wallet) return;
    setSession({
      wallet: ethers.getAddress(wallet),
      signature: sig,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      manifests: new Map()
    });
  } catch { /* stay unauthenticated */ }
}

function requireSession(): Session {
  tryAutoSession();
  const s = currentSession();
  if (!s) {
    throw new Error(
      'Not authenticated. Call bio_authenticate first (or set BIOFS_AUTORESOLVE=1 to use the operator session).'
    );
  }
  return s;
}

// ═══ HELPERS ═════════════════════════════════════════════════════════
function hashStringArray(arr: string[]): string {
  const sorted = [...arr].sort();
  return ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(sorted)));
}

// A string that names or opens a storage object (GCS, S3, R2, Azure Blob) is never shown to a model or a person:
// the biocid is the only name for the bytes (biofs-node resolves it behind the consent gate).
const STORAGE_SCHEME = /^(gs|s3|r2):\/\//i;
const STORAGE_HOST_OR_SIG = new RegExp([
  'storage\\.googleapis\\.com', 'storage\\.cloud\\.google\\.com', 'X-Goog-Signature',
  '[a-z0-9.-]+\\.amazonaws\\.com', 'X-Amz-(Signature|Credential|Security-Token)',
  '[a-z0-9.-]+\\.r2\\.cloudflarestorage\\.com', '[a-z0-9-]+\\.r2\\.dev',
  '[a-z0-9-]+\\.blob\\.core\\.windows\\.net', '[?&]sig=[A-Za-z0-9%]{20,}'
].join('|'), 'i');
const isStorageString = (v: string) => STORAGE_SCHEME.test(v) || STORAGE_HOST_OR_SIG.test(v);

function stripStoragePayload(obj: any): any {
  if (obj == null || typeof obj !== 'object') {
    if (typeof obj === 'string' && isStorageString(obj)) return undefined;
    return obj;
  }
  if (Array.isArray(obj)) return obj.map(stripStoragePayload);
  const banned = /^(gs_uri|gcs_path|gcs_bucket|output_gs_uri|dest_gs_uri|vcf_gs_uri|dtc_gs_uri|signed_url|presigned|presigned_url|presigned_get|presigned_put|upload_url|storage_url|storage_uri|bucket|object_name|dest_bucket|dest_prefix|contentB64|content_b64|r2_(uri|key|bucket|path)|s3_(uri|key|bucket|path))$/i;
  const out: any = {};
  for (const [k, v] of Object.entries(obj)) {
    if (banned.test(k)) continue;
    if (typeof v === 'string' && isStorageString(v)) continue;
    const child = stripStoragePayload(v);
    if (child !== undefined) out[k] = child;
  }
  return out;
}

function toolError(message: string, details?: any): string {
  return JSON.stringify(stripStoragePayload({ error: message, details }));
}

function toolResult(payload: any): string {
  return JSON.stringify(stripStoragePayload(payload));
}

// ── Input validation (defense in depth) ──────────────────────────────────────
// MCP does not enforce a tool's inputSchema at runtime, so every value a model
// supplies is validated here before it reaches a URL or the BioOS job payload.
// The BioRouter/BioOS server must validate too; these checks stop hostile values
// (shell metacharacters, whitespace-delimited instructions, prototype-pollution
// keys, oversized payloads) at the edge and keep the job `prompt` a bare identifier.
const CASE_ID_RE = /^[A-Z]{2}\d{2}-\d{6}$/;
const WALLET_RE = /^0x[a-fA-F0-9]{40}$/;
const SKILL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BIOCID_RE = /^biocid:\/\/[A-Za-z0-9._~:@\/%+=,-]{1,512}$/;
const BYTES32_RE = /^0x[a-fA-F0-9]{64}$/;
const MANIFEST_CID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ARGS_BYTES = 64 * 1024;
const MAX_ARGS_DEPTH = 6;

function checkSkillArgs(v: any, depth = 0): string | null {
  if (depth > MAX_ARGS_DEPTH) return 'args nested too deeply';
  if (v === null || typeof v !== 'object') return null;
  if (!Array.isArray(v)) {
    for (const k of Object.keys(v)) {
      if (FORBIDDEN_KEYS.has(k)) return `args contains forbidden key "${k}"`;
    }
  }
  for (const x of Array.isArray(v) ? v : Object.values(v)) {
    const e = checkSkillArgs(x, depth + 1);
    if (e) return e;
  }
  return null;
}

// A manifest_url the model supplies must stay on the configured BioRouter origin
// (or a host the operator allow-lists in BIO_MANIFEST_HOSTS). Otherwise a
// prompt-injected agent could use this process to probe the researcher's localhost
// and internal network (SSRF), or pull a self-signed manifest from an attacker host
// and have it reported as "verified".
function manifestUrlError(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return 'manifest_url is not a valid URL'; }
  const routerHost = new URL(BIOROUTER_URL).host.toLowerCase();
  const routerIsHttp = BIOROUTER_URL.startsWith('http://');
  const okProto = u.protocol === 'https:' || (u.protocol === 'http:' && routerIsHttp && u.host.toLowerCase() === routerHost);
  if (!okProto) return 'manifest_url must use https';
  if (u.username || u.password) return 'manifest_url must not contain credentials';
  const allowed = new Set<string>([routerHost]);
  for (const h of (process.env.BIO_MANIFEST_HOSTS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean)) allowed.add(h);
  if (!allowed.has(u.host.toLowerCase())) {
    return `manifest_url host "${u.host}" is not the configured BioRouter (${routerHost}); the operator can allow another with BIO_MANIFEST_HOSTS`;
  }
  return null;
}

// Reject malformed manifests before any property is read (a hostile or buggy
// server must produce a clear error, never a crash or a half-trusted object).
function manifestShapeError(m: any): string | null {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return 'manifest is not a JSON object';
  const msg = m.message;
  if (!msg || typeof msg !== 'object') return 'manifest.message is missing';
  if (!Number.isFinite(Number(msg.deadline))) return 'manifest.message.deadline is missing';
  if (!msg.consent || typeof msg.consent !== 'object') return 'manifest.message.consent is missing';
  if (typeof msg.owner !== 'string' || !WALLET_RE.test(msg.owner)) return 'manifest.message.owner is not a wallet address';
  for (const k of ['skillsAllow', 'skillsDeny', 'deniedPurposes', 'assets']) {
    if (m[k] !== undefined && !Array.isArray(m[k])) return `manifest.${k} must be an array`;
  }
  return null;
}

// ── Manifest cryptography (what the patient's signature actually commits to) ────────────
const sha256 = (b: Buffer | string): Buffer => createHash('sha256').update(b).digest();
const ZERO_ROOT = '0x' + '0'.repeat(64);
const MAX_MANIFEST_ASSETS = 100;
const MAX_PROOF_DEPTH = 10;

// Leaf = sha256 of the canonical JSON of the asset (same field order as the signer, biofs-cli manifest.ts).
function assetLeafHash(a: any): string {
  return sha256(JSON.stringify({
    biocid: a.biocid,
    contentHash: a.contentHash,
    fileType: a.fileType,
    labPermittee: a.labPermittee,
    sizeBytes: a.sizeBytes,
    streamOnly: a.streamOnly
  })).toString('hex');
}

// Membership proof against the signed assetsRoot. The reference builder pairs nodes by position but a
// proof carries no left/right bit, so both orders are tried at each level (bounded depth, hash-only).
function merkleProofValid(asset: any, proof: any, root: string): boolean {
  if (!Array.isArray(proof) || proof.length > MAX_PROOF_DEPTH) return false;
  const sibs = proof.map((x: any) => String(x).replace(/^0x/, '').toLowerCase());
  if (sibs.some((x: string) => !/^[0-9a-f]{64}$/.test(x))) return false;
  const want = String(root).replace(/^0x/, '').toLowerCase();
  const walk = (h: string, i: number): boolean => {
    if (i === sibs.length) return h === want;
    const a = sha256(Buffer.concat([Buffer.from(h, 'hex'), Buffer.from(sibs[i], 'hex')])).toString('hex');
    if (walk(a, i + 1)) return true;
    const b = sha256(Buffer.concat([Buffer.from(sibs[i], 'hex'), Buffer.from(h, 'hex')])).toString('hex');
    return walk(b, i + 1);
  };
  return walk(assetLeafHash(asset), 0);
}

// ── Workspace tools: the biofs-node workspace backend has no authentication, so they are opt-in ──
const WORKSPACE_ENABLED = process.env.BIOFS_WORKSPACE === '1';
const WS_CASE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const WS_RES_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,127}$/;
function wsGate(args: any): string | null {
  if (!WORKSPACE_ENABLED) {
    return toolError('Workspace tools are disabled: the workspace backend has no authentication yet. Set BIOFS_WORKSPACE=1 to opt in, for public or test cases only.');
  }
  if (args.case_id !== undefined && !WS_CASE_RE.test(String(args.case_id))) return toolError('case_id has an invalid format');
  if (args.resource !== undefined && !WS_RES_RE.test(String(args.resource))) return toolError('resource has an invalid format');
  if (Buffer.byteLength(JSON.stringify(args)) > 128 * 1024) return toolError('arguments too large (max 128 KB)');
  return null;
}

async function biorouter(path: string, method: 'GET' | 'POST', body?: any, headers?: Record<string, string>) {
  try {
    const res = await axios({
      method,
      url: `${BIOROUTER_URL}${path}`,
      data: body,
      headers,
      timeout: 30000,
      maxRedirects: 0,
      validateStatus: () => true // let us see 4xx bodies
    });
    return { status: res.status, data: res.data };
  } catch (e) {
    const ax = e as AxiosError;
    return {
      status: 500,
      data: { error: 'biorouter_unreachable', detail: ax.message }
    };
  }
}

// ═══ TOOL DEFINITIONS ════════════════════════════════════════════════
const TOOLS = [
  {
    name: 'bio_discover',
    description:
      'Look up a Cancer Digital Twin (or other BioContext) by case ID or owner wallet. ' +
      'Returns the un-gated narrative (.bio.md) and a URL to fetch the signed .bionft manifest. ' +
      'Calling this is FREE and does NOT require the host wallet to be connected.',
    inputSchema: {
      type: 'object',
      properties: {
        caseId: { type: 'string', pattern: '^[A-Z]{2}\\d{2}-\\d{6}$' },
        wallet: { type: 'string', pattern: '^0x[a-fA-F0-9]{40}$' }
      }
    }
  },
  {
    name: 'bio_authenticate',
    description:
      'Establish a wallet session with biorouter. The host must provide an ECDSA signature of ' +
      '"I want to proceed" — typically obtained from a connected browser wallet (MetaMask/BioWallet). ' +
      'This signature authenticates subsequent tool calls for the session (default TTL 3600s). ' +
      'The signature is kept in MCP server memory only and NEVER written to disk.',
    inputSchema: {
      type: 'object',
      properties: {
        user_signature: {
          type: 'string',
          pattern: '^0x[a-fA-F0-9]{130}$',
          description: 'ECDSA sig of the canonical message "I want to proceed"'
        },
        ttl_seconds: {
          type: 'integer',
          minimum: 60,
          maximum: 86400,
          default: 3600
        }
      },
      required: ['user_signature']
    }
  },
  {
    name: 'bio_load_manifest',
    description:
      'Fetch and verify a .bionft manifest: EIP-712 signature against the pinned domain, deadline, consent expiry, skill/purpose hashes, asset Merkle proofs, and the narrative hash when the manifest carries the text. ' +
      'Returns the verified manifest plus a skills registry the LLM can use. NEVER returns raw bytes.',
    inputSchema: {
      type: 'object',
      properties: {
        case_id: { type: 'string' },
        manifest_url: { type: 'string', format: 'uri' }
      }
    }
  },
  {
    name: 'bio_resolve',
    description:
      'Probe a single BioCID against the live 4-tier authorization at biorouter. ' +
      'Returns one of: authorized, payment_required (x402 price + contract), ' +
      'license_required (owner must grant), revoked (GDPR Art.17 — do not retry). ' +
      'Never returns a storage URL or file bytes. Use bio_run_skill for compute next to the data.',
    inputSchema: {
      type: 'object',
      properties: {
        biocid: { type: 'string' },
        purpose: {
          type: 'string',
          description: 'Must be one of the manifest skillsAllow values'
        },
        manifest_cid: { type: 'string' }
      },
      required: ['biocid', 'purpose']
    }
  },
  {
    name: 'bio_humanmark_verify',
    description:
      'Read ERC-8356 Content Credentials and C2PA / HumanMark tags for a biocid or content commitment. ' +
      'Returns ownership (attestor / owner wallet), permissions (grant status, revocable), and provenance ' +
      '(content commitment, Bind digest, SNP bloom present/absent). NEVER returns file bytes.',
    inputSchema: {
      type: 'object',
      properties: {
        biocid: { type: 'string' },
        content_commitment: { type: 'string' },
        grant_id: { type: 'string' },
        sidecar: { type: 'object', description: 'C2PA assertion sidecar JSON (org.ethereum.token-binding)' },
        prove_bundle: { type: 'object', description: 'HumanMark 1.0.0 prove bundle' }
      }
    }
  },
  {
    name: 'bio_stream_chunk',
    description:
      'REFUSED. Genomic bytes do not leave the vault through MCP. Use bio_run_skill so compute runs next to the data. Never returns base64 or a storage URL.',
    inputSchema: {
      type: 'object',
      properties: {
        biocid: { type: 'string' },
        range_start: { type: 'integer', minimum: 0 },
        range_end: { type: 'integer', minimum: 0 },
        purpose: { type: 'string' }
      },
      required: ['biocid', 'range_start', 'range_end', 'purpose']
    }
  },
  {
    name: 'bio_run_skill',
    description:
      'Execute a manifest-allowed skill inside a NemoClaw sandbox on GenoBank infrastructure. ' +
      'The data never leaves its storage bucket. Returns structured skill output. ' +
      'Must be in the manifest skillsAllow list.',
    inputSchema: {
      type: 'object',
      properties: {
        skill: { type: 'string' },
        biocid: { type: 'string' },
        args: { type: 'object' }
      },
      required: ['skill', 'biocid']
    }
  },
  {
    name: 'bio_pay_x402',
    description:
      'Prepare an unsigned x402 payment transaction for commercial BioCID access. ' +
      'MCP server NEVER signs or broadcasts. Returns the unsigned tx for the user wallet to sign.',
    inputSchema: {
      type: 'object',
      properties: {
        biocid_hash: { type: 'string', pattern: '^0x[a-fA-F0-9]{64}$' },
        price_wei: { type: 'string' }
      },
      required: ['biocid_hash', 'price_wei']
    }
  },
  // ═══ SHARED INTRA-LLM WORKSPACE ════════════════════════════════════
  // Two LLM clients (Claude Code + Grok Build) co-work ONE case via these
  // tools. The conversation lives server-side in biofs-node (append-only,
  // hash-chained). Each turn is auto-stamped with THIS server's agent_id +
  // model provenance, so the record is content-addressed and reproducible.
  {
    name: 'workspace_open',
    description:
      'Open (or create) a shared case workspace by case_id. Returns the case header plus the ' +
      'full ordered turn log and a cursor (the highest seq). Call this first; then use ' +
      'workspace_read with since_seq=cursor to pull only NEW turns the other agent added.',
    inputSchema: {
      type: 'object',
      properties: {
        case_id: { type: 'string' },
        init: {
          type: 'object',
          description: 'Optional header fields when creating: title, owner_wallet, biocids[]',
          properties: {
            title: { type: 'string' },
            owner_wallet: { type: 'string' },
            biocids: { type: 'array', items: { type: 'string' } }
          }
        }
      },
      required: ['case_id']
    }
  },
  {
    name: 'workspace_read',
    description:
      'Read shared turns with seq > since_seq, in order. This is how you SEE the other agent\'s ' +
      'new contributions and hydrate the conversation without re-sending it. Returns {turns, cursor}.',
    inputSchema: {
      type: 'object',
      properties: {
        case_id: { type: 'string' },
        since_seq: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 5000, default: 500 }
      },
      required: ['case_id']
    }
  },
  {
    name: 'workspace_append',
    description:
      'Append EXACTLY ONE turn to the shared case (append-only, never overwrites). Cite every ' +
      'data-backed claim in refs[] as {biocid, content_hash, kind}. Your agent_id and model are ' +
      'stamped automatically; do not set them. biofs-node assigns the seq and hash-chains the turn.',
    inputSchema: {
      type: 'object',
      properties: {
        case_id: { type: 'string' },
        role: { type: 'string', description: 'e.g. analysis, rebuttal, question, proposal, summary' },
        content: { type: 'string' },
        refs: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              biocid: { type: 'string' },
              content_hash: { type: 'string' },
              kind: { type: 'string' }
            }
          }
        },
        tool_calls: { type: 'array', items: { type: 'object' } },
        tool_results: { type: 'array', items: { type: 'object' } },
        meta: { type: 'object' }
      },
      required: ['case_id', 'content']
    }
  },
  {
    name: 'workspace_case',
    description:
      'Update the small shared case header (title/status/biocids/active_editor) with optimistic ' +
      'concurrency. Pass expected_version (from workspace_open/read). On version mismatch you get ' +
      'conflict=true; re-read and retry. Use this for shared scalars, NOT for the conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        case_id: { type: 'string' },
        patch: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            status: { type: 'string' },
            active_editor: { type: 'string' },
            biocids: { type: 'array', items: { type: 'string' } }
          }
        },
        expected_version: { type: 'integer', minimum: 0 }
      },
      required: ['case_id', 'patch', 'expected_version']
    }
  },
  {
    name: 'workspace_lease',
    description:
      'Advisory turn-taking lease on a named resource (e.g. "<case_id>:impression"). Claim before ' +
      'drafting a shared field; if held_by the other agent, propose instead of overwriting. Not a ' +
      'hard lock. Holder is your agent_id. action: claim | release.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['claim', 'release'], default: 'claim' },
        resource: { type: 'string' },
        ttl_sec: { type: 'integer', minimum: 5, maximum: 3600, default: 60 }
      },
      required: ['resource']
    }
  },
  {
    name: 'workspace_classify',
    description:
      'Record a STRUCTURED assertion (e.g. an ACMG variant classification) so the other agent\'s ' +
      'call is machine-comparable. Use this in addition to a prose turn when you reach a verdict. ' +
      'subject identifies what you are classifying (e.g. an HGVS string or biocid); classification ' +
      'is your verdict; include the ACMG criteria you invoked and your confidence (0-1). Your ' +
      'agent_id + model are stamped automatically. Cite the data in refs[].',
    inputSchema: {
      type: 'object',
      properties: {
        case_id: { type: 'string' },
        subject: { type: 'string', description: 'What is being classified (HGVS, gene:variant, or biocid)' },
        classification: { type: 'string', description: 'e.g. Pathogenic | Likely pathogenic | VUS | Likely benign | Benign' },
        criteria: { type: 'array', items: { type: 'string' }, description: 'ACMG/AMP criteria invoked, e.g. ["PVS1","PM2"]' },
        strength: { type: 'string', description: 'optional combined-strength note' },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
        rationale: { type: 'string', description: 'brief justification (becomes the turn content)' },
        refs: {
          type: 'array',
          items: { type: 'object', properties: { biocid: { type: 'string' }, content_hash: { type: 'string' }, kind: { type: 'string' } } }
        }
      },
      required: ['case_id', 'subject', 'classification']
    }
  },
  {
    name: 'workspace_consensus',
    description:
      'Compute cross-agent consensus from all workspace_classify claims: per-subject agreement, ' +
      'the confidence-weighted consensus call, where the agents DISAGREE, and the overall ' +
      'agreement_rate. Call this to see whether you and the other agent converged.',
    inputSchema: {
      type: 'object',
      properties: { case_id: { type: 'string' } },
      required: ['case_id']
    }
  },
  {
    name: 'workspace_replay',
    description:
      'Return the full ordered turn log AND verify the hash chain end-to-end (chain_valid, ' +
      'break_at_seq). This is the reproducible, tamper-evident record a third party can audit.',
    inputSchema: {
      type: 'object',
      properties: { case_id: { type: 'string' } },
      required: ['case_id']
    }
  },
  {
    name: 'workspace_anchor',
    description:
      'Record a digest of the case turn-log segment for on-chain anchoring (stage B). Returns the ' +
      'segment_hash and head; the Sequentia transaction is wired in a later stage (anchored:false).',
    inputSchema: {
      type: 'object',
      properties: {
        case_id: { type: 'string' },
        up_to_seq: { type: 'integer', minimum: 1 }
      },
      required: ['case_id']
    }
  },
  // ═══ SLIM SINGLE DISPATCHER ════════════════════════════════════════
  // With BIOFS_MCP_SLIM=1 the visible tool budget collapses to the base set
  // (bio_discover, bio_authenticate) + this one dispatcher. bio_invoke routes
  // to every other capability through four gates (schema / routing-guardrail /
  // skill-ack / dispatch). The underlying handlers still enforce session,
  // manifest, and 4-tier consent; bio_invoke only ADDS gating.
  {
    name: 'bio_invoke',
    description:
      'Single skill-gated dispatcher for all non-discovery capabilities. ' +
      "Call bio_invoke({capability:'catalog'}) first to list capabilities (each carries kind/mutating/clinical/gated/not_for/use_instead AS DATA). " +
      'Then bio_invoke({capability, args, intent?, skill_ack?}). Gated (clinical/compute/on-chain) capabilities first return {status:"needs_skill", skill_text, ack_token}; read the skill, then re-call with skill_ack=ack_token. ' +
      'A capability that is the wrong tool for your intent returns {status:"wrong_tool", use_instead}.',
    inputSchema: {
      type: 'object',
      properties: {
        capability: {
          type: 'string',
          description: "Capability id, or 'catalog' to list all capabilities"
        },
        args: {
          type: 'object',
          description: 'Arguments for the target capability (same shape as the underlying tool)'
        },
        intent: {
          type: 'string',
          description: 'Optional: your analytical intent. If it matches the capability not_for list you get routed to the right tool.'
        },
        skill_ack: {
          type: 'string',
          description: 'For gated capabilities: the ack_token returned by the prior needs_skill response (the current skill-doc hash).'
        }
      },
      required: ['capability']
    }
  }
];

// Tools always visible even in the slim surface (free/discovery + the dispatcher).
const SLIM_TOOL_NAMES = new Set(['bio_discover', 'bio_authenticate', 'bio_invoke']);

// ═══ TOOL HANDLERS ═══════════════════════════════════════════════════
async function handle_bio_discover(args: any): Promise<string> {
  const { caseId, wallet } = args;
  if (!caseId && !wallet) {
    return toolError('Must provide at least caseId or wallet');
  }
  if (caseId !== undefined && !CASE_ID_RE.test(String(caseId))) {
    return toolError('caseId must look like AB12-123456');
  }
  if (wallet !== undefined && !WALLET_RE.test(String(wallet))) {
    return toolError('wallet must be a 0x address (42 characters)');
  }

  const qs = new URLSearchParams();
  if (caseId) qs.set('case_id', caseId);
  if (wallet) qs.set('wallet', wallet);

  const manifestUrl = `${BIOROUTER_URL}/api_biorouter/manifest?${qs}`;
  const { status, data } = await biorouter(
    `/api_biorouter/manifest?${qs}`,
    'GET'
  );

  if (status === 404) {
    return toolError('No BioContext found for those parameters');
  }
  if (status >= 400) {
    return toolError(`biorouter returned ${status}`, data);
  }

  const msg = data && typeof data === 'object' ? data.message : null;
  if (!msg || typeof msg !== 'object' || !msg.owner) {
    return toolError(
      'No BioContext manifest at this BIOROUTER_URL (expected JSON with message.owner). '
        + 'Set BIOROUTER_URL=https://biorouter.genobank.app — https://bioip.genobank.app is the HTML app.',
      { status, host: BIOROUTER_URL, keys: data && typeof data === 'object' ? Object.keys(data).slice(0, 12) : typeof data }
    );
  }

  if (!WALLET_RE.test(String(msg.owner))) {
    return toolError('BioRouter returned a manifest whose owner is not a wallet address; refusing to continue');
  }

  const narrativeUrl = caseId
    ? `${GENOCLAW_URL}/cancer-map/${msg.owner}/${encodeURIComponent(String(caseId).toLowerCase())}.bio.md`
    : `${GENOCLAW_URL}/cancer-map/${wallet}/`;

  let narrativeText = '';
  try {
    const n = await axios.get(narrativeUrl, { timeout: 10000, maxRedirects: 0, maxContentLength: 256 * 1024 });
    if (typeof n.data === 'string' && n.data.length < 32000) {
      narrativeText = n.data;
    }
  } catch {
    // Narrative is optional — absence is not an error
  }

  return toolResult({
    narrativeUrl,
    narrativeText,
    manifestUrl,
    owner: msg.owner,
    agentId: msg.agentId,
    chain: `Sequentia (id ${SEQUENTIA_CHAIN_ID})`,
    consentSummary: `BioPIL #${msg.consent?.bioPilId} ${msg.consent?.commercial ? 'COMMERCIAL' : 'non-commercial'} — expires ${msg.consent?.expiresAt ? new Date(msg.consent.expiresAt * 1000).toISOString() : 'unknown'}`
  });
}

async function handle_bio_authenticate(args: any): Promise<string> {
  const { user_signature, ttl_seconds = 3600 } = args;
  if (!Number.isInteger(ttl_seconds) || ttl_seconds < 60 || ttl_seconds > 86400) {
    return toolError('ttl_seconds must be an integer between 60 and 86400');
  }

  // Recover wallet from signature (locally — no RPC)
  let wallet: string;
  try {
    wallet = ethers.verifyMessage('I want to proceed', user_signature);
  } catch (e: any) {
    return toolError(`Invalid signature: ${e.message}`);
  }

  const newSession: Session = {
    wallet: ethers.getAddress(wallet),
    signature: user_signature,
    expiresAt: Math.floor(Date.now() / 1000) + ttl_seconds,
    manifests: new Map()
  };
  setSession(newSession);

  return toolResult({
    wallet: newSession.wallet,
    expiresIn: ttl_seconds,
    sessionExpires: new Date(newSession.expiresAt * 1000).toISOString()
  });
}

async function handle_bio_load_manifest(args: any): Promise<string> {
  const { case_id, manifest_url } = args;

  const url =
    manifest_url ||
    (case_id
      ? `${BIOROUTER_URL}/api_biorouter/manifest?case_id=${encodeURIComponent(case_id)}`
      : null);
  if (!url) return toolError('Provide case_id or manifest_url');
  if (manifest_url) {
    const bad = manifestUrlError(String(manifest_url));
    if (bad) return toolError(bad);
  }

  let manifest: any;
  try {
    // No redirects (they could leave the allow-listed host), bounded size, 2xx only.
    const { data } = await axios.get(url, {
      timeout: 20000,
      maxRedirects: 0,
      maxContentLength: 1_000_000,
      validateStatus: (st: number) => st >= 200 && st < 300
    });
    manifest = data;
  } catch (e: any) {
    // Deliberately generic: a raw network error text would let an injected agent
    // distinguish "port closed" from "host unreachable" (a probing oracle).
    return toolError('Manifest fetch failed', { reason: e && e.response ? `HTTP ${e.response.status}` : 'network error' });
  }
  const shapeErr = manifestShapeError(manifest);
  if (shapeErr) return toolError(`Manifest rejected: ${shapeErr}`);

  const errors: string[] = [];
  const now = Math.floor(Date.now() / 1000);
  if (manifest.message.deadline < now) errors.push('manifest expired');

  // Hashes
  const sa = hashStringArray(manifest.skillsAllow || []);
  if (sa !== manifest.message.skillsAllowHash)
    errors.push('skillsAllow hash mismatch');
  const sd = hashStringArray(manifest.skillsDeny || []);
  if (sd !== manifest.message.skillsDenyHash)
    errors.push('skillsDeny hash mismatch');
  const dp = hashStringArray(manifest.deniedPurposes || []);
  if (dp !== manifest.message.consent.deniedPurposesHash)
    errors.push('deniedPurposes hash mismatch');

  // Consent window.
  const consentExp = Number(manifest.message.consent.expiresAt);
  if (consentExp > 0 && consentExp < now) errors.push('consent expired');

  // Domain: always verify against the PINNED BioContext domain, never one the manifest supplies.
  if (manifest.domain && typeof manifest.domain === 'object') {
    const d = manifest.domain;
    if (
      d.name !== EIP712_DOMAIN.name ||
      d.version !== EIP712_DOMAIN.version ||
      Number(d.chainId) !== Number(EIP712_DOMAIN.chainId) ||
      String(d.verifyingContract).toLowerCase() !== String(EIP712_DOMAIN.verifyingContract).toLowerCase()
    ) {
      errors.push('manifest.domain differs from the pinned BioContext domain');
    }
  }

  // Assets: each one must prove membership in the signed assetsRoot (otherwise the asset list is unsigned).
  const manifestAssets: any[] = Array.isArray(manifest.assets) ? manifest.assets : [];
  let merkleState = 'n/a (manifest lists no assets)';
  if (manifestAssets.length > MAX_MANIFEST_ASSETS) {
    errors.push(`manifest lists ${manifestAssets.length} assets (max ${MAX_MANIFEST_ASSETS})`);
    merkleState = 'failed';
  } else if (manifestAssets.length === 0) {
    if (String(manifest.message.assetsRoot).toLowerCase() !== ZERO_ROOT) {
      errors.push('assetsRoot is not the empty root but the manifest lists no assets');
      merkleState = 'failed';
    }
  } else {
    let bad = 0;
    for (const a of manifestAssets) {
      if (!a || typeof a !== 'object' || !merkleProofValid(a, a.merkleProof, manifest.message.assetsRoot)) {
        bad++;
        errors.push(`merkle proof failed for ${String(a && a.biocid).slice(0, 120)}`);
      }
    }
    merkleState = bad ? 'failed' : 'verified';
  }

  // Narrative: bound to the signature by narrativeHash when the manifest carries the text.
  let narrativeState = 'not provided by the manifest';
  if (typeof manifest.narrative === 'string') {
    if ('0x' + sha256(manifest.narrative).toString('hex') !== String(manifest.message.narrativeHash).toLowerCase()) {
      errors.push('narrativeHash mismatch');
      narrativeState = 'failed';
    } else {
      narrativeState = 'verified';
    }
  }

  // Signature
  let recovered = 'unknown';
  if (manifest.signature) {
    try {
      recovered = ethers.verifyTypedData(
        EIP712_DOMAIN,
        EIP712_TYPES,
        manifest.message,
        manifest.signature
      );
      if (recovered.toLowerCase() !== manifest.message.owner.toLowerCase()) {
        errors.push(`signer mismatch: ${recovered} vs ${manifest.message.owner}`);
      }
    } catch (e: any) {
      errors.push(`sig verify threw: ${e.message}`);
    }
  } else {
    errors.push('no signature');
  }

  const verified = errors.length === 0;

  // Cache in session if authenticated
  const cacheSession = currentSession();
  if (cacheSession && verified) {
    cacheSession.manifests.set(manifest.message.caseId, manifest);
  }

  return toolResult({
    verified,
    verifyErrors: errors,
    trust:
      '"verified" means the EIP-712 signature matches manifest.owner and the skill/purpose hashes match. ' +
      'It does not by itself prove that owner is the legitimate owner of the dataset; treat the result of bio_resolve (BioRouter) as the authority on ownership and consent.',
    checks: {
      domain: 'pinned (never taken from the manifest)',
      assetsMerkleProofs: merkleState,
      narrativeHash: narrativeState,
      consentExpiry: consentExp > 0 ? 'checked' : 'no expiry set',
      skillsAndPurposeHashes: 'checked'
    },
    caseId: manifest.message.caseId,
    owner: manifest.message.owner,
    recovered,
    consent: {
      bioPilId: manifest.message.consent.bioPilId,
      commercial: manifest.message.consent.commercial,
      expiresAt: manifest.message.consent.expiresAt,
      revocable: manifest.message.consent.bioPilId !== 9 // BioPIL #9 = permanent family inheritance
    },
    skillsAllow: manifest.skillsAllow || [],
    skillsDeny: manifest.skillsDeny || [],
    deniedPurposes: manifest.deniedPurposes || [],
    assets: (manifest.assets || []).map((a: any) => ({
      biocid: a.biocid,
      fileType: a.fileType,
      labPermittee: a.labPermittee,
      sizeBytes: a.sizeBytes,
      streamOnly: a.streamOnly
    }))
  });
}

async function handle_bio_resolve(args: any): Promise<string> {
  const s = requireSession();
  const { biocid, purpose, manifest_cid } = args;
  if (!BIOCID_RE.test(String(biocid))) return toolError('biocid must be a biocid:// identifier');
  if (!SKILL_RE.test(String(purpose))) return toolError('purpose must be an identifier (letters, digits, . _ -; max 64)');
  if (manifest_cid !== undefined && !MANIFEST_CID_RE.test(String(manifest_cid))) return toolError('manifest_cid has an invalid format');

  // Enforce manifest skillsAllow if we have the manifest cached
  for (const m of s.manifests.values()) {
    if (m.assets?.some((a: any) => a.biocid === biocid)) {
      if (m.skillsDeny?.includes(purpose)) {
        return toolError(`purpose "${purpose}" is in manifest skillsDeny`);
      }
      if (
        m.skillsAllow &&
        m.skillsAllow.length > 0 &&
        !m.skillsAllow.includes(purpose)
      ) {
        return toolError(
          `purpose "${purpose}" is not in manifest skillsAllow`,
          { allow: m.skillsAllow }
        );
      }
      break;
    }
  }

  const { status, data } = await biorouter('/api_biorouter/resolve', 'POST', {
    user_signature: s.signature,
    biocid,
    purpose,
    manifest_cid
  });

  // Pass-through: status code is already in the body's `status` field
  let provenance: any = null;
  try {
    provenance = await verifyHumanmark({ biocid });
  } catch {
    provenance = null;
  }
  const payload = data && typeof data === 'object' && !Array.isArray(data) ? data : { resolve: data };
  return toolResult({
    ...payload,
    provenance: provenance
      ? {
          lattice: provenance.lattice,
          ownership: provenance.ownership,
          permissions: provenance.permissions,
          c2pa: provenance.provenance,
          explorer: provenance.explorer,
        }
      : null,
  });
}

async function handle_bio_humanmark_verify(args: any): Promise<string> {
  try {
    return toolResult(await verifyHumanmark(args || {}));
  } catch (e: any) {
    return toolError(`humanmark verify failed: ${e.message}`);
  }
}

async function handle_grant_prepare(args: any): Promise<string> {
  try {
    return toolResult(prepareReadGrant(args || {}));
  } catch (e: any) {
    return toolError(`grant prepare failed: ${e.message}`);
  }
}

async function handle_bio_stream_chunk(args: any): Promise<string> {
  return toolError(
    'refused: genomic bytes stay on the node. Use bio_run_skill. MCP never returns contentB64 or a storage URL.',
    { biocid: args && args.biocid, use_instead: 'bio_run_skill' }
  );
}

async function handle_bio_run_skill(args: any): Promise<string> {
  const s = requireSession();
  const { skill, biocid, args: skillArgs = {} } = args;

  // Validate before anything is sent. `skill` and `biocid` are interpolated into the
  // BioOS job prompt, so they must be bare identifiers (no spaces, quotes, or shell/
  // instruction text); `args` is forwarded as JSON metadata, so it is size/depth bounded
  // and must not carry prototype-pollution keys.
  if (!SKILL_RE.test(String(skill))) return toolError('skill must be an identifier (letters, digits, . _ -; max 64)');
  if (!BIOCID_RE.test(String(biocid))) return toolError('biocid must be a biocid:// identifier');
  if (skillArgs === null || typeof skillArgs !== 'object' || Array.isArray(skillArgs)) return toolError('args must be a JSON object');
  const argBytes = Buffer.byteLength(JSON.stringify(skillArgs));
  if (argBytes > MAX_ARGS_BYTES) return toolError(`args too large (${argBytes} bytes; max ${MAX_ARGS_BYTES})`);
  const argErr = checkSkillArgs(skillArgs);
  if (argErr) return toolError(argErr);

  // Enforce the allow-list from a VERIFIED, cached manifest. Fail CLOSED: a skill runs only
  // when a patient-signed manifest covering this biocid is loaded, lists the skill in
  // skillsAllow, and does not list it in skillsDeny. (An empty skillsAllow permits nothing.)
  let covered = false;
  let denied = false;
  for (const m of s.manifests.values()) {
    if (m.assets?.some((a: any) => a.biocid === biocid)) {
      covered = true;
      if (m.skillsDeny?.includes(skill)) denied = true;
      if (!Array.isArray(m.skillsAllow) || !m.skillsAllow.includes(skill)) denied = true;
      break;
    }
  }
  if (!covered) {
    return toolError(
      'No verified manifest covers this biocid. Call bio_load_manifest for its case first; skills only run against a verified, patient-signed manifest.'
    );
  }
  if (denied) return toolError(`skill "${skill}" not permitted by manifest`);

  // Delegate to BioOS (existing /api_bioos/create_job from client.ts)
  const t0 = Date.now();
  const { status, data } = await biorouter('/api_bioos/create_job', 'POST', {
    user_signature: s.signature,
    prompt: `Run ${skill} on ${biocid}`,
    input_files: [{ biocid }],
    pipeline: skill,
    metadata: skillArgs
  });

  if (status >= 400) return toolError(`create_job ${status}`, data);

  const jobId = data.status_details?.data?.job_id;
  if (!jobId) return toolError('no job_id in response', data);

  // Poll for completion (max 10 min; 5s interval)
  for (let i = 0; i < 120; i++) {
    await new Promise(r => setTimeout(r, 5000));
    const { data: stat } = await biorouter(
      `/api_bioos/job_status?job_id=${encodeURIComponent(String(jobId))}`,
      'GET', undefined, { 'x-user-signature': s.signature }
    );
    const st = stat.status_details?.data?.status;
    if (st === 'completed') {
      const { data: res } = await biorouter(
        `/api_bioos/job_results?job_id=${encodeURIComponent(String(jobId))}`,
        'GET', undefined, { 'x-user-signature': s.signature }
      );
      return toolResult({
        skill,
        result: res.status_details?.data || res,
        executedBy: `bioos:${jobId}`,
        auditId: jobId,
        durationMs: Date.now() - t0
      });
    }
    if (st === 'failed') return toolError('job failed', stat);
  }
  return toolError('job timeout after 10m');
}

async function handle_bio_pay_x402(args: any): Promise<string> {
  const { biocid_hash, price_wei } = args;
  if (!BYTES32_RE.test(String(biocid_hash))) return toolError('biocid_hash must be a 32-byte 0x hash');
  if (!/^\d{1,30}$/.test(String(price_wei))) return toolError('price_wei must be a non-negative integer string (wei)');

  // Encode pay(bytes32)
  const iface = new ethers.Interface(['function pay(bytes32 biocidHash)']);
  const data = iface.encodeFunctionData('pay', [biocid_hash]);

  // Rough gas estimate (server-side estimate would be more accurate but costs RPC)
  const gasEstimate = '120000'; // conservative

  return toolResult({
    to: BIODATA_ROUTER_ADDRESS,
    value: price_wei,
    data,
    chainId: SEQUENTIA_CHAIN_ID,
    gasEstimate,
    note:
      'Unsigned tx. Sign in your wallet (e.g. MetaMask), broadcast, ' +
      'then call bio_resolve again. Authorized does not include a storage URL; use bio_run_skill for bytes.'
  });
}

// ═══ WORKSPACE TOOL HANDLERS ═════════════════════════════════════════
async function handle_workspace_open(args: any): Promise<string> {
  { const g = wsGate(args || {}); if (g) return g; }
  if (!args.case_id) return toolError('case_id required');
  const { status, data } = await wsClient.open(String(args.case_id), args.init || {});
  if (status >= 400) return toolError(`workspace_open ${status}`, data);
  return toolResult(data);
}

async function handle_workspace_read(args: any): Promise<string> {
  { const g = wsGate(args || {}); if (g) return g; }
  if (!args.case_id) return toolError('case_id required');
  const { status, data } = await wsClient.read(
    String(args.case_id),
    Number(args.since_seq) || 0,
    Number(args.limit) || 500
  );
  if (status >= 400) return toolError(`workspace_read ${status}`, data);
  return toolResult(data);
}

async function handle_workspace_append(args: any): Promise<string> {
  { const g = wsGate(args || {}); if (g) return g; }
  if (!args.case_id) return toolError('case_id required');
  const id = getIdentity();
  // agent_id + model are stamped by THIS server; the model cannot forge them.
  const turn = {
    agent_id: id.agentId,
    model: id.model,
    role: args.role || 'message',
    content: args.content ?? '',
    refs: Array.isArray(args.refs) ? args.refs : [],
    tool_calls: Array.isArray(args.tool_calls) ? args.tool_calls : [],
    tool_results: Array.isArray(args.tool_results) ? args.tool_results : [],
    meta: args.meta || null
  };
  const signed = await signTurn(id.agentId, turn);
  if (signed) Object.assign(turn, signed);
  const { status, data } = await wsClient.append(String(args.case_id), turn);
  if (status >= 400) return toolError(`workspace_append ${status}`, data);
  return toolResult(data);
}

async function handle_workspace_case(args: any): Promise<string> {
  { const g = wsGate(args || {}); if (g) return g; }
  if (!args.case_id) return toolError('case_id required');
  const { status, data } = await wsClient.updateCase(
    String(args.case_id),
    args.patch || {},
    Number(args.expected_version) || 0
  );
  // 409 carries a structured conflict body; surface it rather than erroring.
  return toolResult(data);
}

async function handle_workspace_lease(args: any): Promise<string> {
  { const g = wsGate(args || {}); if (g) return g; }
  if (!args.resource) return toolError('resource required');
  const id = getIdentity();
  const action = args.action === 'release' ? 'release' : 'claim';
  const { status, data } = await wsClient.lease(
    action,
    String(args.resource),
    id.agentId,
    Number(args.ttl_sec) || 60
  );
  if (status >= 400) return toolError(`workspace_lease ${status}`, data);
  return toolResult(data);
}

async function handle_workspace_classify(args: any): Promise<string> {
  { const g = wsGate(args || {}); if (g) return g; }
  if (!args.case_id) return toolError('case_id required');
  if (!args.subject || !args.classification) return toolError('subject and classification required');
  const id = getIdentity();
  const claim = {
    subject: String(args.subject),
    classification: String(args.classification),
    criteria: Array.isArray(args.criteria) ? args.criteria : [],
    strength: args.strength ?? null,
    confidence: typeof args.confidence === 'number' ? args.confidence : null
  };
  const turn = {
    agent_id: id.agentId,
    model: id.model,
    role: 'classification',
    content: args.rationale ?? `${claim.classification} for ${claim.subject}` +
      (claim.criteria.length ? ` (${claim.criteria.join(',')})` : ''),
    refs: Array.isArray(args.refs) ? args.refs : [],
    claim
  };
  const signed = await signTurn(id.agentId, turn);
  if (signed) Object.assign(turn, signed);
  const { status, data } = await wsClient.append(String(args.case_id), turn);
  if (status >= 400) return toolError(`workspace_classify ${status}`, data);
  return toolResult(data);
}

async function handle_workspace_consensus(args: any): Promise<string> {
  { const g = wsGate(args || {}); if (g) return g; }
  if (!args.case_id) return toolError('case_id required');
  const { status, data } = await wsClient.consensus(String(args.case_id));
  if (status >= 400) return toolError(`workspace_consensus ${status}`, data);
  return toolResult(data);
}

async function handle_workspace_replay(args: any): Promise<string> {
  { const g = wsGate(args || {}); if (g) return g; }
  if (!args.case_id) return toolError('case_id required');
  const { status, data } = await wsClient.replay(String(args.case_id));
  if (status >= 400) return toolError(`workspace_replay ${status}`, data);
  return toolResult(data);
}

async function handle_workspace_anchor(args: any): Promise<string> {
  { const g = wsGate(args || {}); if (g) return g; }
  if (!args.case_id) return toolError('case_id required');
  const { status, data } = await wsClient.anchor(
    String(args.case_id),
    args.up_to_seq ? Number(args.up_to_seq) : undefined
  );
  if (status >= 400) return toolError(`workspace_anchor ${status}`, data);
  return toolResult(data);
}

// ═══ bio_invoke DISPATCH GLUE ════════════════════════════════════════
// Map each local capability id to its existing in-process handler. bio_invoke
// re-enters these; it never reimplements them, so session/manifest/consent
// enforcement lives in exactly one place.
const LOCAL_HANDLERS: Record<string, (args: any) => Promise<string>> = {
  load_manifest: handle_bio_load_manifest,
  resolve: handle_bio_resolve,
  stream_chunk: handle_bio_stream_chunk,
  run_skill: handle_bio_run_skill,
  pay_x402: handle_bio_pay_x402,
  humanmark_verify: handle_bio_humanmark_verify,
  grant_prepare: handle_grant_prepare,
  ws_open: handle_workspace_open,
  ws_read: handle_workspace_read,
  ws_append: handle_workspace_append,
  ws_case: handle_workspace_case,
  ws_lease: handle_workspace_lease,
  ws_classify: handle_workspace_classify,
  ws_consensus: handle_workspace_consensus,
  ws_replay: handle_workspace_replay,
  ws_anchor: handle_workspace_anchor
};

// Cap on what a remote capability may return directly to the model. Whole-file
// or large reads must NOT come back through here — they go through the bounded
// bio_stream_chunk path or run_skill (compute next to the data). This preserves
// the "never hand the model raw genomic bytes" invariant for the remote path.
const MAX_REMOTE_RESPONSE_BYTES = 256 * 1024;
const RAW_FIELD_HINTS = /^(contentb64|content_b64|bytes|raw|payload|data_b64|blob|base64)$/i;

function looksLikeBase64Blob(v: unknown): boolean {
  return typeof v === 'string' && v.length > 16 * 1024 && /^[A-Za-z0-9+/=\r\n]+$/.test(v);
}

function carriesRawPayload(body: any, depth = 0): boolean {
  if (depth > 2 || body == null) return false;
  if (looksLikeBase64Blob(body)) return true;
  if (Array.isArray(body)) return body.some(x => carriesRawPayload(x, depth + 1));
  if (typeof body === 'object') {
    for (const [k, v] of Object.entries(body)) {
      if (RAW_FIELD_HINTS.test(k) && typeof v === 'string' && v.length > 1024) return true;
      if (carriesRawPayload(v, depth + 1)) return true;
    }
  }
  return false;
}

// Dispatch to a biofs-node catalog endpoint. The endpoint is re-resolved here
// with the SAME hardened same-origin check used by the gate (no string-concat
// join), the response is size-bounded and screened for raw bytes, and the
// operator session signature (if present) is forwarded so biofs-node can
// authorize. The node remains the authority on consent.
async function remoteDispatch(endpoint: string, args: any): Promise<string> {
  const resolved = resolveSameOriginEndpoint(endpoint);
  if (!resolved) {
    return toolError('refusing remote dispatch to non-same-origin endpoint', { endpoint });
  }
  const sig = currentSession()?.signature;
  try {
    const res = await axios.post(
      resolved.toString(),
      { ...args, ...(sig ? { user_signature: sig } : {}) },
      { timeout: 60000, maxRedirects: 0, maxContentLength: MAX_REMOTE_RESPONSE_BYTES * 2, validateStatus: () => true }
    );
    if (res.status >= 400) return toolError(`remote ${res.status}`, res.data);
    const body = res.data;
    const serialized = typeof body === 'string' ? body : JSON.stringify(body ?? null);
    if (serialized.length > MAX_REMOTE_RESPONSE_BYTES) {
      return toolError(
        'remote response too large to return directly; large/whole-file reads must use bio_stream_chunk (bounded Range) or run_skill (compute next to the data)',
        { bytes: serialized.length, max: MAX_REMOTE_RESPONSE_BYTES }
      );
    }
    if (carriesRawPayload(body)) {
      return toolError(
        'remote response appears to carry raw bytes; refusing to return them to the model. Use bio_stream_chunk or run_skill.',
        {}
      );
    }
    return toolResult(body);
  } catch (e: any) {
    return toolError(`remote dispatch failed: ${e.message}`, { endpoint });
  }
}

async function handle_bio_invoke(args: any): Promise<string> {
  return handleBioInvoke(args || {}, { localHandlers: LOCAL_HANDLERS, remoteDispatch });
}

// ═══ MCP SERVER WIRING ═══════════════════════════════════════════════
const server = new Server(
  { name: 'mcp-bio-context', version: PKG_VERSION },
  { capabilities: { tools: {} } }
);

// BIOFS_MCP_SLIM=1 collapses the visible tool budget to base + bio_invoke. The
// full surface stays the default so existing clients are unaffected.
const SLIM = process.env.BIOFS_MCP_SLIM === '1';
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: (SLIM ? TOOLS.filter(t => SLIM_TOOL_NAMES.has(t.name)) : TOOLS).filter(t => WORKSPACE_ENABLED || !t.name.startsWith('workspace_'))
}));

server.setRequestHandler(CallToolRequestSchema, async request => {
  const { name, arguments: args } = request.params;
  try {
    let text: string;
    switch (name) {
      case 'bio_discover':
        text = await handle_bio_discover(args || {});
        break;
      case 'bio_authenticate':
        text = await handle_bio_authenticate(args || {});
        break;
      case 'bio_load_manifest':
        text = await handle_bio_load_manifest(args || {});
        break;
      case 'bio_resolve':
        text = await handle_bio_resolve(args || {});
        break;
      case 'bio_humanmark_verify':
        text = await handle_bio_humanmark_verify(args || {});
        break;
      case 'bio_stream_chunk':
        text = await handle_bio_stream_chunk(args || {});
        break;
      case 'bio_run_skill':
        text = await handle_bio_run_skill(args || {});
        break;
      case 'bio_pay_x402':
        text = await handle_bio_pay_x402(args || {});
        break;
      case 'workspace_open':
        text = await handle_workspace_open(args || {});
        break;
      case 'workspace_read':
        text = await handle_workspace_read(args || {});
        break;
      case 'workspace_append':
        text = await handle_workspace_append(args || {});
        break;
      case 'workspace_case':
        text = await handle_workspace_case(args || {});
        break;
      case 'workspace_lease':
        text = await handle_workspace_lease(args || {});
        break;
      case 'workspace_classify':
        text = await handle_workspace_classify(args || {});
        break;
      case 'workspace_consensus':
        text = await handle_workspace_consensus(args || {});
        break;
      case 'workspace_replay':
        text = await handle_workspace_replay(args || {});
        break;
      case 'workspace_anchor':
        text = await handle_workspace_anchor(args || {});
        break;
      case 'bio_invoke':
        text = await handle_bio_invoke(args || {});
        break;
      default:
        text = toolError(`unknown tool: ${name}`);
    }
    return { content: [{ type: 'text', text }] };
  } catch (e: any) {
    return {
      content: [{ type: 'text', text: toolError(e.message || String(e)) }],
      isError: true
    };
  }
});

// ═══ ENTRYPOINT ══════════════════════════════════════════════════════
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Best-effort: prime the remote catalog and keep it fresh. Both are
  // non-blocking and never throw — the slim surface works on LOCAL_CAPS alone
  // if biofs-node has no /catalog route. unref() so the timer never keeps the
  // process alive on its own.
  fetchRemoteCatalog().catch(() => {});
  const poll = setInterval(() => {
    schemaHeartbeat().catch(() => {});
  }, 60_000);
  if (typeof poll.unref === 'function') poll.unref();

  // stdio servers stay alive until the parent disconnects
}

main().catch(err => {
  console.error('mcp-bio-context fatal:', err);
  process.exit(1);
});
