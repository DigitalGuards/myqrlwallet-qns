// Integration test: register a name via FIFS, set its native QRL 2.0 address,
// then resolve it end-to-end through @qns/sdk.
//
// Usage:
//   npm run sdk:build
//   QNS_CONFIG=config/<record>.json npm run register -- alice --seed-file <path>
//
// The caller's seed comes from a file (--seed-file or QNS_DEPLOYER_SEED_FILE), from
// TESTNET_SEED, or on the local Kurtosis network from QNS_PUBLIC_DEV_ACCOUNT.

const fs = require("fs");
const path = require("path");

const { Web3 } = require("@theqrl/web3");
const { loadDeployerFromEnvironment, takeSeedFileArgument } = require("./lib/loadDeployer");
const { assertNetworkIdentity } = require("./lib/networkIdentity");
const { loadSdk } = require("./lib/sdk");
const { registrationHashes } = require("./lib/registrationHashes");

const repoRoot = path.join(__dirname, "..");
const artifactsDir = path.join(repoRoot, "build", "hyperion");
let verifyNetwork;

function loadJson(p) {
    return JSON.parse(fs.readFileSync(p, "utf8"));
}

function loadAbi(contractName) {
    return loadJson(path.join(artifactsDir, `${contractName}.abi`));
}

// Sign through encodeABI + qrl.sendTransaction (the QuantaPool deployment
// pattern, GPL-3.0), so the local wallet signs on every web3 version. Under
// @theqrl/web3 1.x a `new web3.qrl.Contract(abi, addr)` did not inherit the
// wallet and its .send() asked the node to sign; 2.x shares web3.qrl.wallet.
async function sendTx(web3, contract, method, account, label) {
    const data = method.encodeABI();
    const gas = await method.estimateGas({ from: account.address });
    const tx = await web3.qrl.sendTransaction({
        chainId: await verifyNetwork(),
        from: account.address,
        to: contract.options.address,
        data,
        gas: Math.floor(Number(gas) * 1.2),
    });
    console.log(`  ${label}: ${tx.transactionHash || "submitted"}`);
    return tx;
}

// QRL Zond's RPC rejects 0x-prefixed addresses; translate to Q-prefix at the
// transport boundary. EVM return values still come back 0x-prefixed.
function toQAddr(addr) {
    if (typeof addr !== "string") return addr;
    if (addr.startsWith("0x") && addr.length === 130) return "Q" + addr.slice(2);
    return addr;
}

/** Adapter: EIP-1193-style RpcProvider shim on top of @theqrl/web3 for the SDK. */
function makeSdkProvider(web3) {
    return {
        request: async ({ method, params }) => {
            if (method === "qrl_call") {
                const [callObj, block] = params;
                return await web3.qrl.call(
                    { to: toQAddr(callObj.to), data: callObj.data },
                    block || "latest"
                );
            }
            throw new Error(`SDK provider shim: unsupported method ${method}`);
        },
    };
}

async function main(options = {}) {
    const injected = Object.keys(options).length > 0;
    if (!injected) require("dotenv").config({ path: path.join(repoRoot, ".env") });
    const env = options.env ?? (injected ? {} : process.env);
    const configPath = env.QNS_CONFIG
        ? path.resolve(repoRoot, env.QNS_CONFIG)
        : path.join(repoRoot, "config", "local-qip55.json");
    const { seedFile, rest } = takeSeedFileArgument(options.argv ?? (injected ? [] : process.argv.slice(2)));
    if (rest.length > 1) throw new Error("Usage: register-and-resolve.js [label] [--seed-file <path>]");
    const requestedLabel = options.requestedLabel ?? rest[0] ?? "alice";
    const forwardOnlyValue = env.QNS_FORWARD_ONLY || "0";
    if (forwardOnlyValue !== "0" && forwardOnlyValue !== "1") {
        throw new Error("QNS_FORWARD_ONLY must be 0 or 1");
    }
    const forwardOnly = forwardOnlyValue === "1";

    // Load and apply the same normalization implementation used by SDK reads
    // before deriving a labelhash or submitting any transaction.
    const sdk = options.sdk ?? await loadSdk();
    const config = options.config ?? loadJson(configPath);
    const web3 = options.web3 ?? new Web3(config.rpcUrl);
    const { nameLabel, fullName, labelHash, node } = registrationHashes(requestedLabel, config.tld, sdk, web3);

    const registryAddress = config.contracts?.QNSRegistry;
    if (!registryAddress) {
        throw new Error(`${configPath} is missing contracts. Run deploy:testnet first.`);
    }
    for (const contractName of ["FIFSQRLRegistrar", "QRLPublicResolver"]) {
        if (!config.contracts?.[contractName]) {
            throw new Error(`${configPath} is missing ${contractName}`);
        }
    }
    if (!forwardOnly && !config.contracts?.ReverseRegistrar) {
        throw new Error(
            `${configPath} is missing ReverseRegistrar; set QNS_FORWARD_ONLY=1 to run an explicit forward-only check`
        );
    }

    console.log("=".repeat(60));
    console.log(`QNS integration test: ${fullName}`);
    console.log("=".repeat(60));
    console.log(`Provider:   ${config.rpcUrl}`);
    console.log(`Registry:   ${registryAddress}`);
    console.log(`Resolver:   ${config.contracts.QRLPublicResolver}`);
    console.log(`FIFS:       ${config.contracts.FIFSQRLRegistrar}`);

    verifyNetwork = () => assertNetworkIdentity(web3, config);
    const chainId = await verifyNetwork();
    if (Number(chainId) !== config.chainId) {
        throw new Error(`chainId mismatch: expected ${config.chainId}, got ${chainId}`);
    }
    const account = (options.loadAccount ?? loadDeployerFromEnvironment)(web3, {
        repoRoot,
        rpcUrl: config.rpcUrl,
        chainId,
        genesisHash: config.genesisHash,
        env,
        seedFile,
    });
    console.log(`Caller:     ${account.address}`);

    const registry = new web3.qrl.Contract(
        loadAbi("QNSRegistry"),
        registryAddress
    );
    const fifs = new web3.qrl.Contract(
        loadAbi("FIFSQRLRegistrar"),
        config.contracts.FIFSQRLRegistrar
    );
    const resolver = new web3.qrl.Contract(
        loadAbi("QRLPublicResolver"),
        config.contracts.QRLPublicResolver
    );
    const reverseRegistrar = !forwardOnly && config.contracts.ReverseRegistrar
        ? new web3.qrl.Contract(
              loadAbi("ReverseRegistrar"),
              config.contracts.ReverseRegistrar
          )
        : null;

    console.log(`\nlabelhash(${nameLabel}) = ${labelHash}`);
    console.log(`namehash(${fullName}) = ${node}`);

    // ------------------------------------------------------------
    // 1. Register alice.qrl (idempotent: skip if already owned by us)
    // ------------------------------------------------------------
    console.log("\n[1/6] FIFS register");
    const currentOwner = await registry.methods.owner(node).call();
    const ownedByUs = currentOwner.toLowerCase() === account.address.toLowerCase();
    if (ownedByUs) {
        console.log(`  skip: node already owned by deployer (${currentOwner})`);
    } else {
        console.log(`  current owner: ${currentOwner}; registering to ${account.address}`);
        await sendTx(
            web3,
            fifs,
            fifs.methods.register(labelHash, account.address),
            account,
            "fifs.register"
        );
    }
    const ownerAfterRegistration = await registry.methods.owner(node).call();
    if (ownerAfterRegistration.toLowerCase() !== account.address.toLowerCase()) {
        throw new Error(
            `registration ownership mismatch: got ${ownerAfterRegistration}, expected ${account.address}`
        );
    }

    // ------------------------------------------------------------
    // 2. Point node at the resolver (skip if already pointed)
    // ------------------------------------------------------------
    console.log("\n[2/6] registry.setResolver");
    const currentResolver = await registry.methods.resolver(node).call();
    if (currentResolver.toLowerCase() === config.contracts.QRLPublicResolver.toLowerCase()) {
        console.log(`  skip: already pointing at ${currentResolver}`);
    } else {
        await sendTx(
            web3,
            registry,
            registry.methods.setResolver(node, config.contracts.QRLPublicResolver),
            account,
            "registry.setResolver"
        );
    }

    // ------------------------------------------------------------
    // 3. Store the native 64-byte address for forward and reverse confirmation.
    // ------------------------------------------------------------
    console.log("\n[3/6] resolver.setAddr (native 64-byte address)");
    const currentAddr = await resolver.methods.addr(node).call();
    const wantAddr = account.address.toLowerCase().replace(/^0x/, "q");
    if (currentAddr && currentAddr.toLowerCase().replace(/^0x/, "q") === wantAddr) {
        console.log(`  skip: addr already = ${currentAddr}`);
    } else {
        await sendTx(
            web3,
            resolver,
            resolver.methods.setAddr(node, account.address),
            account,
            "resolver.setAddr"
        );
    }

    // ------------------------------------------------------------
    // 4. Reverse: set deployer's addr.reverse primary name to this name
    // ------------------------------------------------------------
    if (reverseRegistrar) {
        console.log("\n[4/6] reverseRegistrar.setName");
        const reverseNode = await reverseRegistrar.methods.node(account.address).call();
        const existingName = await resolver.methods.name(reverseNode).call();
        if (existingName === fullName) {
            console.log(`  skip: reverse already = ${existingName}`);
        } else {
            console.log(`  current: "${existingName || ""}" -> "${fullName}"`);
            await sendTx(
                web3,
                reverseRegistrar,
                reverseRegistrar.methods.setName(fullName),
                account,
                "reverseRegistrar.setName"
            );
        }
    } else {
        console.log("\n[4/6] reverse: skipped by explicit QNS_FORWARD_ONLY=1");
    }

    // ------------------------------------------------------------
    // 5. Forward resolve via @qns/sdk
    // ------------------------------------------------------------
    console.log("\n[5/6] SDK forward resolve");
    const provider = makeSdkProvider(web3);
    const cfg = { registry: registryAddress, provider };

    const resolverFromSdk = await sdk.getResolver(fullName, cfg);
    console.log(`  SDK getResolver: ${resolverFromSdk}`);

    const resolvedAddress = await sdk.resolveName(fullName, cfg);
    if (resolvedAddress === null) {
        throw new Error(`resolveName returned null for ${fullName}`);
    } else {
        console.log(`  resolveName:     ${resolvedAddress}`);
        if (resolvedAddress.toLowerCase() !== wantAddr) {
            throw new Error(
                `MISMATCH: sdk returned ${resolvedAddress}, expected ${account.address}`
            );
        }
    }

    // ------------------------------------------------------------
    // 6. Reverse resolve via @qns/sdk
    // ------------------------------------------------------------
    if (reverseRegistrar) {
        console.log("\n[6/6] SDK reverse resolve");
        const reverseName = await sdk.lookupAddress(account.address, cfg);
        console.log(`  lookupAddress:   ${reverseName}`);
        if (reverseName !== fullName) {
            throw new Error(
                `MISMATCH: lookupAddress returned "${reverseName}", expected "${fullName}"`
            );
        }
        const verified = await sdk.verifyReverse(account.address, cfg);
        console.log(`  verifyReverse:   ${verified}`);
        if (verified !== fullName) {
            throw new Error(
                `MISMATCH: verifyReverse returned "${verified}", expected "${fullName}", forward-confirm failed`
            );
        }
    } else {
        console.log("\n[6/6] SDK reverse resolve: skipped by explicit QNS_FORWARD_ONLY=1");
    }

    console.log("\n" + "=".repeat(60));
    if (reverseRegistrar) {
        console.log(`OK: ${fullName} resolves end-to-end (forward + reverse + forward-confirm).`);
    } else {
        console.log(`OK: ${fullName} passes the explicit forward-only resolution check.`);
    }
    console.log("=".repeat(60));
}

if (require.main === module) main().catch((err) => {
    console.error("\nIntegration test failed:", err.message);
    if (err.data) console.error("Data:", err.data);
    process.exit(1);
});

module.exports = { main };
