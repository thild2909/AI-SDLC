// @ts-check
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

/**
 * `output: 'standalone'` (container image) is controlled by MSN_CONSOLE_STANDALONE=1|0. Default: on, except on win32,
 * where copying traced files needs symlink rights most developer accounts lack.
 */
const standalone = process.env.MSN_CONSOLE_STANDALONE ? process.env.MSN_CONSOLE_STANDALONE === '1' : process.platform !== 'win32';

/** Static security headers. The CSP (with a per-request nonce) is set by middleware.ts. */
const securityHeaders = [
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Build stamp inlined into server AND browser code: /api/chat returns it so a tab opened before an update notices
  // it runs an older build (version skew) and asks for a reload instead of failing on new event / card types.
  env: { MSN_BUILD_STAMP: new Date().toISOString() },
  ...(standalone ? { output: 'standalone' } : {}),
  outputFileTracingRoot: repoRoot,
  distDir: process.env.NEXT_DIST_DIR || '.next', // separate dist dirs let parallel builds / dev servers coexist
  // The Agent SDK spawns the bundled Claude Code executable; it must stay a runtime dependency, not be bundled.
  serverExternalPackages: ['@anthropic-ai/claude-agent-sdk'],
  poweredByHeader: false,
  reactStrictMode: true,
  eslint: { ignoreDuringBuilds: true },
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
