import { ALLOWED_CLIENT_RANGES, type AllowedClient } from "@doggodash/shared";
import ipaddr from "ipaddr.js";

/**
 * Returns a predicate that admits only addresses in the ipaddr.js ranges of the configured
 * client classes (loopback, private LAN, Tailscale). IPv4-mapped IPv6 is unwrapped first.
 */
export function createClientAllowlist(
  allowed: readonly AllowedClient[],
): (address: string | undefined) => boolean {
  const ranges = new Set(allowed.flatMap((name) => ALLOWED_CLIENT_RANGES[name]));
  return (address) => {
    if (!address) return false;
    const bare = address.replace(/%.*$/, "");
    if (!ipaddr.isValid(bare)) return false;
    return ranges.has(ipaddr.process(bare).range());
  };
}

/** True for 127.0.0.0/8, ::1 and their IPv4-mapped forms. */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address || !ipaddr.isValid(address)) return false;
  return ipaddr.process(address).range() === "loopback";
}

/**
 * Fastify trustProxy: X-Forwarded-For/-Proto/-Host are honoured only from a proxy on this host
 * (tailscale serve, Caddy), and only for the hop that reached us.
 */
export function trustLoopbackProxy(address: string, hop: number): boolean {
  return hop === 0 && isLoopbackAddress(address);
}
