import { describe, expect, it, vi } from "vitest";

import { dispatchApprovedProposal } from "./broker-executor-client.js";

const proposal = { id: "proposal_1" };

describe("approved proposal dispatcher", () => {
  it("sends only the proposal id with the shared-secret header", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => new Response(JSON.stringify({ ok: true, ticketId: "ticket_1" }), {
      status: 200,
      headers: { "content-type": "application/json" }
    }));
    const result = await dispatchApprovedProposal(proposal, {
      fetchImpl: fetchImpl as typeof fetch,
      baseUrl: "http://127.0.0.1:4312/",
      sharedSecret: "unit-secret"
    });

    expect(result).toEqual({ ok: true, body: { ok: true, ticketId: "ticket_1" } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("http://127.0.0.1:4312/v1/tickets");
    const init = fetchImpl.mock.calls[0]?.[1] as RequestInit;
    expect(init.headers).toEqual(expect.objectContaining({ "X-AlphaLoop-Broker-Secret": "unit-secret" }));
    expect(JSON.parse(String(init.body))).toEqual({ proposalId: "proposal_1" });
  });

  it("fails closed before fetch when the secret is missing", async () => {
    const fetchImpl = vi.fn();
    const result = await dispatchApprovedProposal(proposal, { fetchImpl, baseUrl: "http://127.0.0.1:4312", sharedSecret: "" });
    expect(result).toEqual({ ok: false, error: "BROKER_EXECUTOR_SHARED_SECRET 未配置，拒绝派发。" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports non-2xx and network failures without leaking secrets", async () => {
    const rejected = await dispatchApprovedProposal(proposal, {
      fetchImpl: async () => new Response(JSON.stringify({ error: "bad secret top-secret-value" }), { status: 403 }),
      baseUrl: "http://127.0.0.1:4312",
      sharedSecret: "top-secret-value"
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) throw new Error("expected broker rejection");
    expect(rejected.error).toContain("HTTP 403");
    expect(rejected.error).not.toContain("top-secret-value");

    const network = await dispatchApprovedProposal(proposal, {
      fetchImpl: async () => { throw new Error("connect failed with top-secret-value"); },
      baseUrl: "http://127.0.0.1:4312",
      sharedSecret: "top-secret-value"
    });
    expect(network).toEqual({ ok: false, error: "执行器网络失败：connect failed with [REDACTED]" });
  });
});
