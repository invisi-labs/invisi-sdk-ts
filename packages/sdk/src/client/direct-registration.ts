import { MissingCapabilityError, ReceivingAddress } from "@invisi-labs/primitives";
import { buildRegistrationCalldata, type TransactionCall } from "@invisi-labs/protocol";
import { invisiAddressRegistryAbi, type Hex } from "@invisi-labs/protocol/contracts";
import { ProtocolRpcClient, Protocol } from "@invisi-labs/rpc";
import type { TrustedProvider } from "@invisi-labs/rpc/trusted-provider";
import { Interface } from "ethers/abi";
import { hexlify, zeroPadValue } from "ethers/utils";
import type { TransactionIdentity } from "../transactions/explicit-types";
import type { InvisiOptions } from "./Invisi";

type InitialRegistration = Pick<TransactionIdentity, "wallet"> & {
    chainId: bigint;
    /** Reuse only a deployment explicitly pinned to the same RPC publisher. */
    protocol?: Protocol;
};
export type DirectRegistrationPreviewOptions = InitialRegistration & {
    trustedProvider?: TrustedProvider;
};
export type DirectRegistrationExportOptions = InitialRegistration & { deadline: bigint };
export type DirectRegistrationPreview = {
    call: TransactionCall;
    ownerAddress: Hex;
    registryAddress: Hex;
    chainId: bigint;
    deadline: bigint;
    nonce: bigint;
};

/** Rebuild the exact unsigned initial registration. Never signs or broadcasts. */
export async function directRegistration(
    { provider, protocolRpc }: InvisiOptions,
    options: DirectRegistrationPreviewOptions | DirectRegistrationExportOptions,
    submit: boolean
): Promise<DirectRegistrationPreview> {
    const { wallet, chainId, protocol } = options;
    const allowed = ["wallet", "chainId", "protocol", submit ? "deadline" : "trustedProvider"];
    for (const key of Object.keys(options)) {
        if (!allowed.includes(key)) throw Error(`Unknown registration option: ${key}`);
    }
    const deadline = submit && "deadline" in options ? options.deadline : undefined;
    if (submit && typeof deadline !== "bigint") throw Error("registration deadline required");
    const trusted = !submit && "trustedProvider" in options ? options.trustedProvider : undefined;
    if (!(protocolRpc instanceof ProtocolRpcClient))
        throw new MissingCapabilityError("Protocol RPC deployment discovery");
    const deployment = protocol
        ? protocolRpc.trustedDeployment(protocol.context)
        : await protocolRpc.getDeployment(chainId);
    if (chainId !== deployment.chainId) throw Error("registration chain mismatch");
    const registry = deployment.registry;
    if (!registry) throw new MissingCapabilityError("receiving-key registry deployment");
    if (
        protocol &&
        (protocol.deployment.registry?.address !== registry.address ||
            protocol.deployment.registry.runtimeCodeHash !== registry.runtimeCodeHash ||
            protocol.deployment.protocol.runtimeCodeHash !== deployment.protocol.runtimeCodeHash)
    )
        throw Error("registration deployment pins mismatch");
    if (trusted && !trusted.trustsCompactEvents(protocolRpc))
        throw Error("registration publisher mismatch");
    const ownerAddress = wallet.ownerAddress;
    const keys = ReceivingAddress.parse(wallet.getAddress()).getReceivingKeys();
    const data = new Interface(invisiAddressRegistryAbi).encodeFunctionData("nonceOf", [
        zeroPadValue(ownerAddress, 32),
    ]) as Hex;
    const request = { to: registry.address, data };
    const read = async () => {
        if (trusted) {
            const block = await trusted.getTrustedLatestBlock();
            return { block, raw: await trusted.callContract(request, block.number) };
        }
        if (!provider) throw new MissingCapabilityError("ethers provider");
        const { EthersChainReader } = await import("../integrations/ethers");
        const reader = new EthersChainReader(provider);
        const block = await reader.getBlockByTag("latest");
        if (!block) throw Error("registration head unavailable");
        // Protocol validation checks the registry binding and code at this same height.
        await new Protocol({ deployment }).validateDeployment(provider, block);
        const raw = await provider.call({ ...request, blockTag: block.number });
        if ((await reader.getBlock(block.number)).hash !== block.hash)
            throw Error("canonical registration block changed");
        return { block, raw };
    };
    const { block, raw } = await read();
    if (block.number < registry.fromBlock || block.number < deployment.protocol.fromBlock)
        throw Error("registration before deployment");
    if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) throw Error("invalid registration nonce");
    const nonce = BigInt(raw);
    if (nonce !== 0n) throw Error("wallet is already registered");
    const expires = deadline ?? block.timestamp + 300n;
    const tx = buildRegistrationCalldata(
        { chainId, registryAddress: registry.address, now: block.timestamp },
        {
            ownerAddress,
            nonce,
            deadline: expires,
            keys: {
                viewingPublicKey: hexlify(keys.viewingPublicKey) as Hex,
                clueKey: hexlify(keys.clueKey) as Hex,
            },
        },
        "0x",
        { expectedNonce: 0n }
    );
    return {
        call: { to: tx.to, data: tx.callData, value: tx.value },
        ownerAddress,
        registryAddress: registry.address,
        chainId,
        deadline: expires,
        nonce,
    };
}
