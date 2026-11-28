// The Fontego docs: Fumadocs on Next.js, exported to static files (out/) for any static host.
import { createMDX } from "fumadocs-mdx/next";

const withMDX = createMDX();

/** @type {import('next').NextConfig} */
const config = {
  output: "export",
  // Every page is a folder with its index.html, so links end in a slash, as they did with Starlight.
  trailingSlash: true,
  reactStrictMode: true,
  images: { unoptimized: true },
};

export default withMDX(config);
