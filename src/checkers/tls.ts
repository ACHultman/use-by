import { UserError } from "../model.js";
import { NetError, normaliseHost } from "../net.js";
import { clean, plural } from "../text.js";
import { dateOnly, type Checker } from "./types.js";

/** Splits "host", "host:port" or "[v6]:port". The port defaults to 443. */
function parse(target: string): { host: string; port: number } {
  const text = target.trim().replace(/^https:\/\//i, "").replace(/\/.*$/, "");
  const match = /^(\[[^\]]+\]|[^:]+|[^[\]]*:[^[\]]*:[^[\]]*)(?::(\d{1,5}))?$/.exec(text);
  const hostPart = match?.[1];
  if (!hostPart) throw new UserError(`"${clean(target, 80)}" is not a host. Write host or host:port, for example example.com or mail.example.com:993.`);
  const port = match[2] === undefined ? 443 : Number(match[2]);
  if (port < 1 || port > 65535) throw new UserError(`${port} is not a port. Ports run from 1 to 65535.`);
  try {
    return { host: normaliseHost(hostPart), port };
  } catch (error) {
    throw new UserError(error instanceof NetError ? `${error.message} Write host or host:port.` : String(error));
  }
}

/**
 * TLS certificate expiry, from a real handshake with the host.
 *
 * The date is the earliest notAfter in the chain the server presented, not
 * only the leaf's: an intermediate that runs out first breaks the site just
 * the same. A certificate that does not cover the host, or a chain the system
 * roots do not trust, is reported as a problem.
 */
export const tls: Checker = {
  kind: "tls",
  targetHelp: "host or host:port, e.g. example.com or mail.example.com:993",
  normalise(target) {
    const { host, port } = parse(target);
    return `${host.includes(":") ? `[${host}]` : host}:${port}`;
  },
  label: (target) => `TLS certificate for ${target.replace(/:443$/, "")}`,
  async check(target, { net, now }) {
    const { host, port } = parse(target);
    const info = await net.tlsProbe(host, port);
    const leaf = info.chain[0];
    if (!leaf) throw new NetError("protocol", `${host}:${port} presented no certificate.`);
    const first = info.chain.reduce((a, b) => (Date.parse(b.notAfter) < Date.parse(a.notAfter) ? b : a));
    const problems: string[] = [];
    if (!info.hostMatches) {
      problems.push(`The certificate does not cover ${host}. It is for ${info.names.length > 0 ? info.names.join(", ") : `"${leaf.subject}"`}.`);
    }
    if (Date.parse(leaf.notBefore) > now.getTime()) problems.push(`The certificate is not valid until ${dateOnly(leaf.notBefore)}.`);
    // Expiry and a wrong name are reported from the certificate itself, above
    // and by the date. What is left for the verifier to say is about trust.
    const covered = ["CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_NOT_YET_VALID"];
    if (info.trustError !== null && !covered.includes(info.trustError)) {
      problems.push(`The chain is not trusted by this machine's roots (${info.trustError}).`);
    }
    const limiting = first === leaf ? "" : `, limited by "${first.subject}" in the chain`;
    return {
      expires: first.notAfter,
      summary: `Issued by "${leaf.issuer}", valid to ${dateOnly(first.notAfter)}${limiting}. ${plural(info.chain.length, "certificate")} in the chain, ${info.protocol}.`,
      problems,
    };
  },
};
