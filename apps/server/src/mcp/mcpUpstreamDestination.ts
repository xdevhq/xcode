import * as NodeNet from "node:net";

const isLoopbackHost = (hostname: string): boolean => {
  const host = hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (NodeNet.isIPv4(host)) return host.startsWith("127.");
  return host === "::1";
};

/**
 * An address X Code may connect to at all. A URL with userinfo is refused, since fetch would turn it
 * into a credential.
 */
export const parseServerAddress = (text: string): URL | undefined => {
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  if (url.username !== "" || url.password !== "") return undefined;
  return url.protocol === "https:" || url.protocol === "http:" ? url : undefined;
};

/** Where X may send an upstream credential: HTTPS anywhere, plain HTTP only to this machine. */
export const parseCredentialDestination = (text: string): URL | undefined => {
  const url = parseServerAddress(text);
  return url?.protocol === "https:" || (url && isLoopbackHost(url.hostname)) ? url : undefined;
};
