'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { parseDecimal, formatDecimal } = require('./amount');

// Append-only audit ledger (JSON Lines).
//
// Every evaluated intent is appended as one JSON object per line:
//   { seq, ts, type, intent, decision, reasons, executed, txRef, prev, hash }
//
// Tamper-evidence (demo level): each entry stores the SHA-256 hash of the
// previous entry ("prev") and its own hash computed over
// prev + the entry body. Editing or deleting any historical line breaks
// the chain and verify() reports the first bad sequence number.
// This is an audit trail, not a consensus mechanism — it makes edits
// detectable, not impossible.
//
// A hash chain alone can be recomputed from GENESIS by whoever can write the
// file. Pass verify({ anchor }) with the last on-chain checkpoint (see
// src/checkpoint.js and contracts/LedgerAnchor.sol) and a rewrite of any entry up
// to the anchored seq is caught too.

const GENESIS = 'GENESIS';

function hashEntry(prev, body) {
  return crypto.createHash('sha256').update(prev + '\n' + JSON.stringify(body)).digest('hex');
}

class Ledger {
  constructor(filePath) {
    this.path = filePath;
  }

  /** All entries in order. Unparseable lines come back as { corrupt: true, raw }. */
  entries() {
    if (!fs.existsSync(this.path)) return [];
    const text = fs.readFileSync(this.path, 'utf8');
    const out = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        out.push({ corrupt: true, raw: line });
      }
    }
    return out;
  }

  /** Append one record; seq/prev/hash are filled in. Returns the stored entry. */
  append(record) {
    const good = this.entries().filter((e) => !e.corrupt);
    const prev = good.length ? good[good.length - 1].hash : GENESIS;
    const body = { seq: good.length + 1, ts: new Date().toISOString(), ...record };
    const entry = { ...body, prev, hash: hashEntry(prev, body) };
    fs.appendFileSync(this.path, JSON.stringify(entry) + '\n');
    return entry;
  }

  /**
   * Recompute the whole chain. -> { ok, checked, firstBadSeq?, problem? }
   * With { anchor: { seq, head } } (head = bare sha-256 hex, as read from
   * LedgerAnchor), the entry at anchor.seq must also still have that hash.
   */
  verify({ anchor } = {}) {
    let prev = GENESIS;
    let checked = 0;
    for (const entry of this.entries()) {
      if (entry.corrupt) {
        return { ok: false, checked, firstBadSeq: checked + 1, problem: 'line is not valid JSON' };
      }
      const { prev: entryPrev, hash, ...body } = entry;
      if (entry.seq !== checked + 1) {
        return { ok: false, checked, firstBadSeq: entry.seq, problem: 'sequence gap (a line was removed or reordered)' };
      }
      if (entryPrev !== prev) {
        return { ok: false, checked, firstBadSeq: entry.seq, problem: 'prev pointer does not match the previous hash' };
      }
      if (hashEntry(entryPrev, body) !== hash) {
        return { ok: false, checked, firstBadSeq: entry.seq, problem: 'hash mismatch (entry content was edited)' };
      }
      prev = hash;
      checked += 1;
      if (anchor && entry.seq === anchor.seq && hash !== anchor.head) {
        return { ok: false, checked, firstBadSeq: entry.seq, problem: 'head does not match the on-chain anchor (history was rewritten)' };
      }
    }
    if (anchor && anchor.seq > checked) {
      return { ok: false, checked, firstBadSeq: checked + 1, problem: `anchored entry ${anchor.seq} is missing (ledger was truncated)` };
    }
    return { ok: true, checked };
  }

  /**
   * Total amount actually executed for an asset on one UTC day,
   * counting only entries that were allowed AND executed.
   * Returns a decimal string. This is what the daily cap is checked against.
   */
  spentToday(asset = 'NEAR', date = new Date()) {
    const day = date.toISOString().slice(0, 10);
    let total = 0n;
    for (const entry of this.entries()) {
      if (entry.corrupt || !entry.intent || typeof entry.intent !== 'object') continue;
      if (entry.decision !== 'allow' || entry.executed !== true) continue;
      if (typeof entry.ts !== 'string' || !entry.ts.startsWith(day)) continue;
      const entryAsset = typeof entry.intent.asset === 'string' && entry.intent.asset ? entry.intent.asset : 'NEAR';
      if (entryAsset !== asset) continue;
      const value = parseDecimal(entry.intent.amount);
      if (value !== null) total += value;
    }
    return formatDecimal(total);
  }
}

module.exports = { Ledger, GENESIS };
