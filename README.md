# @genobank/mcp-bio-context

Model Context Protocol server that exposes GenoBank.io BioContext (`.bionft`) manifests to any MCP-aware LLM — Claude Code, Cursor, Cline, ChatGPT desktop, Gemini CLI, local Llamas, anything that speaks stdio MCP.

Wraps `https://biorouter.genobank.app` via seven tools:

| Tool | Purpose | Requires wallet session |
|---|---|---|
| `bio_discover` | Look up a Cancer Digital Twin by caseId or wallet | No |
| `bio_authenticate` | Establish a wallet session (sig of "I want to proceed") | — |
| `bio_load_manifest` | Fetch + cryptographically verify a `.bionft` | No |
| `bio_resolve` | Probe 4-tier auth for a BioCID (no bytes) | Yes |
| `bio_stream_chunk` | Pull a Range of bytes (≤8MB) | Yes |
| `bio_run_skill` | Execute a skill in NemoClaw, data never leaves GCS | Yes |
| `bio_pay_x402` | Build an unsigned payment tx for commercial access | Yes |

## Install

```bash
npm install -g @genobank/mcp-bio-context
```

## Claude Code config

Add to `~/.claude.json`:

```json
{
  "mcpServers": {
    "bio-context": {
      "command": "npx",
      "args": ["-y", "@genobank/mcp-bio-context"],
      "env": {
        "BIOROUTER_URL": "https://biorouter.genobank.app"
      }
    }
  }
}
```

## Cursor config

`~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "bio-context": {
      "command": "mcp-bio-context"
    }
  }
}
```

## How the host LLM uses it

1. **Discover** the twin: `bio_discover({caseId: "AB12-000001"})` → gets narrativeUrl + manifestUrl. The narrative is plain text, safe to load.
2. **Authenticate** the user: `bio_authenticate({user_signature: "0x…"})`. The sig comes from the user's wallet (MetaMask, BioWallet, Rabby). The MCP server keeps it in memory only.
3. **Load** the manifest: `bio_load_manifest({case_id: "AB12-000001"})` — EIP-712 signature, deadline, Merkle proofs, and all four content hashes are verified before the manifest is cached. Returns the allow/deny skill list.
4. **Resolve** any BioCID the LLM wants to use: `bio_resolve({biocid, purpose: "oncology_panel"})`. Response is one of:
   - `authorized` → presigned URL + TTL (LLM then calls `bio_stream_chunk` or `bio_run_skill`)
   - `payment_required` → x402 price + contract (LLM calls `bio_pay_x402` to prepare the tx, surfaces to human for signing)
   - `license_required` → owner hasn't enabled commercial, must be granted
   - `revoked` → GDPR Article 17, do not retry
5. **Stream** bytes or **run** a skill — the MCP server brokers both. Bytes come back base64 in 8MB chunks. Skills run inside NemoClaw on GenoBank infrastructure; data never hits the host.

## Privacy model

- **No keys on disk.** The MCP server holds the user_signature in process memory and drops it at TTL expiry or process exit.
- **No raw files to the model.** Large files (BAMs, FASTQs) must be processed via `bio_run_skill`. The skill returns structured output, not bytes.
- **No manifest spoofing.** Every `.bionft` is EIP-712 signed by the patient wallet + verified at `bio_load_manifest` time. A tampered skills list or asset list will fail verification.
- **Real-time revocation.** Cache TTLs (60s authorized, 5s revoked) mean a patient revoking consent on-chain propagates to the MCP server within seconds.

## Security

- **No shell, no eval, no child processes.** The server never executes model-supplied text; it makes HTTPS requests to the configured BioRouter and verifies signatures locally.
- **Inputs are validated at the edge.** MCP does not enforce a tool's inputSchema at runtime, so every value is checked in the handler: case IDs, wallets, `biocid://` identifiers, skill and purpose names (bare identifiers only), `args` (JSON object, 64 KB, depth 6, no `__proto__`/`constructor`/`prototype` keys), session TTL, and payment fields.
- **`manifest_url` is pinned to the configured BioRouter host** (https only, no credentials, no redirects). To allow another host an operator sets `BIO_MANIFEST_HOSTS=host1,host2`. Fetch errors are generic so a prompt-injected agent cannot probe your network.
- **`bio_run_skill` fails closed.** A skill runs only when a verified, patient-signed manifest covering that BioCID is loaded and lists the skill in `skillsAllow`; an empty list permits nothing.
- **No key on disk by default.** If you opt in to signed workspace turns with `BIOFS_SIGN=1`, a throwaway agent signing key is created at `~/.biofs/agents/` (mode 600). It is never your wallet's key.
- Dependencies are kept at zero known vulnerabilities (`npm audit --omit=dev`), and releases are published from GitHub Actions with npm provenance.
- Report a vulnerability to daniel@genobank.io.

## Known limits

- Only stdio transport. HTTP/SSE transport TBD.
- Session TTL is 1 hour by default. Re-authenticate after.
- `bio_run_skill` currently delegates to `/api_bioos/create_job`. Skill-specific invocation (e.g. direct AlphaGenome API) is v0.2.

## License

PolyForm Noncommercial License 1.0.0 — Copyright (C) 2020-2026 GenoBank.io, Inc.

Source-available for noncommercial use only. Commercial use requires a license from GenoBank.io. Contact daniel@genobank.io. Powered by GenoBank.io.
