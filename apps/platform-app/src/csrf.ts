import { createHmac, timingSafeEqual } from "node:crypto";

import { resolveSessionSecret } from "./session.js";

const CSRF_VERSION = "c1";

function signature(body: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(`csrf:${body}`).digest();
}

export function createCsrfToken(memberId: string, action: string, expiresAtMs: number): string | null {
  const secret = resolveSessionSecret();
  if (!secret) {
    return null;
  }
  const member = memberId.trim();
  const boundAction = action.trim();
  if (!member || !boundAction || !Number.isFinite(expiresAtMs)) {
    return null;
  }
  const payload = Buffer.from(JSON.stringify({ m: member, a: boundAction, e: Math.floor(expiresAtMs) }), "utf8").toString("base64url");
  const body = `${CSRF_VERSION}.${payload}`;
  return `${body}.${signature(body, secret).toString("base64url")}`;
}

export function verifyCsrfToken(token: string, memberId: string, action: string, nowMs: number): boolean {
  const secret = resolveSessionSecret();
  if (!secret) {
    return false;
  }
  const parts = token.split(".");
  if (parts.length !== 3) {
    return false;
  }
  const [version, payload, encodedSignature] = parts as [string, string, string];
  if (version !== CSRF_VERSION || !payload || !encodedSignature) {
    return false;
  }

  const expected = signature(`${version}.${payload}`, secret);
  const provided = Buffer.from(encodedSignature, "base64url");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return false;
  }

  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return false;
  }
  if (typeof claims !== "object" || claims === null) {
    return false;
  }
  const { m, a, e } = claims as { m?: unknown; a?: unknown; e?: unknown };
  return m === memberId
    && a === action
    && typeof e === "number"
    && Number.isFinite(e)
    && e > nowMs;
}
