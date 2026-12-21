import type { NextConfig } from "next";

// Always-on x402 SKU host (s424) — plain Vercel build.
const nextConfig: NextConfig = {
  typescript: { ignoreBuildErrors: true },
  reactStrictMode: false,
};

export default nextConfig;
