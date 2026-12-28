import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "export",
  transpilePackages: ["@ssc/analytics"],
  trailingSlash: true,
};

export default nextConfig;
