import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // The shared packages are plain ESM in dist; Next compiles them with the app so their imports resolve the same way.
  transpilePackages: ['@cex/money', '@cex/types'],
  poweredByHeader: false,
  // A self-contained server (apps/web/server.js plus only the files it needs) for the Docker image. The tracing root is
  // the repository root so files from the shared packages are found.
  output: 'standalone',
  outputFileTracingRoot: path.join(here, '../..'),
};
export default nextConfig;
