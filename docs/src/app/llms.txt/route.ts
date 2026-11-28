import { docsLlms, source } from "@/lib/source";
import { LLMS_FIRST, LLMS_INTRO } from "@/lib/site";

export const revalidate = false;

/** The index for agents: what to do first, the pages to read first, then every page in the sidebar's order. */
export async function GET() {
  const first = LLMS_FIRST.flatMap((slug) => {
    const page = source.getPage(slug.split("/"));
    return page ? [`- [${page.data.title}](/llms.mdx${page.url.replace(/\/$/, "")}.md): ${page.data.description ?? ""}`] : [];
  });
  const index = docsLlms.index().replace(/^# .*\n+/, "");
  const body = `${LLMS_INTRO}\n## Read first\n\n${first.join("\n")}\n\n## Every page\n\n${index}`;
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
