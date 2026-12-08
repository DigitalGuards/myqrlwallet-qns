// Plan the QRLRegistrarController deployment for an existing QNS record.
//
//   QNS_CONFIG=config/testnet-512.json npm run plan:controller
//       dry run (default): prints the plan, no network, no key
//   QNS_CONFIG=... npm run plan:controller -- --deploy --seed-file <path>
//       deploys the controller, prints the grant call and record entries
//   QNS_CONFIG=... npm run plan:controller -- --deploy --send-grant --seed-file <path>
//       also sends ReverseRegistrar.setController when the signer owns it
// The signer's seed comes from a file (--seed-file or QNS_DEPLOYER_SEED_FILE), from
// TESTNET_SEED, or on the local Kurtosis network from QNS_PUBLIC_DEV_ACCOUNT.
const fs = require("node:fs");
const path = require("node:path");
const { Web3 } = require("@theqrl/web3");
const { loadGovernanceConfig } = require("./lib/governance");
const { makeRedactor, parseArguments, runControllerPlan } = require("./lib/controllerPlan");
const { verifyArtifactManifest } = require("./lib/hyperionArtifacts");
const { loadDeployerFromEnvironment, takeSeedFileArgument } = require("./lib/loadDeployer");
const { assertNetworkIdentity } = require("./lib/networkIdentity");
const { loadSdk } = require("./lib/sdk");
const { printError } = require("./lib/errors");
const { inspect } = require("node:util");

const repoRoot = path.resolve(__dirname, "..");

// Everything this script prints passes through the redactor once the record is read.
let redact = makeRedactor(null);
const artifactsDir = path.join(repoRoot, "build", "hyperion");

function loadArtifact(name) {
    const manifest = verifyArtifactManifest({ hyperionRoot: path.join(repoRoot, "contracts", "hyperion"), artifactsDir });
    if (!manifest.contracts.some((entry) => entry.contractName === name)) {
        throw new Error(`Verified Hyperion manifest does not contain ${name}; run npm run compile`);
    }
    return {
        abi: JSON.parse(fs.readFileSync(path.join(artifactsDir, `${name}.abi`), "utf8")),
        bytecode: `0x${fs.readFileSync(path.join(artifactsDir, `${name}.bin`), "utf8").trim()}`,
    };
}

// Loads the signer only now, after the arguments and the record were accepted.
function signerFromEnvironment(web3, config, chainId, seedFile) {
    let fileEnv = {};
    try {
        fileEnv = require("dotenv").parse(fs.readFileSync(path.join(repoRoot, ".env")));
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
    const env = {};
    for (const name of ["TESTNET_SEED", "QNS_DEPLOYER_SEED_FILE", "QNS_PUBLIC_DEV_ACCOUNT", "QNS_PUBLIC_DEV_CHAIN_ID"]) {
        const value = process.env[name] ?? fileEnv[name];
        if (value !== undefined) env[name] = value;
    }
    return loadDeployerFromEnvironment(web3, {
        repoRoot, rpcUrl: config.rpcUrl, chainId, genesisHash: config.genesisHash, env, seedFile,
    });
}

function web3Chain({ web3, config, sdk, seedFile }) {
    const { abi } = sdk;
    let account;
    let chainId;
    const signer = async () => {
        if (!account) {
            chainId ??= await assertNetworkIdentity(web3, config);
            account = signerFromEnvironment(web3, config, chainId, seedFile);
            if (config.deployer && abi.canonicalAddress(account.address) !== abi.canonicalAddress(config.deployer)) {
                throw new Error("The signing account must be the deployer named in the record");
            }
        }
        return account;
    };
    return {
        async assertNetwork() {
            chainId = await assertNetworkIdentity(web3, config);
        },
        async hasCode(address) {
            const code = await web3.qrl.getCode(address, "latest");
            return typeof code === "string" && /[1-9a-fA-F]/.test(code.replace(/^0x/, ""));
        },
        async call(to, signature, args = []) {
            const word = (arg) => (arg.startsWith("0x") ? abi.bytes32Word(arg) : abi.addressWord(arg));
            const data = abi.selector(signature) + args.map(word).join("");
            return web3.qrl.call({ to, data }, "latest");
        },
        async sender() {
            return abi.canonicalAddress((await signer()).address);
        },
        async deploy(constructorArguments) {
            const from = (await signer()).address;
            const artifact = loadArtifact("QRLRegistrarController");
            const contract = new web3.qrl.Contract(artifact.abi);
            const deployTx = contract.deploy({ data: artifact.bytecode, arguments: constructorArguments });
            const gas = await deployTx.estimateGas({ from });
            const deployed = await deployTx.send({ chainId: await assertNetworkIdentity(web3, config), from, gas: (BigInt(gas) * 120n + 99n) / 100n });
            return deployed.options.address;
        },
        async send(to, data) {
            const from = (await signer()).address;
            const gas = await web3.qrl.estimateGas({ from, to, data });
            const receipt = await web3.qrl.sendTransaction({
                from, to, data, chainId: await assertNetworkIdentity(web3, config), gas: (BigInt(gas) * 120n + 99n) / 100n,
            });
            if (receipt?.status === undefined || BigInt(receipt.status) !== 1n) throw new Error("The grant transaction failed");
            return receipt;
        },
    };
}

async function main(argv = process.argv.slice(2)) {
    const { seedFile, rest } = takeSeedFileArgument(argv);
    const mode = parseArguments(rest);
    if (seedFile !== undefined && !mode.deploy) throw new Error("--seed-file needs --deploy");
    try {
        const record = JSON.parse(fs.readFileSync(path.resolve(repoRoot, process.env.QNS_CONFIG ?? ""), "utf8"));
        redact = makeRedactor(record.rpcUrl, { network: record.network, chainId: record.chainId });
    } catch {
        // The loader below reports a missing or invalid record.
    }
    const parsed = await loadGovernanceConfig(process.env.QNS_CONFIG);
    // The SDK parser keeps only its own six contracts; read the raw entry too.
    const raw = JSON.parse(fs.readFileSync(path.resolve(repoRoot, process.env.QNS_CONFIG), "utf8"));
    const config = { ...parsed, contracts: { ...parsed.contracts, QRLRegistrarController: raw.contracts?.QRLRegistrarController ?? null } };
    const sdk = await loadSdk();
    const chain = mode.deploy ? web3Chain({ web3: new Web3(config.rpcUrl), config, sdk, seedFile }) : null;
    return runControllerPlan({ config, sdk, mode, chain, log: (line) => console.log(redact(line)) });
}

// Prints a failure with the record's RPC address, host and path removed,
// including the cause chain that a failed connection fills with them.
function reportFailure(error, log = console.error) {
    printError("Controller plan failed:", error, (...args) =>
        log(redact(args.map((arg) => (typeof arg === "string" ? arg : inspect(arg, { depth: 4 }))).join(" "))));
}

if (require.main === module) main().catch((error) => {
    reportFailure(error);
    process.exitCode = 1;
});

module.exports = { main, reportFailure, web3Chain };
