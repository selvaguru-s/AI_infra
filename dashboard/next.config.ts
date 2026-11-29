import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  transpilePackages: ["@gateway/ui"],
  // dev only: allow opening the dev server from another device via the machine's LAN IP
  allowedDevOrigins: ["192.168.0.115", "192.168.0.128"], // the machine's LAN address changes with the router (DHCP): add the current one here
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ],
      },
    ];
  },
};

export default nextConfig;
