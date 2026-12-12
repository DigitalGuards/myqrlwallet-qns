const test = require("node:test");
const assert = require("node:assert/strict");
const {
    PUBLIC_GENESIS,
    RETIRED_CHAIN_IDS,
    assertNetworkIdentity,
    isPublicGenesis,
} = require("../../scripts/lib/networkIdentity");

const PINNED = PUBLIC_GENESIS[3151910];
const LOCAL_GENESIS = `0x${"d9".repeat(64)}`;

function node({ chainId = 3151910n, genesis = PINNED } = {}) {
    return { qrl: {
        getChainId: async () => chainId,
        getBlock: async () => ({ hash: genesis }),
    } };
}

test("pins the 512-bit test network by chain and genesis", async () => {
    const config = require("../../config/testnet-512.example.json");
    assert.equal(config.chainId, 3151910);
    assert.equal(config.genesisHash, PINNED);
    assert.match(PINNED, /^0x[0-9a-f]{128}$/);
    assert.equal(await assertNetworkIdentity(node(), config), 3151910n);
    await assert.rejects(() => assertNetworkIdentity(node(), { ...config, genesisHash: undefined }), /explicit genesisHash/);
    await assert.rejects(
        () => assertNetworkIdentity(node(), { ...config, genesisHash: LOCAL_GENESIS }),
        /pinned genesis hash/
    );
    await assert.rejects(() => assertNetworkIdentity(node({ genesis: LOCAL_GENESIS }), config), /genesis hash mismatch/);
    await assert.rejects(() => assertNetworkIdentity(node({ chainId: 3151909n }), config), /chainId mismatch/);
});

test("pins the RC1 Testnet by chain and genesis", async () => {
    const config = require("../../config/rc1.example.json");
    const pinned = PUBLIC_GENESIS[32382];
    assert.equal(config.chainId, 32382);
    assert.equal(config.genesisHash, pinned);
    assert.match(pinned, /^0x[0-9a-f]{128}$/);
    assert.notEqual(pinned, PINNED);
    const rc1 = (overrides = {}) => node({ chainId: 32382n, genesis: pinned, ...overrides });
    assert.equal(await assertNetworkIdentity(rc1(), config), 32382n);
    // A remote node that claims chain 32382 must show RC1's own block 0, and the record must name it.
    await assert.rejects(() => assertNetworkIdentity(rc1({ genesis: PINNED }), config), /genesis hash mismatch/);
    await assert.rejects(() => assertNetworkIdentity(rc1(), { ...config, genesisHash: PINNED }), /pinned genesis hash/);
    await assert.rejects(() => assertNetworkIdentity(rc1(), { ...config, genesisHash: undefined }), /explicit genesisHash/);
    // The record of one network is refused by a node of the other.
    await assert.rejects(() => assertNetworkIdentity(node(), config), /chainId mismatch/);
    assert.equal(isPublicGenesis(pinned), true);
    // The tracked record is a starting point: the public node address is set, the contracts are not.
    assert.equal(config.rpcUrl, "https://qrlwallet.com/api/qrl-rpc/rc1");
    assert.deepEqual(Object.values(config.contracts), new Array(Object.keys(config.contracts).length).fill(null));
});

test("a 32-byte genesis hash is refused", async () => {
    const config = { chainId: 3151910, rpcUrl: "https://rpc.example.test", genesisHash: `0x${"ab".repeat(32)}` };
    await assert.rejects(() => assertNetworkIdentity(node(), config), /explicit genesisHash/);
});

test("a local copy of the network runs on loopback with its own block 0", async () => {
    const config = { chainId: 3151910, rpcUrl: "http://127.0.0.1:8545", genesisHash: LOCAL_GENESIS };
    assert.equal(await assertNetworkIdentity(node({ genesis: LOCAL_GENESIS }), config), 3151910n);
    assert.equal(isPublicGenesis(LOCAL_GENESIS), false);
    assert.equal(isPublicGenesis(PINNED.toUpperCase().replace(/^0X/, "0x")), true);
    // The same record pointed at a remote node must name the pinned block 0.
    await assert.rejects(
        () => assertNetworkIdentity(node({ genesis: LOCAL_GENESIS }), { ...config, rpcUrl: "https://rpc.example.test" }),
        /pinned genesis hash/
    );
    // Without a block 0 a loopback record of the public chain id is refused too.
    await assert.rejects(
        () => assertNetworkIdentity(node(), { chainId: 3151910, rpcUrl: "http://127.0.0.1:8545" }),
        /explicit genesisHash/
    );
});

test("the earlier test network is retired", async () => {
    assert.deepEqual(RETIRED_CHAIN_IDS, [3151909]);
    const config = { chainId: 3151909, rpcUrl: "http://127.0.0.1:8545", genesisHash: `0x${"d1".repeat(64)}` };
    await assert.rejects(() => assertNetworkIdentity(node({ chainId: 3151909n }), config), /earlier test network/);
});

test("keeps explicit local fixture networks loopback scoped", async () => {
    const config = { chainId: 3151908, rpcUrl: "http://127.0.0.1:32002" };
    const web3 = { qrl: { getChainId: async () => 3151908n } };
    assert.equal(await assertNetworkIdentity(web3, config), 3151908n);
    await assert.rejects(() => assertNetworkIdentity(web3, { ...config, rpcUrl: "https://rpc.example.test" }), /genesisHash/);
    await assert.rejects(() => assertNetworkIdentity(web3, { ...config, rpcUrl: "http://user:password@127.0.0.1" }), /credentials/);
});
