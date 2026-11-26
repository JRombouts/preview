// Tailscale integration: identify who is connecting over the tailnet.
//
// When the server listens directly on the Tailscale interface, the source IP of a connection is cryptographically
// bound to a tailnet device (WireGuard), so asking tailscaled "who is this IP?" (`tailscale whois`, LocalAPI,
// no root needed) is a sound authentication. User-owned devices resolve to the owner's login; tagged devices
// resolve to "tagged-devices" and are never allowed.

import { spawn } from "node:child_process";

function run(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn("tailscale", args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim() || `tailscale ${args[0]} exited ${code}`))));
  });
}

export interface TailscaleSelf {
  ipv4: string;
  dnsName: string;
  hostName: string;
}

export async function tailscaleSelf(): Promise<TailscaleSelf> {
  const st = JSON.parse(await run(["status", "--json"]));
  const self = st.Self;
  const ipv4 = (self.TailscaleIPs as string[]).find((ip) => ip.includes("."));
  if (!ipv4) throw new Error("no Tailscale IPv4 address");
  return { ipv4, dnsName: String(self.DNSName || "").replace(/\.$/, ""), hostName: String(self.HostName || "") };
}

const cache = new Map<string, { login: string | null; at: number }>();
const TTL_OK = 5 * 60_000;
const TTL_FAIL = 15_000;

/** Login name of the user owning the tailnet device at `ip`, or null (unknown / tagged device / error). */
export async function whoisLogin(ip: string): Promise<string | null> {
  const hit = cache.get(ip);
  if (hit && Date.now() - hit.at < (hit.login ? TTL_OK : TTL_FAIL)) return hit.login;
  let login: string | null = null;
  try {
    const d = JSON.parse(await run(["whois", "--json", ip]));
    const tagged = Array.isArray(d?.Node?.Tags) && d.Node.Tags.length > 0;
    const name = d?.UserProfile?.LoginName;
    login = !tagged && typeof name === "string" && name.includes("@") ? name.toLowerCase() : null;
  } catch {
    login = null;
  }
  cache.set(ip, { login, at: Date.now() });
  return login;
}
