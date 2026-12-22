/**
 * What the service will pay with, and the signing domain for it. The domain is taken from here and never
 * from a seller's terms, so a seller cannot choose what gets signed. Values match `@x402/evm`'s defaults.
 */
export const ASSETS = [
  {
    network: 'eip155:84532', // Base Sepolia
    chainId: 84532,
    asset: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', // USDC, 6 decimals: one atomic unit is one micro-dollar
    name: 'USDC',
    version: '2',
  },
] as const;

export const findAsset = (network: string, asset: string) =>
  ASSETS.find((a) => a.network === network && a.asset === asset.toLowerCase());
