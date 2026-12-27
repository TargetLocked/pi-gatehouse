/**
 * Host patterns: `example.com`, `*.example.com` (subdomains only) or `*`, each
 * with an optional `:port`.
 */

import { isIPv4, isIPv6 } from "node:net";

export interface HostPattern {
  source: string;
  /** Lowercase host, without brackets. `*` for any host. */
  host: string;
  /** For `*.example.com`: match hosts ending in `.example.com`. */
  subdomains: boolean;
  port?: number;
}

export interface HostTarget {
  host: string;
  port?: number;
}

export function parseHostPattern(source: string): HostPattern {
  const text = source.trim().toLowerCase();
  const { host, port } = splitPort(text);
  if (host === "*") return { source: text, host, subdomains: false, port };
  const subdomains = host.startsWith("*.");
  const name = subdomains ? host.slice(2) : host;
  if (!name || /[*/@\s]/.test(name)) {
    throw new Error(
      'a host rule must look like "example.com", "*.example.com" or "*", with an optional ":port" and no scheme or path',
    );
  }
  return { source: text, host: canonicalHost(name), subdomains, port };
}

/** Split `host:port`, `[v6]:port` or a bare IPv6 address. */
function splitPort(text: string): { host: string; port?: number } {
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(text);
  if (bracketed) return { host: bracketed[1] as string, port: toPort(bracketed[2]) };
  if (isIPv6(text)) return { host: text };
  const match = /^(.*?)(?::(\d+))?$/.exec(text);
  const host = match?.[1] ?? text;
  if (host.includes(":")) throw new Error(`"${text}" has a scheme or an invalid port`);
  return { host, port: toPort(match?.[2]) };
}

function toPort(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const port = Number(text);
  if (port < 1 || port > 65535) throw new Error(`invalid port ${text}`);
  return port;
}

/** The spelling a resolver would use: `127.1` becomes `127.0.0.1`, a trailing dot goes. */
export function canonicalHost(host: string): string {
  const bare = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  try {
    const url = new URL(isIPv6(bare) ? `http://[${bare}]/` : `http://${bare}/`);
    return url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  } catch {
    return bare;
  }
}

/** The host a URL (or a bare `host[:port]`) leads to. */
export function hostOfUrl(value: string): HostTarget | undefined {
  const text = value.trim();
  if (!text) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const url = new URL(withScheme);
    if (!url.hostname) return undefined;
    const port = url.port ? Number(url.port) : { "http:": 80, "https:": 443 }[url.protocol];
    return { host: canonicalHost(url.hostname), port };
  } catch {
    return undefined;
  }
}

export function matchesHost(pattern: HostPattern, target: HostTarget): boolean {
  if (pattern.port !== undefined && pattern.port !== target.port) return false;
  if (pattern.host === "*") return true;
  const host = canonicalHost(target.host);
  return pattern.subdomains ? host.endsWith(`.${pattern.host}`) : host === pattern.host;
}

export function coversHost(outer: HostPattern, inner: HostPattern): boolean {
  if (outer.port !== undefined && outer.port !== inner.port) return false;
  if (outer.host === "*") return true;
  if (inner.host === "*") return false;
  if (!outer.subdomains) return !inner.subdomains && outer.host === inner.host;
  return inner.host.endsWith(`.${outer.host}`) || (inner.subdomains && inner.host === outer.host);
}

/**
 * This machine and its neighbours: loopback, link-local (which includes cloud
 * metadata services) and unspecified addresses. A wildcard allow rule never
 * reaches these, so `"allow": ["*"]` does not open local services.
 */
export function isLocalHost(host: string): boolean {
  const name = canonicalHost(host);
  if (name === "localhost" || name.endsWith(".localhost")) return true;
  if (isIPv4(name)) return /^(127\.|0\.|169\.254\.)/.test(name) || name === "100.100.100.200";
  if (isIPv6(name)) return /^(::1?$|::ffff:|fe[89ab]|fd00:ec2:)/.test(name);
  return false;
}

export function formatHost(target: HostTarget): string {
  const host = isIPv6(target.host) ? `[${target.host}]` : target.host;
  return target.port === undefined ? host : `${host}:${target.port}`;
}
