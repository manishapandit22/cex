/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // The shared packages are plain ESM in dist; Next compiles them with the app so their imports resolve the same way.
  transpilePackages: ['@cex/money', '@cex/types'],
  poweredByHeader: false,
};
export default nextConfig;
