import { describe, expect, it } from "vitest";
import { keccak_256 } from "@noble/hashes/sha3";

import vectors from "./fixtures/qns-vectors.json";
import { namehash, nodeToHex } from "./namehash.js";
import { reverseNodeFor, sha3HexAddress } from "./resolver.js";
import { encodeMLDSA87VerifyInput } from "./crypto.js";
import { eventTopic, hashText, selector } from "./abi.js";

const hex = (bytes: Uint8Array): string =>
  "0x" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

describe("shared known-answer vectors", () => {
  it("pins the reverse-label encoding", () => {
    expect(sha3HexAddress(vectors.reverse.address)).toBe(vectors.reverse.sha3HexAddress);
    expect(reverseNodeFor(vectors.reverse.address)).toBe(vectors.reverse.node);
  });

  it("pins namehash values including the ENS addr.reverse constant", () => {
    for (const [name, node] of Object.entries(vectors.namehash)) {
      expect(nodeToHex(namehash(name))).toBe(node);
    }
  });

  it("pins Keccak-512 selectors and event topics to the hypc 0.4.0 output", () => {
    // From `hypc --hashes` (Hyperion 0.4.0) on the QNS registry and public resolver.
    expect(selector("addr(bytes32)")).toBe("0x7714d97b");
    expect(selector("resolver(bytes32)")).toBe("0xca378e35");
    expect(selector("owner(bytes32)")).toBe("0x725cf7e7");
    expect(selector("supportsInterface(bytes4)")).toBe("0x423fc3bb");
    expect(eventTopic("NewOwner(bytes32,bytes32,address)")).toBe(
      "0x9b4808080785f99658aaecb0beab1f3a94dd7f6694f2b9157e53c52880385590abeb1509574571b375763f87a82cf957cc01b3edf0c8eb0ed98d988a7ea4fc3c",
    );
    expect(eventTopic("Transfer(bytes32,address)")).toBe(
      "0x4cad49a06f06107a03b994981fa19a5b09de5bd484c5b848ea07ba5a72e83256ca1f639d76e5bbdca697962e784239abff921335d882422b228ac0a963b78516",
    );
    expect(eventTopic("NameChanged(bytes32,string)")).toBe(
      "0x2a091fd67fed38972677f555d31c5c4f70245d893d5f0e0bb975b8d4e5f6eee231b6a8d0b64626962b0fe6d963ceba4fb569586973e5cf45890945af5ee203b9",
    );
    // Label hashes and name nodes stay Keccak-256, as the contracts compute them.
    expect(hashText("alice")).toBe(
      "0x9c0257114eb9399a2985f8e75dad7600c5d89fe3824ffa99ec1c3eb8bf3b0501",
    );
  });

  it("pins the ML-DSA-87 precompile frame layout", () => {
    const digest = new Uint8Array(64).fill(vectors.mldsaFrame.digestFill);
    const publicKey = new Uint8Array(2592).fill(vectors.mldsaFrame.publicKeyFill);
    const signature = new Uint8Array(4627).fill(vectors.mldsaFrame.signatureFill);
    const context = new TextEncoder().encode(vectors.mldsaFrame.context);
    const frame = encodeMLDSA87VerifyInput(digest, signature, publicKey, context);
    expect(frame.length).toBe(vectors.mldsaFrame.totalLength);
    expect(hex(keccak_256(frame))).toBe(vectors.mldsaFrame.keccak256);
  });
});
