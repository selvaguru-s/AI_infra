import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  transpilePackages: ["@gateway/ui"],
  // dev only: allow opening the dev server from another device via the machine's LAN IP
  allowedDevOrigins: ["192.168.0.115"],
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" }, // an internal tool: never indexed
        ],
      },
    ];
  },
};

export default nextConfig;
