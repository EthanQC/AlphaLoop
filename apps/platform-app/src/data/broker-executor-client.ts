export interface ApprovedProposalRef {
  id: string;
}

export interface BrokerDispatchOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  sharedSecret?: string;
}

export type BrokerDispatchResult =
  | { ok: true; body: unknown }
  | { ok: false; error: string };

function redact(value: unknown, secret: string): string {
  let text = value instanceof Error ? value.message : String(value ?? "未知错误");
  if (secret) {
    text = text.split(secret).join("[REDACTED]");
  }
  return text
    .replace(/\b(?:sk|token|secret)[-_][A-Za-z0-9._-]{8,}\b/giu, "[REDACTED]")
    .slice(0, 500);
}

export async function dispatchApprovedProposal(
  proposal: ApprovedProposalRef,
  options: BrokerDispatchOptions = {}
): Promise<BrokerDispatchResult> {
  const sharedSecret = (options.sharedSecret ?? process.env.BROKER_EXECUTOR_SHARED_SECRET ?? "").trim();
  if (!sharedSecret) {
    return { ok: false, error: "BROKER_EXECUTOR_SHARED_SECRET 未配置，拒绝派发。" };
  }
  const proposalId = String(proposal.id ?? "").trim();
  if (!proposalId) {
    return { ok: false, error: "proposalId 为空，拒绝派发。" };
  }
  const baseUrl = (options.baseUrl ?? process.env.BROKER_EXECUTOR_URL ?? "http://127.0.0.1:4312").replace(/\/+$/u, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(`${baseUrl}/v1/tickets`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-AlphaLoop-Broker-Secret": sharedSecret
      },
      body: JSON.stringify({ proposalId })
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = typeof body === "object" && body !== null && "error" in body
        ? (body as { error?: unknown }).error
        : response.statusText;
      return { ok: false, error: `执行器拒绝：HTTP ${response.status}：${redact(detail, sharedSecret)}` };
    }
    return { ok: true, body };
  } catch (error) {
    return { ok: false, error: `执行器网络失败：${redact(error, sharedSecret)}` };
  }
}
