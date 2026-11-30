const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const { cryptoSignVerify } = require("@theqrl/mldsa87");
const { assertQrl2PQPrecompileTarget, precompileAddress } = require("../../scripts/lib/qrl2Target");

const CANONICAL_TRUE = `0x${"00".repeat(63)}01`;
const CANONICAL_FALSE = `0x${"00".repeat(64)}`;

function mockWeb3(verifyFn) {
    const calls = [];
    const web3 = {
        qrl: {
            call: async ({ to, data }) => {
                calls.push({ to, data });
                if (to === precompileAddress(6)) {
                    const input = Buffer.from(data.slice(2), "hex");
                    return `0x${crypto.createHash("shake256", { outputLength: 64 }).update(input).digest("hex")}`;
                }
                if (to === precompileAddress(3)) {
                    return verifyFn(Buffer.from(data.slice(2), "hex"));
                }
                throw new Error(`Unexpected call to ${to}`);
            },
        },
    };
    return { web3, calls };
}

function realVerify(failureForm = "0x") {
    return (frame) => {
        const digest = Uint8Array.from(frame.subarray(0, 64));
        const publicKey = Uint8Array.from(frame.subarray(64, 64 + 2592));
        const signature = Uint8Array.from(frame.subarray(64 + 2592, 64 + 2592 + 4627));
        const ctxLen = frame[64 + 2592 + 4627];
        const context = Uint8Array.from(frame.subarray(64 + 2592 + 4628, 64 + 2592 + 4628 + ctxLen));
        return cryptoSignVerify(signature, digest, publicKey, context) ? CANONICAL_TRUE : failureForm;
    };
}

test("assertQrl2PQPrecompileTarget verifies positive and negative ML-DSA-87 frames", async () => {
    for (const failureForm of ["0x", CANONICAL_FALSE]) {
        const { web3, calls } = mockWeb3(realVerify(failureForm));
        await assertQrl2PQPrecompileTarget(web3);
        const slot3Calls = calls.filter((entry) => entry.to === precompileAddress(3));
        assert.equal(slot3Calls.length, 3);
    }
});

test("assertQrl2PQPrecompileTarget rejects a stub verifier that accepts mutated signatures", async () => {
    const { web3 } = mockWeb3(() => CANONICAL_TRUE);
    await assert.rejects(
        assertQrl2PQPrecompileTarget(web3),
        /negative probe \(mutated signature\)/
    );
});

test("assertQrl2PQPrecompileTarget rejects a stub verifier that ignores context separation", async () => {
    let slot3Count = 0;
    const { web3 } = mockWeb3((frame) => {
        slot3Count++;
        if (slot3Count === 2) return "0x";
        return slot3Count === 1 || slot3Count === 3 ? CANONICAL_TRUE : realVerify()(frame);
    });
    await assert.rejects(
        assertQrl2PQPrecompileTarget(web3),
        /negative probe \(wrong context\)/
    );
});
