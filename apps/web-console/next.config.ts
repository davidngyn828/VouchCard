import type { NextConfig } from 'next';

const gateway = process.env.GATEWAY_URL ?? 'http://127.0.0.1:4010';

const config: NextConfig = {
  // The browser talks to one origin; the gateway is behind it.
  rewrites: async () => [{ source: '/api/:path*', destination: `${gateway}/:path*` }],
  transpilePackages: ['@vouchcard/mandate-dsl'],
  // So the browser test can run beside a console you have open.
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  allowedDevOrigins: ['127.0.0.1'],
  devIndicators: false,
};

export default config;
