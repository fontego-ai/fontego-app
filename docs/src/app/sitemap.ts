import type { MetadataRoute } from "next";
import { SITE } from "@/lib/site";
import { source } from "@/lib/source";

export const dynamic = "force-static";

/** Every page, for search engines. */
export default function sitemap(): MetadataRoute.Sitemap {
  return source.getPages().map((page) => ({ url: new URL(page.url, SITE).href.replace(/\/?$/, "/") }));
}
