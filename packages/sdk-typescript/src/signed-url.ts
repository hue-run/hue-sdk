import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";

/** Addresses a link a remote service chose may not reach: this machine, private networks,
 * link-local (cloud metadata), shared, benchmarking, multicast and reserved ranges. IPv4-mapped
 * IPv6 addresses are checked as their IPv4 address. */
const INTERNAL_ADDRESSES = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const)
  INTERNAL_ADDRESSES.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const)
  INTERNAL_ADDRESSES.addSubnet(network, prefix, "ipv6");

/** Whether an IP address is one {@link INTERNAL_ADDRESSES} holds; false for anything else. */
export function isInternalAddress(address: string): boolean {
  const version = isIP(address);
  return version !== 0 && INTERNAL_ADDRESSES.check(address, version === 4 ? "ipv4" : "ipv6");
}

/** Every address `hostname` (as a URL writes it) resolves to; an IP literal is itself. */
export async function resolveHost(hostname: string): Promise<LookupAddress[]> {
  const host = hostname.replace(/^\[|\]$/gu, "");
  const family = isIP(host);
  return family ? [{ address: host, family }] : await lookup(host, { all: true });
}

/** A connection's `lookup` that answers only `addresses`: the connection goes to an address
 * already resolved and checked, never to a second DNS answer. */
export function pinnedLookup(addresses: readonly LookupAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) return callback(null, [...addresses]);
    const family = options.family === "IPv4" ? 4 : options.family === "IPv6" ? 6 : options.family;
    const chosen = addresses.find((entry) => !family || entry.family === family) ?? addresses[0]!;
    callback(null, chosen.address, chosen.family);
  };
}

/**
 * How a request to `url`, a link a Hue answer named, may connect: `"origin"` for the configured
 * Hue `origin`, reached as every other request to it is; for another host, only over HTTPS and
 * only when every address its name resolves to is public, through a lookup pinned to those very
 * addresses. A hostile or compromised answer can then neither reach this machine or its private
 * network nor move the connection with a second DNS answer. Undefined when the link may not be
 * used; rejects, as a network failure, when its host does not resolve.
 */
export async function linkTarget(
  url: URL,
  origin: string,
): Promise<"origin" | LookupFunction | undefined> {
  if (url.username || url.password) return undefined;
  if (url.origin === new URL(origin).origin) return "origin";
  if (url.protocol !== "https:") return undefined;
  const addresses = await resolveHost(url.hostname);
  if (!addresses.length || addresses.some((entry) => isInternalAddress(entry.address)))
    return undefined;
  return pinnedLookup(addresses);
}

/** One HTTPS request connected through `lookup` (see {@link linkTarget}), its answer as a fetch
 * `Response`. A redirect is answered, never followed; the body is sent with its length. */
export async function pinnedFetch(
  url: string,
  init: RequestInit,
  lookup: LookupFunction,
): Promise<Response> {
  // Loaded on first use, after the application's own http instrumentation could patch it.
  const { request } = await import("node:https");
  const headers: Record<string, string> = Object.fromEntries(new Headers(init.headers));
  const body = init.body;
  if (typeof body === "string" || body instanceof Uint8Array)
    headers["content-length"] ??= String(Buffer.byteLength(body));
  return new Promise((resolve, reject) => {
    const sent = request(
      url,
      {
        method: init.method ?? "GET",
        headers,
        agent: false,
        lookup,
        ...(init.signal ? { signal: init.signal } : {}),
      },
      (answer) => {
        const answered = new Headers();
        for (const [name, value] of Object.entries(answer.headers))
          if (value !== undefined)
            answered.set(name, Array.isArray(value) ? value.join(", ") : value);
        const status = answer.statusCode ?? 502;
        try {
          resolve(
            new Response(
              status === 204 || status === 205 || status === 304
                ? null
                : (Readable.toWeb(answer) as unknown as ReadableStream),
              { status, headers: answered },
            ),
          );
        } catch (error) {
          answer.destroy();
          reject(error instanceof Error ? error : new Error("Unreadable answer"));
        }
      },
    );
    sent.once("error", reject);
    if (body instanceof ReadableStream)
      Readable.fromWeb(body as never)
        .once("error", (error) => sent.destroy(error))
        .pipe(sent);
    else if (
      body === undefined ||
      body === null ||
      typeof body === "string" ||
      body instanceof Uint8Array
    )
      sent.end(body ?? undefined);
    else {
      sent.destroy();
      reject(new TypeError("Unsupported request body"));
    }
  });
}
