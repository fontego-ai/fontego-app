// Who is calling, by address: for counting failed sign-ins and how much an anonymous caller asks for.

import type { ServerHandle } from "./operation.ts";

/**
 * The caller's address: from the header the proxy in front sets (`clientIpHeader` in the config), or else the
 * connection's. Only trust the header when every request comes through that proxy.
 */
export function clientIp(req: Request, server: ServerHandle | undefined, header: string | null): string | null {
  if (header) {
    const v = req.headers.get(header)?.split(",")[0]?.trim();
    if (v) return v.slice(0, 64);
  }
  return server?.requestIP?.(req)?.address ?? null;
}

/**
 * The key to count an address under. An IPv6 machine usually has a whole /64 to pick addresses from, so it counts
 * as one; an IPv4 address counts as itself.
 */
export function addressKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1]!;
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const full = ip.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return `${full.slice(0, 4).map((h) => h.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}
