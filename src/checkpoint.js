'use strict';

const crypto = require('node:crypto');

// Ledger checkpoints: anchor the ledger head on chain, run by the vault owner.
//
//   1. take the entries since the last anchored seq (allow, deny and needs_human alike)
//   2. optionally pin them through Nirium Audit Trail, so anyone can fetch the exact
//      entries behind the head, including refusals that never reached the chain;
//      hash-only mode pins just their sha-256
//   3. the owner sends LedgerAnchor.anchor(head, seq, cid)
//
// Ledger.verify({ anchor }) then checks that the entry at the anchored seq still has the
// anchored hash, so a rewrite from GENESIS shows up.
//
// Off unless the owner runs bin/checkpoint.js. Nothing here touches the guard, the
// evaluator or the vault.

const CHECKPOINT_TYPE = 'solvent-guard-checkpoint-v1';
// The Nirium node accepts a `record` up to 8 KB. Stay under it with some margin.
const MAX_RECORD_BYTES = 7 * 1024;

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** The entries strictly after `fromSeq`, in order. Throws on a corrupt line. */
function segmentSince(ledger, fromSeq) {
  const out = [];
  for (const entry of ledger.entries()) {
    if (entry.corrupt) throw new Error('ledger has a corrupt line; run verify() first');
    if (entry.seq > fromSeq) out.push(entry);
  }
  return out;
}

/** The record a checkpoint publishes. `head` is the hash of the last entry. */
function checkpointRecord(entries, { fromSeq }) {
  if (!entries.length) throw new Error('nothing to checkpoint: no new entries since the last anchor');
  const last = entries[entries.length - 1];
  return {
    type: CHECKPOINT_TYPE,
    fromSeq,
    toSeq: last.seq,
    head: last.hash,
    entries,
  };
}

/** Pins the record (or only its sha-256) through Nirium Audit Trail. -> { cid, contentSha256 } */
async function pinWithNirium(record, { url, hashOnly = false, fetchImpl = globalThis.fetch } = {}) {
  if (!url) throw new Error('pinWithNirium: url is required');
  const raw = JSON.stringify(record);
  const contentSha256 = sha256Hex(raw);
  if (!hashOnly && Buffer.byteLength(raw, 'utf8') > MAX_RECORD_BYTES) {
    throw new Error(
      `checkpoint record is ${Buffer.byteLength(raw, 'utf8')} bytes, over ${MAX_RECORD_BYTES}: ` +
        'checkpoint more often, or use --hash-only',
    );
  }
  const body = hashOnly
    ? { hash: contentSha256, tag: 'solvent-guard-checkpoint' }
    : { record, tag: 'solvent-guard-checkpoint' };
  const res = await fetchImpl(`${url.replace(/\/+$/, '')}/api/audit/log`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let j = {};
  try {
    j = await res.json();
  } catch {
    j = {};
  }
  if (!res.ok || !j.cid) throw new Error(`Nirium did not pin the checkpoint: ${j.error || res.status}`);
  if (j.content_sha256 !== contentSha256) throw new Error('Nirium returned a different content hash');
  return { cid: j.cid, contentSha256 };
}

/** Sends LedgerAnchor.anchor from the owner's signer. -> transaction receipt */
async function anchorCheckpoint(anchorContract, { head, seq, cid = '' }) {
  if (!/^[0-9a-f]{64}$/.test(head)) throw new Error('head must be a 64-char sha-256 hex');
  const tx = await anchorContract.anchor('0x' + head, seq, cid);
  return tx.wait();
}

/**
 * Reads the last on-chain anchor. -> { head, seq, cid } with head as bare hex ('' if none).
 * head and seq come from storage, and are all verify() needs. cid comes from the matching
 * Anchored event: public RPCs cap eth_getLogs, so if that query fails cid is '' and
 * cidError says why, instead of failing the whole read.
 */
async function readAnchor(anchorContract) {
  const [head, seq] = await Promise.all([anchorContract.head(), anchorContract.seq()]);
  const seqNum = Number(seq);
  if (seqNum === 0) return { head: '', seq: 0, cid: '' };
  const last = { head: String(head).slice(2).toLowerCase(), seq: seqNum, cid: '' };
  try {
    const events = await anchorContract.queryFilter(anchorContract.filters.Anchored(null, seqNum));
    if (events.length) last.cid = events[events.length - 1].args.cid;
  } catch (err) {
    last.cidError = err.shortMessage || err.message;
  }
  return last;
}

module.exports = {
  CHECKPOINT_TYPE,
  MAX_RECORD_BYTES,
  segmentSince,
  checkpointRecord,
  pinWithNirium,
  anchorCheckpoint,
  readAnchor,
};
