import { headerRules } from './security-headers.mjs';

const api = process.env.API_INTERNAL_URL ?? 'http://localhost:3001';
/** @type {import('next').NextConfig} */
export default {
  transpilePackages: ['@skillescrow/shared'],
  // Source maps are not served publicly. Upload them to the error tracker from CI instead.
  productionBrowserSourceMaps: false,
  async headers() {
    return headerRules(process.env);
  },
  async rewrites() {
    return [
      { source: '/api/:path*', destination: `${api}/:path*` },
      { source: '/health', destination: `${api}/health` },
    ];
  },
};
