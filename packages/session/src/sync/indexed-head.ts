import type { DeploymentContext, ProtocolDataProvider } from "@invisi-labs/protocol";

export async function readIndexedHead(
    provider: ProtocolDataProvider,
    context: DeploymentContext,
    signal?: AbortSignal
) {
    const options = signal ? { signal } : {};
    return provider.getIndexedHead
        ? provider.getIndexedHead(context, options)
        : (await provider.getStatus(context, options)).indexedHead;
}
