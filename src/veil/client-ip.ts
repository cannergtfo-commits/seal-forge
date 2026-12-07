import { resolveClientIp } from "@/veil/rate-limit";

/** Rate-limit identity for a request: the socket peer, or a configured proxy header from a trusted proxy (see resolveClientIp). */
export async function requestIp(request: Request): Promise<string> {
  let peer: string | undefined;
  try {
    const { getRequestIP } = await import("@tanstack/react-start/server");
    peer = getRequestIP(); // the socket address; X-Forwarded-For is deliberately not consulted here
  } catch {
    peer = undefined;
  }
  return resolveClientIp(request.headers, peer);
}
