// Which image URLs the bot will fetch. Creators type these and the bot fetches them from inside its own network, so they
// must not be able to reach anything private. No config in here, so the rules can be tested on their own.
import { lookup, type LookupAddress } from "node:dns";
import { isIP, type LookupFunction } from "node:net";

export const BLOCKED_IMAGE_URL = "That image link isn't allowed. Use a public http:// or https:// link, or upload the image.";

function isPrivateV4(address: string): boolean {
  const [a, b, c] = address.split(".").map(Number);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  // Only 192.0.0.0/24 and 192.0.2.0/24 are reserved. The rest of 192.0.x.x is public: WordPress serves images from it.
  if (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return a >= 224;
}

/** The eight 16-bit groups of an IPv6 address, or undefined if it isn't one. */
function ipv6Groups(address: string): number[] | undefined {
  let value = address.toLowerCase().split("%")[0];
  // A trailing dotted IPv4 (::ffff:1.2.3.4) becomes two groups.
  const dotted = value.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted[2].split(".").map(Number);
    value = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail].map((part) => parseInt(part, 16));
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : undefined;
}

const v4From = (high: number, low: number) => `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;

function isPrivateV6(address: string): boolean {
  const g = ipv6Groups(address);
  if (!g) return true;
  const zeros = (count: number) => g.slice(0, count).every((group) => group === 0);
  // ::, ::1 and the deprecated IPv4-compatible ::a.b.c.d.
  if (zeros(6)) return true;
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-translated ::ffff:0:a.b.c.d.
  if (zeros(5) && g[5] === 0xffff) return isPrivateV4(v4From(g[6], g[7]));
  if (zeros(4) && g[4] === 0xffff && g[5] === 0) return isPrivateV4(v4From(g[6], g[7]));
  // NAT64: the well-known prefix carries an IPv4 address; the local-use one is private by definition.
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((group) => group === 0)) return isPrivateV4(v4From(g[6], g[7]));
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true;
  // 6to4 carries an IPv4 address in the next 32 bits.
  if (g[0] === 0x2002) return isPrivateV4(v4From(g[1], g[2]));
  // Teredo tunnels and documentation addresses aren't image hosts.
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) return true;
  // Discard-only 100::/64.
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  // Unique local fc00::/7, link-local fe80::/10, old site-local fec0::/10, multicast ff00::/8.
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0 || (g[0] & 0xff00) === 0xff00;
}

export function isPrivateAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPrivateV4(address);
  if (version === 6) return isPrivateV6(address);
  return true;
}

/** Why this URL can't be fetched, judging by the URL alone, or undefined if it might be fine. */
export function blockedImageUrlReason(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return BLOCKED_IMAGE_URL;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return BLOCKED_IMAGE_URL;

  // "localhost." is the same host as "localhost".
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (isIP(host)) return isPrivateAddress(host) ? BLOCKED_IMAGE_URL : undefined;
  if (!host.includes(".")) return BLOCKED_IMAGE_URL;
  if (/(^|\.)(localhost|local|internal|intranet|lan|home|corp)$/.test(host)) return BLOCKED_IMAGE_URL;
  return undefined;
}

/**
 * The DNS lookup a download connects with. It refuses a name with any private address, so a name can't pass a check
 * with a public address and then connect to a private one a moment later.
 */
export const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
    if (error) return callback(error, "");
    if (addresses.length === 0 || addresses.some(({ address }) => isPrivateAddress(address))) {
      return callback(new Error(BLOCKED_IMAGE_URL), "");
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};
