const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { keccak_512 } = require("@noble/hashes/sha3.js");
const { loadSdk } = require("../../scripts/lib/sdk");

const root = path.resolve(__dirname, "../..");
const vectors = JSON.parse(fs.readFileSync(path.join(root, "test/vectors/claim-labels.json"), "utf8"));
const suite = fs.readFileSync(path.join(root, "test/hyperion/semantic/QNSClaimController.hyp"), "utf8");
const labelBytes = (vector) => (vector.labelHex !== undefined ? Buffer.from(vector.labelHex, "hex") : Buffer.from(vector.label, "utf8"));
// Hyperion 0.4.0 selectors: the first four bytes of the Keccak-512 hash of the signature.
const selector = (signature) => Buffer.from(keccak_512(Buffer.from(signature, "utf8"))).subarray(0, 4).toString("hex");
const ERROR_SIGNATURES = {
    EmptyLabel: "EmptyLabel()",
    LabelTooLong: "LabelTooLong(uint256)",
    InvalidLabelCharacter: "InvalidLabelCharacter(uint256)",
    ReservedHyphenPattern: "ReservedHyphenPattern()",
};

// The rule of QRLRegistrarController._checkLabel, written out for comparison.
function chainRule(bytes) {
    if (bytes.length === 0) return { error: "EmptyLabel" };
    if (bytes.length > vectors.maxLabelLength) return { error: "LabelTooLong", length: bytes.length };
    for (let index = 0; index < bytes.length; index++) {
        const c = bytes[index];
        const ok = (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c === 0x2d;
        if (!ok) return { error: "InvalidLabelCharacter", index };
    }
    if (bytes.length >= 4 && bytes[2] === 0x2d && bytes[3] === 0x2d) return { error: "ReservedHyphenPattern" };
    return { error: null };
}

// The SDK side: what the page does with a label before it hashes it.
function sdkOutcome(sdk, text) {
    if (text === "" || text.includes(".")) return { kind: "rejects" };
    let normalized;
    try {
        normalized = sdk.normalize(text);
    } catch {
        return { kind: "rejects" };
    }
    return { kind: normalized === text ? "accepts" : "folds", normalized };
}

test("the shared label vectors agree with the on-chain rule and the SDK profile", async () => {
    const sdk = await loadSdk();
    for (const vector of vectors.labels) {
        const bytes = labelBytes(vector);
        const chain = chainRule(bytes);
        assert.equal(chain.error, vector.error, `chain rule for ${JSON.stringify(vector)}`);
        if (vector.index !== undefined) assert.equal(chain.index, vector.index);
        if (vector.length !== undefined) assert.equal(chain.length, vector.length);
        const text = bytes.toString("utf8");
        const outcome = sdkOutcome(sdk, text);
        if (vector.error === null) {
            assert.equal(outcome.kind, "accepts", `the SDK must keep ${text} unchanged`);
        } else if (vector.error !== "EmptyLabel") {
            assert.equal(outcome.kind, vector.sdk, `SDK class for ${JSON.stringify(vector)}`);
        }
    }
});

test("the rule accepts a label exactly when the SDK returns it unchanged and it fits the cap", async () => {
    const sdk = await loadSdk();
    const alphabet = ["a", "z", "A", "Z", "0", "9", "-", "_", ".", " ", "é"];
    let seen = 0;
    const check = (text) => {
        const bytes = Buffer.from(text, "utf8");
        const sdkAccepts = sdkOutcome(sdk, text).kind === "accepts";
        assert.equal(chainRule(bytes).error === null, sdkAccepts && bytes.length <= vectors.maxLabelLength, JSON.stringify(text));
        seen += 1;
    };
    const walk = (prefix, depth) => {
        check(prefix);
        if (depth === 0) return;
        for (const character of alphabet) walk(prefix + character, depth - 1);
    };
    // Every string of up to four characters, including the double-hyphen cases.
    walk("", 4);
    assert.ok(seen > 10000);
    for (const text of ["x".repeat(63), "x".repeat(64), "ab--cd", "xn--ab"]) check(text);
});

// Reads the semantic suite's ctlClaim lines for actor 4 back into label and outcome.
function suiteClaims() {
    const claims = [];
    const pattern = /^\/\/ ctlClaim\(uint8,string,bool\): 4, 0xc0, false, (\d+)(?:, ((?:(?:"[^"]*"|hex"[0-9a-f]*")(?:, )?)+))? -> (.*?)(?: # .*)?$/;
    for (const line of suite.split("\n")) {
        const match = pattern.exec(line);
        if (!match) continue;
        const length = Number(match[1]);
        const chunks = [...(match[2] ?? "").matchAll(/hex"([0-9a-f]*)"|"([^"]*)"/g)].map((part) =>
            part[1] !== undefined ? Buffer.from(part[1], "hex") : Buffer.from(part[2], "utf8"));
        const bytes = Buffer.concat(chunks);
        assert.equal(bytes.length, length, `declared length of ${line.slice(0, 80)}`);
        claims.push({ bytes, result: match[3] });
    }
    return claims;
}

test("the semantic suite claims every shared label vector with the matching result", () => {
    const claims = suiteClaims();
    assert.equal(claims.length, vectors.labels.length);
    vectors.labels.forEach((vector, position) => {
        const claim = claims[position];
        assert.deepEqual(claim.bytes, labelBytes(vector), `vector ${position} label`);
        if (vector.error === null) {
            assert.match(claim.result, /^left\(0x[0-9a-f]{64}\)$/, `vector ${position} must succeed`);
            return;
        }
        const expected = ["FAILURE", `hex"${selector(ERROR_SIGNATURES[vector.error])}"`];
        if (vector.index !== undefined) expected.push(String(vector.index));
        if (vector.length !== undefined) expected.push(String(vector.length));
        assert.equal(claim.result, expected.join(", "), `vector ${position} must revert with ${vector.error}`);
    });
});
