#!/usr/bin/env node
'use strict';

// Owner-run ledger checkpoint. Off unless you run it; the guard never calls this.
//
//   node bin/checkpoint.js --deploy             deploy LedgerAnchor (prints its address)
//   node bin/checkpoint.js                      anchor the entries since the last anchor
//   node bin/checkpoint.js --hash-only          same, but publish only the entries' sha-256
//   node bin/checkpoint.js --verify             check the local ledger against the last anchor
//   options: --ledger <file> (default demo-ledger.jsonl), --confirm-mainnet
//
// Env (see .env.example): ARB_OWNER_PRIVATE_KEY (the OWNER, never the agent key),
// ARB_RPC_URL, ARB_LEDGER_ANCHOR, and optionally NIRIUM_AUDIT_URL. Without
// NIRIUM_AUDIT_URL the head is anchored with an empty cid: still enough to catch a
// rewrite, but nobody else can fetch the entries behind it.

const fs = require('node:fs');
const path = require('node:path');
const { Ledger } = require('../src/ledger');
const { segmentSince, checkpointRecord, pinWithNirium, anchorCheckpoint, readAnchor } = require('../src/checkpoint');

const root = path.join(__dirname, '..');
const DEFAULT_RPC = 'https://sepolia-rollup.arbitrum.io/rpc';
const ARBITRUM_ONE = 42161n;

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}
const has = (name) => process.argv.includes(name);

async function main() {
  const { ethers } = require('ethers');
  const writes = !has('--verify');
  const key = process.env.ARB_OWNER_PRIVATE_KEY;
  if (writes && !key) throw new Error('ARB_OWNER_PRIVATE_KEY is not set');

  const provider = new ethers.JsonRpcProvider(process.env.ARB_RPC_URL || DEFAULT_RPC);
  const { chainId } = await provider.getNetwork();
  if (writes && chainId === ARBITRUM_ONE && !has('--confirm-mainnet')) {
    throw new Error('Arbitrum One: refusing to send without --confirm-mainnet');
  }
  const artifact = JSON.parse(fs.readFileSync(path.join(root, 'build', 'LedgerAnchor.json'), 'utf8'));

  const owner = writes ? new ethers.Wallet(key, provider) : null;

  if (has('--deploy')) {
    const c = await new ethers.ContractFactory(artifact.abi, artifact.bytecode, owner).deploy();
    await c.waitForDeployment();
    console.log(`LedgerAnchor deployed at ${await c.getAddress()} (owner ${owner.address})`);
    console.log('Set ARB_LEDGER_ANCHOR to that address.');
    return;
  }

  const address = process.env.ARB_LEDGER_ANCHOR;
  if (!address) throw new Error('ARB_LEDGER_ANCHOR is not set (run with --deploy first)');
  const anchor = new ethers.Contract(address, artifact.abi, owner || provider);
  const ledger = new Ledger(path.resolve(arg('--ledger') || path.join(root, 'demo-ledger.jsonl')));
  const last = await readAnchor(anchor);
  if (last.cidError) console.error(`cid lookup failed (the check does not need it): ${last.cidError}`);

  if (has('--verify')) {
    const v = ledger.verify(last.seq ? { anchor: last } : undefined);
    console.log(`last anchor : seq ${last.seq}${last.cid ? `, cid ${last.cid}` : ''}`);
    console.log(`ledger      : ${v.ok ? 'OK' : `BROKEN at seq ${v.firstBadSeq}: ${v.problem}`} (${v.checked} entries)`);
    process.exitCode = v.ok ? 0 : 1;
    return;
  }

  if (owner.address.toLowerCase() !== String(await anchor.owner()).toLowerCase()) {
    throw new Error(`${owner.address} is not the LedgerAnchor owner`);
  }
  const before = ledger.verify(last.seq ? { anchor: last } : undefined);
  if (!before.ok) throw new Error(`ledger does not verify, not anchoring: ${before.problem} (seq ${before.firstBadSeq})`);

  const entries = segmentSince(ledger, last.seq);
  const record = checkpointRecord(entries, { fromSeq: last.seq });
  let cid = '';
  if (process.env.NIRIUM_AUDIT_URL) {
    const pinned = await pinWithNirium(record, { url: process.env.NIRIUM_AUDIT_URL, hashOnly: has('--hash-only') });
    cid = pinned.cid;
    console.log(`pinned      : ${cid} (${has('--hash-only') ? 'sha-256 only' : `${entries.length} entries`})`);
    console.log(`check it    : https://nirium.xyz/verify?cid=${cid}`);
  }
  const receipt = await anchorCheckpoint(anchor, { head: record.head, seq: record.toSeq, cid });
  console.log(`anchored    : seq ${record.fromSeq + 1}..${record.toSeq}, head ${record.head}`);
  console.log(`tx          : ${receipt.hash}`);
  if (has('--hash-only')) {
    const out = path.resolve(`checkpoint-${record.toSeq}.json`);
    fs.writeFileSync(out, JSON.stringify(record));
    console.log(`kept        : ${out} (the record behind the published hash; keep it)`);
  }
}

main().catch((err) => {
  console.error(`checkpoint failed: ${err.message}`);
  process.exitCode = 1;
});
