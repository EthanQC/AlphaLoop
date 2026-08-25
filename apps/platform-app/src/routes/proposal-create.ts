import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";

import {
  AuditLogRepository,
  ProposalDraftService,
  ProposalRepository,
  composeProposalCard,
  methodNotAllowed,
  sendInteractiveCard,
  sendJson,
  type CardTransport
} from "@packages/shared-types";

import { verifyCsrfToken } from "../csrf.js";
import { resolveIdentity } from "../identity.js";

export interface ProposalCreateRouteDeps {
  db: DatabaseSync;
  now?: () => Date;
  cardTransport?: CardTransport;
}

const FORM_LIMIT_BYTES = 32 * 1024;

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > FORM_LIMIT_BYTES) throw new Error("提案表单过大。");
    chunks.push(bytes);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function optionalNumber(form: URLSearchParams, field: string): number | undefined {
  const raw = form.get(field)?.trim() ?? "";
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${field} 必须是数字。`);
  return value;
}

async function createProposal(req: IncomingMessage, res: ServerResponse, deps: ProposalCreateRouteDeps): Promise<void> {
  const member = resolveIdentity(req, deps.db);
  if (!member) {
    sendJson(res, 401, { ok: false, error: "未获授权：请先登录" });
    return;
  }
  if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    sendJson(res, 415, { ok: false, error: "提案创建只接受表单提交。" });
    return;
  }
  const now = deps.now?.() ?? new Date();
  try {
    const form = await readForm(req);
    if (!verifyCsrfToken(form.get("csrf") ?? "", member.id, "proposal.create", now.getTime())) {
      sendJson(res, 403, { ok: false, error: "表单已过期或校验失败，请刷新模拟盘页面后重试。" });
      return;
    }
    const limitPrice = optionalNumber(form, "limitPrice");
    const stopLoss = optionalNumber(form, "stopLoss");
    const proposal = new ProposalDraftService(deps.db, () => now).create(member.id, {
      symbol: form.get("symbol") ?? "",
      side: (form.get("side") ?? "") as "buy" | "sell",
      quantity: Number(form.get("quantity")),
      orderType: form.get("orderType") ?? "",
      ...(limitPrice === undefined ? {} : { limitPrice }),
      reason: form.get("reason") ?? "",
      ...(form.get("invalidation") ? { invalidation: form.get("invalidation") as string } : {}),
      ...(stopLoss === undefined ? {} : { stopLoss })
    });

    let delivery: { ok: boolean; messageId?: string; reason?: string };
    if (!member.feishuOpenId) {
      delivery = { ok: false, reason: "member has no feishu_open_id" };
    } else {
      const card = composeProposalCard(proposal, proposal.disciplineReport, { ownerOpenId: member.feishuOpenId });
      const sent = deps.cardTransport
        ? await sendInteractiveCard(card, { openId: member.feishuOpenId }, deps.cardTransport)
        : await sendInteractiveCard(card, { openId: member.feishuOpenId });
      delivery = sent.ok
        ? { ok: true, ...(sent.messageId ? { messageId: sent.messageId } : {}) }
        : { ok: false, reason: sent.error ?? "飞书提案卡发送失败" };
      if (sent.ok && sent.messageId) {
        new ProposalRepository(deps.db).updateCardMessageId(proposal.id, sent.messageId);
      }
    }

    new AuditLogRepository(deps.db).write("proposals", "web card delivery", {
      proposalId: proposal.id,
      ownerId: member.id,
      sent: delivery.ok,
      ...(delivery.messageId ? { messageId: delivery.messageId } : {}),
      ...(delivery.reason ? { reason: delivery.reason } : {})
    });
    res.writeHead(303, { location: `/proposal/${proposal.id}?notice=created` });
    res.end();
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

export function handleProposalCreateRoute(req: IncomingMessage, res: ServerResponse, url: URL, deps: ProposalCreateRouteDeps): boolean {
  if (url.pathname !== "/proposal/create") {
    return false;
  }
  if (req.method !== "POST") {
    methodNotAllowed(res);
    return true;
  }
  void createProposal(req, res, deps);
  return true;
}
