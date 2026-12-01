import { isRecord, quantity } from "./abi.js";
import { CONTRACT_NAMES, type ContractName, type NetworkConfig } from "./networkConfig.js";
import type { RpcProvider } from "./resolver.js";
export { CONTRACT_NAMES, OPTIONAL_CONTRACT_NAMES, parseNetworkConfig } from "./networkConfig.js";
export type { ContractName, NetworkConfig, OptionalContractName } from "./networkConfig.js";

export function requireContract(config: NetworkConfig, name: ContractName): string {
  const address = config.contracts[name];
  if (address === null) throw new Error("QNS deployment is pending on this network");
  return address;
}

/** The one-transaction claim contract of this record, or null when the record does not list it. */
export function controllerAddress(config: NetworkConfig): string | null {
  return config.contracts.QRLRegistrarController ?? null;
}

export function isDeployed(config: NetworkConfig): boolean {
  return CONTRACT_NAMES.every((name) => config.contracts[name] !== null);
}

/** The wallet reported another chain id than the configured one. */
export async function assertChainId(provider: RpcProvider, config: NetworkConfig): Promise<void> {
  await checkChainId(provider, config, false);
}

async function checkChainId(
  provider: RpcProvider,
  config: NetworkConfig,
  fresh: boolean,
): Promise<void> {
  const answer = await provider.request(
    fresh ? { method: "qrl_chainId", fresh: true } : { method: "qrl_chainId" },
  );
  if (quantity(answer) !== BigInt(config.chainId)) {
    throw new Error(`Select chain ${config.chainId} in your wallet`);
  }
}

/** Guards against a second network that uses the same chain id: block 0 must be the configured one. */
export async function assertGenesis(provider: RpcProvider, config: NetworkConfig): Promise<void> {
  await checkGenesis(provider, config, false);
}

async function checkGenesis(
  provider: RpcProvider,
  config: NetworkConfig,
  fresh: boolean,
): Promise<void> {
  if (config.genesisHash) {
    const request = { method: "qrl_getBlockByNumber", params: ["0x0", false] };
    const block = await provider.request(fresh ? { ...request, fresh: true } : request);
    if (
      !isRecord(block) ||
      typeof block.hash !== "string" ||
      block.hash.toLowerCase() !== config.genesisHash
    ) {
      throw new GenesisMismatchError();
    }
  }
}

export class GenesisMismatchError extends Error {
  constructor() {
    super("The network genesis does not match the QNS configuration");
    this.name = "GenesisMismatchError";
  }
}

/**
 * Chain id and genesis of a node. `fresh` makes a transport that keeps these answers read the
 * node again; the claim path uses it so a changed network is noticed at once.
 */
export async function assertNetwork(
  provider: RpcProvider,
  config: NetworkConfig,
  fresh = false,
): Promise<void> {
  await checkChainId(provider, config, fresh);
  await checkGenesis(provider, config, fresh);
}
