// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title LedgerAnchor — owner-signed checkpoints of the Solvent Guard audit ledger
/// @notice The off-chain ledger (src/ledger.js) is a hash chain: it shows that its lines
/// agree with each other, not that they are the lines that existed yesterday. Anyone who
/// can write the file can recompute it from GENESIS. This contract fixes that: the owner
/// periodically records the ledger head (hash of entry `seq`) on chain. A rewrite of any
/// entry up to an anchored `seq` no longer matches.
/// @dev Separate from SolventGuardVault on purpose: the vault stays minimal and frozen.
/// The anchor transaction is sent by the owner, so the transaction itself is the owner's
/// signature over the head. The guard process never holds this key.
contract LedgerAnchor {
    address public immutable owner;

    bytes32 public head; // ledger entry hash at `seq` (sha-256, as in src/ledger.js)
    uint64 public seq; // last anchored sequence number

    /// @param cid optional: where the entries behind this head can be fetched ("" = none).
    ///   Kept in the event only, not in storage.
    event Anchored(address indexed owner, uint64 indexed seq, bytes32 head, string cid);

    error OnlyOwner();
    error ZeroHead();
    error SeqNotIncreasing();

    constructor() {
        owner = msg.sender;
    }

    function anchor(bytes32 head_, uint64 seq_, string calldata cid_) external {
        if (msg.sender != owner) revert OnlyOwner();
        if (head_ == bytes32(0)) revert ZeroHead();
        if (seq_ <= seq) revert SeqNotIncreasing();
        head = head_;
        seq = seq_;
        emit Anchored(msg.sender, seq_, head_, cid_);
    }
}
