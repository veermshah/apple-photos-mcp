import type { NextConfig } from "next";

const config: NextConfig = {
  poweredByHeader: false,
  serverExternalPackages: ["@electric-sql/pglite", "sharp", "@resvg/resvg-js"],
  // Bundled font for contact-sheet captions (Vercel has no system fonts).
  outputFileTracingIncludes: { "/api/**": ["./assets/**"] },
};

export default config;
