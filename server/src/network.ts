// What the server reaches on its own when someone outside names an address (a Git repository to import, an app's
// metadata document): only the public internet. Callers resolve the host, check every address, and connect to the
// very addresses checked, so DNS can't swap them afterwards.

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * The ranges the server never reaches on someone else's behalf (unless its config allows it): this machine, its
 * networks, a VPN, and the special-use addresses of RFC 6890.
 */
const PRIVATE_V4: Array<[number, number]> = [
  [0x00000000, 8], // "this network"
  [0x0a000000, 8], // 10/8
  [0x64400000, 10], // 100.64/10: carrier-grade NAT, and Tailscale
  [0x7f000000, 8], // loopback
  [0xa9fe0000, 16], // link-local, and cloud metadata at 169.254.169.254
  [0xac100000, 12], // 172.16/12, Docker's networks among them
  [0xc0000000, 24], // IETF protocol assignments
  [0xc0000200, 24], // documentation
  [0xc0a80000, 16], // 192.168/16
  [0xc6120000, 15], // benchmarking
  [0xc6336400, 24], // documentation
  [0xcb007100, 24], // documentation
  [0xe0000000, 3], // multicast and reserved, up to 255.255.255.255
];

function v4Number(ip: string): number {
  return ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
}

function v6Groups(ip: string): number[] {
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const parse = (part: string) => (part ? part.split(":") : []).flatMap((g) => {
    if (g.includes(".")) {
      const n = v4Number(g);
      return [n >>> 16, n & 0xffff];
    }
    return [parseInt(g, 16)];
  });
  const left = parse(head);
  const right = parse(tail);
  return ip.includes("::") ? [...left, ...Array(8 - left.length - right.length).fill(0), ...right] : left;
}

/**
 * Whether an address belongs to this machine, a private network or a special use, so nothing asked from outside reaches
 * it. IPv6 is the internet only within global unicast (2000::/3), less what is special there; an IPv4 address carried
 * inside an IPv6 one (mapped, translated, compatible, NAT64, 6to4) is judged as itself.
 */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const n = v4Number(ip);
    return PRIVATE_V4.some(([base, bits]) => n >>> (32 - bits) === base >>> (32 - bits));
  }
  if (isIP(ip) !== 6) return true;
  const g = v6Groups(ip);
  const v4 = (hi: number, lo: number) => `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`;
  const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  if (zeros(0, 5) && g[5] === 0xffff) return isPrivateAddress(v4(g[6]!, g[7]!)); // ::ffff:a.b.c.d, mapped
  if (zeros(0, 4) && g[4] === 0xffff && g[5] === 0) return isPrivateAddress(v4(g[6]!, g[7]!)); // ::ffff:0:a.b.c.d, translated
  if (zeros(0, 6)) return g[6] === 0 && g[7]! <= 1 ? true : isPrivateAddress(v4(g[6]!, g[7]!)); // ::, ::1 and ::a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b) return zeros(2, 6) ? isPrivateAddress(v4(g[6]!, g[7]!)) : true; // NAT64; 64:ff9b:1::/48 is local
  const first = g[0]!;
  if ((first & 0xe000) !== 0x2000) return true; // outside global unicast: unique local, link-local, site-local, multicast...
  if (first === 0x2002) return isPrivateAddress(v4(g[1]!, g[2]!)); // 6to4 carries its IPv4 address
  return (
    (first === 0x2001 && g[1]! < 0x0200) || // IETF protocol assignments, 2001::/23: Teredo, benchmarking, ORCHID...
    (first === 0x2001 && g[1] === 0x0db8) || // documentation
    (first === 0x3fff && g[1]! < 0x1000) // documentation, 3fff::/20
  );
}

/** Every address a host resolves to, as the system resolver gives them. */
export async function lookupAll(host: string): Promise<string[]> {
  return (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
}
