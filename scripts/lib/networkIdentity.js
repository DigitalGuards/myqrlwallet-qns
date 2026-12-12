// Block 0 of each public QRL 2.0 network these scripts deploy to or administer, by chain id.
// Chain 32382 is the QRL Foundation's QRL v2.0 RC1 Testnet, joined on 12 Dec 2026. Chain 3151910 is
// the test network before it, started on 8 Dec 2026. Both have 64-byte block and transaction
// hashes and Keccak-512 selectors and event topics.
const PUBLIC_GENESIS = Object.freeze({
    32382: "0x880e3f8219e3973925460db9301c8a7c5a749ba112bf53d2cf147753d9a95aab5b9daea6da1e87e9d55ec622db2e98bf71b6728e1b8a65585d7a59b93785b1e7",
    3151910: "0xf0866f8b77f56b0cc5e179300fd361a97e066df706f131a57dbb062f6f8a05ad3ccb7c4b3373565e75a8e5efff0d7d3fe06c6f3484058945d885e18b71089d10",
});
// The earlier test network: 32-byte hashes and Keccak-256 selectors. Contracts compiled by
// Hyperion 0.4.0 and @theqrl/web3 6.0.0 do not work there.
const RETIRED_CHAIN_IDS = Object.freeze([3151909]);
const GENESIS_PATTERN = /^0x[0-9a-f]{128}$/;

function isLoopbackHost(hostname) {
    return ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}

/** True when the hash is block 0 of a pinned public network. */
function isPublicGenesis(genesisHash) {
    return typeof genesisHash === "string" && Object.values(PUBLIC_GENESIS).includes(genesisHash.toLowerCase());
}

async function assertNetworkIdentity(web3, config) {
    if (!Number.isSafeInteger(config.chainId) || config.chainId <= 0) {
        throw new Error("Deployment config requires a positive safe chainId");
    }
    const rpc = new URL(config.rpcUrl);
    if (!["http:", "https:"].includes(rpc.protocol) || rpc.username || rpc.password) {
        throw new Error("Deployment RPC must use HTTP(S) without embedded credentials");
    }
    const loopback = isLoopbackHost(rpc.hostname);
    const expectedChainId = BigInt(config.chainId);
    const expectedGenesis = config.genesisHash;
    if (RETIRED_CHAIN_IDS.includes(config.chainId)) {
        throw new Error(
            `Chain ${config.chainId} is the earlier test network with 32-byte hashes; ` +
                "these scripts and contracts target the networks with 64-byte hashes (chains 32382 and 3151910)"
        );
    }
    const pinned = PUBLIC_GENESIS[config.chainId];
    if (pinned !== undefined) {
        // A local copy of a public network shares its chain id: it names its own block 0 and
        // runs on a loopback node. A remote node of that chain id must be the pinned one.
        if (!GENESIS_PATTERN.test(expectedGenesis || "")) {
            throw new Error(`Chain ${config.chainId} requires an explicit genesisHash`);
        }
        if (expectedGenesis !== pinned && !loopback) {
            throw new Error(`Chain ${config.chainId} requires the pinned genesis hash`);
        }
    }
    if ((!loopback || expectedGenesis !== undefined) && !GENESIS_PATTERN.test(expectedGenesis || "")) {
        throw new Error("Deployment config requires an explicit genesisHash");
    }
    const chainId = BigInt(await web3.qrl.getChainId());
    if (chainId !== expectedChainId) throw new Error("chainId mismatch");
    if (expectedGenesis !== undefined) {
        const genesis = await web3.qrl.getBlock("0x0", false);
        if (typeof genesis?.hash !== "string" || genesis.hash.toLowerCase() !== expectedGenesis) {
            throw new Error("genesis hash mismatch");
        }
    }
    return chainId;
}

module.exports = {
    GENESIS_PATTERN,
    PUBLIC_GENESIS,
    RETIRED_CHAIN_IDS,
    assertNetworkIdentity,
    isLoopbackHost,
    isPublicGenesis,
};
