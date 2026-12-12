/**
 * HumanMark + ERC-8356 Content Credentials reader for the biofs MCP.
 *
 * Reads permissions, provenance, and ownership from a C2PA sidecar / HumanMark
 * prove bundle and (when the live ConsentGrant has bindContent) from Sequentia.
 * Never returns file bytes.
 */
import { ethers } from 'ethers';

export const SEQUENTIA_CHAIN_ID = 15132025;
export const CONSENT_GRANT = '0xC1F0E978FF99263ade7dC81a7E6222BBd926c025';
export const CLAUDE_AGENT = '0x2C6a5F4A5018A61Ae5961bDc9aFfDB1c4f616A69';
// No operator wallet is baked in: an installer sets BIOFS_OPERATOR_WALLET if they want a default subject.
export const OPERATOR_WALLET: string | null =
  process.env.BIOFS_OPERATOR_WALLET && /^0x[a-fA-F0-9]{40}$/.test(process.env.BIOFS_OPERATOR_WALLET)
    ? process.env.BIOFS_OPERATOR_WALLET
    : null;
// Explorer pages are derived from the configured API (default: the Sequentia TEST explorer).
const EXPLORER_BASE = (process.env.SEQ_EXPLORER_API || 'https://explorer.sequentias-test.genobank.io/api').replace(/\/api\/?$/, '');
export const EXPLORER_API =
  process.env.SEQ_EXPLORER_API || 'https://explorer.sequentias-test.genobank.io/api';
export const SEQ_RPC =
  process.env.SEQ_RPC_URL || 'https://seqrpc.genobank.app';

export const OPS = { READ: 1, QUERY: 2, DERIVE: 4, EXPORT: 8, TRAIN: 16 };
export const PURPOSE_RESEARCH = 1001;
export const PURPOSE_CLINICAL = 1002;

const STATUS_NAMES = [
  'NONE',
  'ACTIVE',
  'REVOKED_BY_SUBJECT',
  'RENOUNCED_BY_GRANTEE',
  'TERMINATED_BY_ISSUER',
  'SUSPENDED',
  'EXHAUSTED',
  'SUPERSEDED',
];

const BINDING_ABI = [
  'function bindings(bytes32) view returns (bytes32 manifestCommitment, bytes32 ingredientsRoot, bytes32 snpBloom, address attestor, uint48 boundAt, bool revocable, bytes32 grantId)',
  'function isBindingActive(bytes32) view returns (bool)',
  'function isGrantActive(bytes32) view returns (bool)',
  'function effectiveStatus(bytes32) view returns (uint8)',
  'function grantCore(bytes32) view returns (bytes32 subjectCommit, address grantee, address agent, uint8 status, uint8 agentStatus, uint48 notBefore, uint48 expiresAt)',
  'function verifyContentDisclosure(bytes32 salt, bytes32 contentSha256, bytes32 contentCommitment) view returns (bool)',
];

const BIND_TYPES = {
  Bind: [
    { name: 'contentCommitment', type: 'bytes32' },
    { name: 'manifestCommitment', type: 'bytes32' },
    { name: 'biocid', type: 'string' },
    { name: 'revocable', type: 'bool' },
    { name: 'ingredientsRoot', type: 'bytes32' },
    { name: 'subjectCommit', type: 'bytes32' },
    { name: 'snpBloom', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
  ],
};

function hex32(v: unknown): string {
  if (v == null) return '0x' + '00'.repeat(32);
  const s = String(v);
  if (s.startsWith('0x')) return ethers.zeroPadValue(s, 32);
  if (/^[0-9a-fA-F]{64}$/.test(s)) return '0x' + s.toLowerCase();
  return ethers.zeroPadValue('0x' + s.replace(/^0x/, ''), 32);
}

function parseJson(v: unknown): any | null {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch { return null; }
  }
  return null;
}

function recomputeBindDigest(bundle: any): { ok: boolean; expected?: string; reason?: string } {
  try {
    const b = bundle.bind;
    const domain = b.domain;
    const digest = ethers.TypedDataEncoder.hash(
      {
        name: domain.name,
        version: String(domain.version),
        chainId: Number(domain.chainId),
        verifyingContract: domain.verifyingContract,
      },
      BIND_TYPES,
      {
        contentCommitment: hex32(bundle.content_commitment),
        manifestCommitment: hex32(b.manifest_commitment),
        biocid: b.biocid,
        revocable: !!b.revocable,
        ingredientsRoot: hex32(b.ingredients_root),
        subjectCommit: hex32(b.subject_commit),
        snpBloom: hex32(b.snp_bloom),
        nonce: BigInt(b.nonce || 0),
      },
    );
    const claimed = bundle.bind_digest?.startsWith('0x')
      ? bundle.bind_digest.toLowerCase()
      : '0x' + String(bundle.bind_digest || '').toLowerCase();
    if (digest.toLowerCase() !== claimed) {
      return { ok: false, expected: digest, reason: 'bind_digest does not match the committed fields' };
    }
    return { ok: true, expected: digest };
  } catch (e: any) {
    return { ok: false, reason: `malformed bundle: ${e.message}` };
  }
}

async function readOnChain(contentCommitment?: string, grantId?: string) {
  const out: any = {
    contract: CONSENT_GRANT,
    chainId: SEQUENTIA_CHAIN_ID,
    bindContentDeployed: false,
  };
  try {
    const provider = new ethers.JsonRpcProvider(SEQ_RPC);
    const cg = new ethers.Contract(CONSENT_GRANT, BINDING_ABI, provider);
    if (contentCommitment) {
      try {
        const b = await cg.bindings(hex32(contentCommitment));
        out.bindContentDeployed = true;
        out.binding = {
          manifestCommitment: b.manifestCommitment,
          ingredientsRoot: b.ingredientsRoot,
          snpBloom: b.snpBloom,
          attestor: b.attestor,
          boundAt: Number(b.boundAt),
          revocable: b.revocable,
          grantId: b.grantId,
        };
        try { out.bindingActive = await cg.isBindingActive(hex32(contentCommitment)); }
        catch { out.bindingActive = null; }
        if (b.grantId && b.grantId !== ethers.ZeroHash) grantId = b.grantId;
      } catch (e: any) {
        const msg = e.shortMessage || e.message || String(e);
        if (/execution reverted|function selector|isBindingActive|bindings/i.test(msg)) {
          out.bindContentDeployed = false;
          out.bindingNote = 'Live ConsentGrant does not yet expose bindContent. Sidecar is the source of truth until the v1 contract is deployed.';
        } else {
          out.bindingError = msg;
        }
      }
    }
    if (grantId && grantId !== ethers.ZeroHash) {
      try {
        const g = await cg.grantCore(grantId);
        let effective: number | null = null;
        try { effective = Number(await cg.effectiveStatus(grantId)); } catch { effective = Number(g.status); }
        out.grant = {
          grantId,
          subjectCommit: g.subjectCommit,
          grantee: g.grantee,
          agent: g.agent,
          status: STATUS_NAMES[Number(g.status)] || String(g.status),
          effectiveStatus: effective == null ? null : (STATUS_NAMES[effective] || String(effective)),
          agentStatus: Number(g.agentStatus),
          notBefore: Number(g.notBefore),
          expiresAt: Number(g.expiresAt),
        };
      } catch (e: any) {
        out.grantError = e.shortMessage || e.message;
      }
    }
  } catch (e: any) {
    out.rpcError = e.message;
  }
  return out;
}

async function fetchExplorerCredential(key: string): Promise<any | null> {
  try {
    const url = `${EXPLORER_API.replace(/\/$/, '')}/v2/credentials/${encodeURIComponent(key)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: 'error' });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function verifyHumanmark(args: {
  biocid?: string;
  content_commitment?: string;
  grant_id?: string;
  sidecar?: unknown;
  prove_bundle?: unknown;
}): Promise<any> {
  const sidecar = parseJson(args.sidecar);
  const bundle = parseJson(args.prove_bundle);
  const fromSidecar = sidecar?.data || sidecar || {};
  const biocid = args.biocid || bundle?.bind?.biocid || fromSidecar.biocid || null;
  let contentCommitment =
    args.content_commitment ||
    (bundle?.content_commitment ? hex32(bundle.content_commitment) : null) ||
    fromSidecar.contentCommitment ||
    fromSidecar.content_commitment ||
    null;
  if (contentCommitment && !String(contentCommitment).startsWith('0x')) {
    contentCommitment = hex32(contentCommitment);
  }

  let stored = null;
  if (contentCommitment) stored = await fetchExplorerCredential(contentCommitment);
  if (!stored && biocid) stored = await fetchExplorerCredential(biocid);

  const storedBundle = stored?.prove_bundle || stored?.bundle || null;
  const storedSidecar = stored?.sidecar || stored?.c2pa || null;
  const useBundle = bundle || storedBundle;
  const useSidecar = sidecar || storedSidecar;

  const digestCheck = useBundle ? recomputeBindDigest(useBundle) : null;
  const onchain = await readOnChain(contentCommitment || undefined, args.grant_id);

  const snp = useBundle?.bind?.snp_bloom || useSidecar?.data?.snpBloom || onchain.binding?.snpBloom;
  const snpHex = String(snp || '').replace(/^0x/i, '');
  const snpPresent = !!(snpHex && !/^0+$/.test(snpHex));
  const attestor =
    onchain.binding?.attestor && onchain.binding.attestor !== ethers.ZeroAddress
      ? onchain.binding.attestor
      : useBundle?.author_pubkey || OPERATOR_WALLET;
  const revocable = !!(useBundle?.bind?.revocable ?? useSidecar?.data?.revocable ?? onchain.binding?.revocable);
  const grantStatus = onchain.grant?.effectiveStatus || onchain.grant?.status || null;
  const bindingActive = onchain.bindingActive;
  const lattice =
    bindingActive === false || grantStatus === 'REVOKED_BY_SUBJECT' || grantStatus === 'TERMINATED_BY_ISSUER'
      ? 'inactive'
      : digestCheck && !digestCheck.ok
        ? 'invalid'
        : onchain.bindContentDeployed && bindingActive
          ? 'active'
          : useBundle || useSidecar
            ? 'sidecar-only'
            : 'unbound';

  return {
    ok: lattice === 'active' || lattice === 'sidecar-only',
    lattice,
    ownership: {
      owner_wallet: OPERATOR_WALLET,
      attestor,
      biocid,
    },
    permissions: {
      revocable,
      grant: onchain.grant || null,
      read_requires: 'ERC-8356 grant with ops=READ (1) to the calling agent, or BioNFT consent covering this biocid',
      claude_agent: CLAUDE_AGENT,
    },
    provenance: {
      standard: 'ERC-8356',
      profile: 'content-credentials',
      humanmark: useBundle?.humanmark || '1.0.0',
      content_commitment: contentCommitment,
      sha256: useBundle?.sha256 || null,
      screening: useBundle?.screening || useSidecar?.data?.screening || null,
      snp_bloom_present: snpPresent,
      ingredients_root: useBundle?.bind?.ingredients_root || onchain.binding?.ingredientsRoot || null,
      c2pa_label: useSidecar?.label || 'org.ethereum.token-binding',
      bind_digest: useBundle?.bind_digest || digestCheck?.expected || null,
      bind_digest_ok: digestCheck ? digestCheck.ok : null,
      bind_digest_reason: digestCheck?.reason || null,
    },
    onchain,
    explorer: contentCommitment
      ? `${EXPLORER_BASE}/HumanMark/${contentCommitment}`
      : `${EXPLORER_BASE}/HumanMark`,
    bytes_returned: false,
  };
}

export function prepareReadGrant(args: {
  biocid?: string;
  content_commitment?: string;
  grantee?: string;
  purpose?: 'research' | 'clinical';
  days?: number;
}): any {
  const grantee = ethers.getAddress(args.grantee || CLAUDE_AGENT);
  const purposeCode = args.purpose === 'clinical' ? PURPOSE_CLINICAL : PURPOSE_RESEARCH;
  const days = Math.max(1, Math.min(365, Number(args.days || 7)));
  const now = Math.floor(Date.now() / 1000);
  const scopeRef = args.content_commitment ? hex32(args.content_commitment) : ethers.ZeroHash;
  return {
    action: 'grant',
    never_signed_by_mcp: true,
    contract: CONSENT_GRANT,
    chainId: SEQUENTIA_CHAIN_ID,
    explorer: `${EXPLORER_BASE}/address/${CONSENT_GRANT}`,
    subject_wallet: OPERATOR_WALLET,
    grantee,
    agent: grantee,
    biocid: args.biocid || null,
    policy: {
      notBefore: now - 60,
      expiresAt: now + days * 86400,
      ops: OPS.READ,
      ops_label: 'READ',
      purposeCode,
      purpose_label: purposeCode === PURPOSE_CLINICAL ? 'CLINICAL' : 'RESEARCH',
    },
    scopeRef,
    how_to_sign: [
      'Open GenoVault at https://genobank.io/consent/biofile/ while connected as the wallet that owns the biocid.',
      `Grant READ on the biocid to ${grantee} (Claude agent), or submit ConsentGrant.grant on Sequentia.`,
      'This MCP never holds a key and never broadcasts. After the grant is on chain, call bio_humanmark_verify and bio_resolve.',
    ],
    after_grant: {
      verify: 'bio_humanmark_verify',
      resolve: { tool: 'bio_resolve', purpose: 'read' },
    },
  };
}
