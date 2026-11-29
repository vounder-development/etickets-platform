/** @type {import('next').NextConfig} */
const config = {
  output: "export",
  generateBuildId: async () => process.env.EPS_BUILD_ID ?? null,
  trailingSlash: true,
  images: { unoptimized: true },
  poweredByHeader: false,
  devIndicators: false,
};

export default config;
