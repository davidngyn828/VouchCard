import { privateKeyToAccount } from 'viem/accounts';
import { findAsset } from './assets';
import type { Terms } from './terms';

export type Authorization3009 = {
  from: string;
  to: string;
  value: bigint;
  validAfter: number;
  validBefore: number;
  nonce: `0x${string}`;
};

/** The EIP-3009 `TransferWithAuthorization` message for one supported asset. */
export function typedData(network: string, asset: string, auth: Authorization3009) {
  const known = findAsset(network, asset);
  if (!known) throw new Error('unsupported asset');
  return {
    domain: { name: known.name, version: known.version, chainId: known.chainId, verifyingContract: known.asset },
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization',
    message: {
      from: auth.from as `0x${string}`,
      to: auth.to as `0x${string}`,
      value: auth.value,
      validAfter: BigInt(auth.validAfter),
      validBefore: BigInt(auth.validBefore),
      nonce: auth.nonce,
    },
  } as const;
}

export const walletAddress = (key: `0x${string}`): string => privateKeyToAccount(key).address.toLowerCase();

/** The `PAYMENT-SIGNATURE` header value. Whoever holds it can collect the money. */
export async function signPayment(key: `0x${string}`, terms: Terms, auth: Authorization3009): Promise<string> {
  const signature = await privateKeyToAccount(key).signTypedData(typedData(terms.network, terms.asset, auth));
  const authorization = {
    from: auth.from,
    to: auth.to,
    value: auth.value.toString(),
    validAfter: auth.validAfter.toString(),
    validBefore: auth.validBefore.toString(),
    nonce: auth.nonce,
  };
  return Buffer.from(
    JSON.stringify({
      x402Version: 2,
      ...(terms.resource ? { resource: terms.resource } : {}),
      accepted: terms.accepted,
      payload: { signature, authorization },
    }),
  ).toString('base64');
}
