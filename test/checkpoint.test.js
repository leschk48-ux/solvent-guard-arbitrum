'use strict';

// Ledger checkpoint tests — LedgerAnchor on an in-process Ganache chain, Nirium stubbed.
// Covers: anchoring the head, verify() against the anchor (untouched passes, a full
// rewrite from GENESIS fails), hash-only publishing, owner-only and increasing seq.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const ganache = require('ganache');
const { ethers } = require('ethers');
const { Ledger } = require('../src/ledger');
const {
  segmentSince,
  checkpointRecord,
  pinWithNirium,
  anchorCheckpoint,
  readAnchor,
  MAX_RECORD_BYTES,
} = require('../src/checkpoint');

const root = path.join(__dirname, '..');
const artifact = JSON.parse(fs.readFileSync(path.join(root, 'build', 'LedgerAnchor.json'), 'utf8'));

const PORT = 18546;
let server;
let owner, stranger;
let anchor;
let dir;

// Stand-in for the Nirium node: hashes JSON.stringify(record) like the real one does.
function niriumStub(calls) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const sha = body.hash || crypto.createHash('sha256').update(JSON.stringify(body.record)).digest('hex');
    return { ok: true, status: 201, json: async () => ({ cid: 'QmStub' + sha.slice(0, 40), content_sha256: sha }) };
  };
}

function freshLedger(name) {
  const ledger = new Ledger(path.join(dir, name));
  ledger.append({ type: 'intent', intent: { amount: '0.50' }, decision: 'allow', reasons: ['within caps'], executed: true, txRef: '0xabc' });
  ledger.append({ type: 'intent', intent: { amount: '2.50' }, decision: 'deny', reasons: ['over per-tx cap'], executed: false, txRef: null });
  ledger.append({ type: 'intent', intent: { amount: '0.90' }, decision: 'needs_human', reasons: ['new payee'], executed: false, txRef: null });
  return ledger;
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-checkpoint-'));
  server = ganache.server({ wallet: { deterministic: true }, logging: { quiet: true } });
  await server.listen(PORT);
  const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${PORT}`);
  [owner, stranger] = await provider.listAccounts();
  anchor = await new ethers.ContractFactory(artifact.abi, artifact.bytecode, owner).deploy();
  await anchor.waitForDeployment();
});

after(async () => {
  if (server) await server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('checkpoint: anchors the head and verify() passes on an untouched ledger', async () => {
  const ledger = freshLedger('untouched.jsonl');
  const calls = [];
  const record = checkpointRecord(segmentSince(ledger, 0), { fromSeq: 0 });
  assert.equal(record.toSeq, 3);
  assert.deepEqual(record.entries.map((e) => e.decision), ['allow', 'deny', 'needs_human']);

  const pinned = await pinWithNirium(record, { url: 'https://nirium.test/', fetchImpl: niriumStub(calls) });
  assert.equal(calls[0].url, 'https://nirium.test/api/audit/log');
  assert.deepEqual(calls[0].body.record.entries[1].reasons, ['over per-tx cap']); // the refusal is published

  await anchorCheckpoint(anchor, { head: record.head, seq: record.toSeq, cid: pinned.cid });
  const last = await readAnchor(anchor);
  assert.deepEqual(last, { head: record.head, seq: 3, cid: pinned.cid });
  assert.deepEqual(ledger.verify({ anchor: last }), { ok: true, checked: 3 });
});

test('checkpoint: a rewrite from GENESIS passes the chain check but fails the anchor', async () => {
  const ledger = new Ledger(path.join(dir, 'untouched.jsonl'));
  const last = await readAnchor(anchor);
  // Turn the deny into an allow and recompute every hash, as someone with write access could.
  const forged = new Ledger(path.join(dir, 'forged.jsonl'));
  for (const e of ledger.entries()) {
    const { seq, ts, prev, hash, ...rest } = e;
    void seq; void ts; void prev; void hash;
    if (rest.decision === 'deny') Object.assign(rest, { decision: 'allow', reasons: ['within caps'], executed: true });
    forged.append(rest);
  }
  assert.equal(forged.verify().ok, true); // the hash chain alone can't tell
  const v = forged.verify({ anchor: last });
  assert.equal(v.ok, false);
  assert.equal(v.firstBadSeq, 3);
  assert.match(v.problem, /on-chain anchor/);
});

test('checkpoint: a ledger shorter than the anchor fails', async () => {
  const short = new Ledger(path.join(dir, 'short.jsonl'));
  short.append({ type: 'intent', intent: { amount: '0.50' }, decision: 'allow', reasons: [], executed: true, txRef: null });
  const v = short.verify({ anchor: await readAnchor(anchor) });
  assert.equal(v.ok, false);
  assert.match(v.problem, /missing/);
});

test('checkpoint: hash-only publishes the sha-256, not the entries', async () => {
  const ledger = freshLedger('hash-only.jsonl');
  const record = checkpointRecord(segmentSince(ledger, 0), { fromSeq: 0 });
  const calls = [];
  const pinned = await pinWithNirium(record, { url: 'https://nirium.test', hashOnly: true, fetchImpl: niriumStub(calls) });
  assert.deepEqual(Object.keys(calls[0].body).sort(), ['hash', 'tag']);
  assert.equal(pinned.contentSha256, crypto.createHash('sha256').update(JSON.stringify(record)).digest('hex'));
});

test('checkpoint: a record over the size limit asks for a smaller checkpoint', async () => {
  const big = new Ledger(path.join(dir, 'big.jsonl'));
  for (let i = 0; i < 40; i++) {
    big.append({ type: 'intent', intent: { amount: '0.10', note: 'x'.repeat(200) }, decision: 'allow', reasons: ['ok'], executed: true, txRef: null });
  }
  const record = checkpointRecord(segmentSince(big, 0), { fromSeq: 0 });
  assert.ok(Buffer.byteLength(JSON.stringify(record)) > MAX_RECORD_BYTES);
  await assert.rejects(pinWithNirium(record, { url: 'https://nirium.test', fetchImpl: niriumStub([]) }), /hash-only/);
});

test('checkpoint: a Nirium hash that does not match is refused', async () => {
  const ledger = freshLedger('mismatch.jsonl');
  const record = checkpointRecord(segmentSince(ledger, 0), { fromSeq: 0 });
  const liar = async () => ({ ok: true, status: 201, json: async () => ({ cid: 'QmX', content_sha256: '0'.repeat(64) }) });
  await assert.rejects(pinWithNirium(record, { url: 'https://nirium.test', fetchImpl: liar }), /different content hash/);
});

test('LedgerAnchor: only the owner can anchor, and seq must increase', async () => {
  const head = 'ab'.repeat(32);
  await assert.rejects(anchor.connect(stranger).anchor('0x' + head, 99, ''));
  await assert.rejects(anchor.anchor('0x' + head, 3, '')); // not above the last seq (3)
  await assert.rejects(anchor.anchor(ethers.ZeroHash, 4, ''));
  await anchorCheckpoint(anchor, { head, seq: 4, cid: '' });
  assert.equal((await readAnchor(anchor)).seq, 4);
});

test('checkpoint: nothing new since the last anchor is an error, not an empty anchor', () => {
  const ledger = freshLedger('empty.jsonl');
  assert.throws(() => checkpointRecord(segmentSince(ledger, 3), { fromSeq: 3 }), /nothing to checkpoint/);
});

test('checkpoint: readAnchor still verifies when the RPC refuses eth_getLogs', async () => {
  const ledger = freshLedger('no-logs.jsonl');
  const head = [...ledger.entries()].at(-1).hash;
  const capped = {
    head: async () => '0x' + head,
    seq: async () => 3n,
    filters: { Anchored: () => ({}) },
    queryFilter: async () => { throw new Error('query exceeds max block range'); },
  };
  const last = await readAnchor(capped);
  assert.deepEqual(last, { head, seq: 3, cid: '', cidError: 'query exceeds max block range' });
  assert.equal(ledger.verify({ anchor: last }).ok, true);
});

test('checkpoint CLI: a missing owner key gives our message, before any network call', () => {
  const env = { ...process.env, ARB_RPC_URL: 'http://127.0.0.1:1' };
  delete env.ARB_OWNER_PRIVATE_KEY;
  for (const args of [[], ['--deploy']]) {
    const r = spawnSync(process.execPath, [path.join(root, 'bin', 'checkpoint.js'), ...args], { env, encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /ARB_OWNER_PRIVATE_KEY is not set/);
  }
});
