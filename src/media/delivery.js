/**
 * 媒体投递回执（阶段 11-Media）。
 *
 * 聊天发送（OneBot）与空间发布（Edge）是两条独立通道、两套独立回执：
 * - sent 只表示聊天 transport 给出真实回执；published 只表示空间 Edge/发布
 *   器给出真实发布回执。生成成功/资源可用不等于已发送或已发布。
 * - platformCalls 记录实际发起的外部调用次数；重复请求、能力不支持、资源
 *   过期或访问失败都不会发起调用。
 * - unknown 回执保持 unknown，后续同 requestId+target 请求直接返回既有
 *   unknown，绝不盲目重发。
 */

import { randomUUID } from "node:crypto";
import { deliveryCapability } from "../extensions/media-capabilities.js";

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/u;
const TARGETS = new Set(["chat", "space"]);
const RECEIPT_STATUSES = new Set(["sent", "published", "unknown", "failed"]);

function nowMs(clock) {
  const value = typeof clock === "function" ? clock() : Date.now();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("clock returned invalid date");
  return date.getTime();
}

function toIso(value) {
  return Number.isFinite(value) ? new Date(value).toISOString() : null;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export class MediaDeliveryService {
  #schemaReady = false;

  constructor({
    storage,
    artifacts,
    jobs = null,
    capabilities = null,
    now = Date.now,
    logger = null,
  } = {}) {
    if (!storage || typeof storage.transaction !== "function") {
      throw new TypeError("storage 必须提供 transaction");
    }
    if (!artifacts || typeof artifacts.verifyArtifact !== "function") {
      throw new TypeError("artifacts 必须提供 verifyArtifact");
    }
    this.storage = storage;
    this.artifacts = artifacts;
    this.jobs = jobs;
    this.capabilities = capabilities;
    this.now = now;
    this.logger = logger;
    this.#ensureSchema();
  }

  #db() {
    return this.storage.main;
  }

  #ensureSchema() {
    if (this.#schemaReady) return;
    this.storage.transaction((db = this.#db()) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS media_delivery_receipts (
          receipt_id TEXT PRIMARY KEY,
          request_id TEXT NOT NULL,
          artifact_id TEXT NOT NULL,
          resource_id TEXT,
          target TEXT NOT NULL CHECK (target IN ('chat', 'space')),
          route_id TEXT,
          audience_json TEXT,
          status TEXT NOT NULL
            CHECK (status IN ('sent', 'published', 'unknown', 'failed')),
          platform_receipt_id TEXT,
          error_code TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (request_id, target)
        );
        CREATE INDEX IF NOT EXISTS media_delivery_receipts_artifact_idx
          ON media_delivery_receipts (artifact_id, status);
      `);
    });
    this.#schemaReady = true;
  }

  #selectReceipt({ requestId, target }) {
    return this.#db()
      .prepare(
        "SELECT * FROM media_delivery_receipts WHERE request_id = ? AND target = ?",
      )
      .get(requestId, target);
  }

  #publicReceipt(row) {
    if (!row) return null;
    let audience = null;
    if (row.audience_json) {
      try {
        audience = JSON.parse(row.audience_json);
      } catch {
        audience = null;
      }
    }
    return {
      receiptId: row.receipt_id,
      requestId: row.request_id,
      artifactId: row.artifact_id,
      resourceId: row.resource_id ?? null,
      target: row.target,
      routeId: row.route_id ?? null,
      audience,
      status: row.status,
      platformReceiptId: row.platform_receipt_id ?? null,
      errorCode: row.error_code ?? null,
      createdAt: toIso(Number(row.created_at)),
      updatedAt: toIso(Number(row.updated_at)),
    };
  }

  getReceipt({ requestId, target } = {}) {
    if (typeof requestId !== "string" || !TARGETS.has(target)) return null;
    return this.#publicReceipt(this.#selectReceipt({ requestId, target }));
  }

  #duplicateResult(existing, target) {
    const status = existing.status;
    if (status === "sent" || status === "published") {
      return {
        ok: true,
        code: status,
        duplicate: true,
        sent: status === "sent",
        published: status === "published",
        receiptId: existing.platform_receipt_id ?? existing.receipt_id,
        artifactId: existing.artifact_id,
        platformCalls: 0,
      };
    }
    return {
      ok: false,
      code: status,
      duplicate: true,
      sent: false,
      published: false,
      artifactId: existing.artifact_id,
      error: existing.error_code ?? status,
      platformCalls: 0,
    };
  }

  #insertReceipt({
    requestId,
    target,
    artifact,
    access,
    status,
    platformReceiptId = null,
    errorCode = null,
    now,
  }) {
    const receiptId = `mdc_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const routeId = artifact.routeId ?? access?.routeId ?? null;
    const audience = artifact.audience ?? access?.audience ?? null;
    this.storage.transaction((db = this.#db()) => {
      db.prepare(
        `INSERT INTO media_delivery_receipts
          (receipt_id, request_id, artifact_id, resource_id, target, route_id,
           audience_json, status, platform_receipt_id, error_code, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        receiptId,
        requestId,
        artifact.id,
        artifact.resourceId ?? null,
        target,
        routeId,
        audience ? JSON.stringify(audience) : null,
        status,
        platformReceiptId,
        errorCode,
        now,
        now,
      );
    });
    return receiptId;
  }

  async #verify(requestId, target, artifactId, access, now) {
    if (typeof requestId !== "string" || !REQUEST_ID_PATTERN.test(requestId)) {
      return { ok: false, failure: { ok: false, code: "invalid_request", platformCalls: 0, sent: false, published: false } };
    }
    if (!TARGETS.has(target)) {
      return { ok: false, failure: { ok: false, code: "invalid_target", platformCalls: 0, sent: false, published: false } };
    }
    const existing = this.#selectReceipt({ requestId, target });
    if (existing) return { ok: false, failure: this.#duplicateResult(existing, target) };
    const verified = await this.artifacts.verifyArtifact({
      id: artifactId,
      access,
      now,
    });
    if (!verified?.ok) {
      return {
        ok: false,
        failure: {
          ok: false,
          code: verified?.reason ?? "invalid_artifact",
          platformCalls: 0,
          sent: false,
          published: false,
        },
      };
    }
    return { ok: true, artifact: verified.artifact };
  }

  #recordOutcome({
    requestId,
    target,
    artifact,
    access,
    outcome,
    now,
  }) {
    this.#insertReceipt({
      requestId,
      target,
      artifact,
      access,
      status: outcome.status,
      platformReceiptId: outcome.platformReceiptId ?? null,
      errorCode: outcome.errorCode ?? null,
      now,
    });
  }

  #failureFromThrown(error) {
    if (error && error.definitelyNotAccepted === true) {
      return {
        status: "failed",
        ok: false,
        code: error.code ?? "delivery_rejected",
        errorCode: error.code ?? "delivery_rejected",
      };
    }
    return {
      status: "unknown",
      ok: false,
      code: "unknown",
      errorCode: error?.code ?? "delivery_error",
    };
  }

  async deliverChat({
    requestId,
    artifactId,
    access = {},
    transport,
    config = null,
    channel = null,
    now = null,
  } = {}) {
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    const checked = await this.#verify(requestId, "chat", artifactId, access, at);
    if (!checked.ok) return checked.failure;
    const artifact = checked.artifact;
    const capability = deliveryCapability({
      target: "chat",
      mediaKind: artifact.kind,
      config,
      channel,
    });
    if (!capability.available) {
      return {
        ok: false,
        code: capability.reason,
        error: capability.message,
        sent: false,
        published: false,
        artifactId: artifact.id,
        platformCalls: 0,
      };
    }
    if (!transport || typeof transport.sendMedia !== "function") {
      return {
        ok: false,
        code: "transport_unavailable",
        sent: false,
        published: false,
        artifactId: artifact.id,
        platformCalls: 0,
      };
    }
    let result;
    try {
      result = await transport.sendMedia({
        kind: artifact.kind,
        mime: artifact.mime,
        artifactId: artifact.id,
        resourceId: artifact.resourceId,
        routeId: artifact.routeId,
        audience: artifact.audience,
        origin: artifact.origin,
        access,
      });
    } catch (error) {
      const failure = this.#failureFromThrown(error);
      this.#recordOutcome({
        requestId,
        target: "chat",
        artifact,
        access,
        outcome: {
          status: failure.status,
          platformReceiptId: null,
          errorCode: failure.errorCode,
        },
        now: at,
      });
      return {
        ok: failure.ok,
        code: failure.code,
        sent: false,
        published: false,
        artifactId: artifact.id,
        platformCalls: 1,
        error: failure.errorCode,
      };
    }
    let outcome;
    if (result && result.status === "sent") {
      const platformReceiptId = nonEmptyString(result.receiptId ?? result.messageId);
      outcome = platformReceiptId
        ? { status: "sent", platformReceiptId, ok: true, code: "sent" }
        : { status: "unknown", ok: false, code: "unknown", errorCode: "receipt_missing_id" };
    } else if (result && result.status === "unknown") {
      outcome = { status: "unknown", ok: false, code: "unknown", errorCode: result.code ?? "chat_unknown" };
    } else if (result && result.status === "failed") {
      if (result.definitelyNotAccepted === true) {
        outcome = {
          status: "failed",
          ok: false,
          code: result.code ?? "delivery_rejected",
          errorCode: result.code ?? "delivery_rejected",
        };
      } else {
        outcome = { status: "unknown", ok: false, code: "unknown", errorCode: result.code ?? "chat_failed_ambiguous" };
      }
    } else {
      outcome = { status: "unknown", ok: false, code: "unknown", errorCode: "receipt_missing" };
    }
    this.#recordOutcome({
      requestId,
      target: "chat",
      artifact,
      access,
      outcome,
      now: at,
    });
    return {
      ok: outcome.ok,
      code: outcome.code,
      sent: outcome.status === "sent",
      published: false,
      artifactId: artifact.id,
      receiptId: outcome.platformReceiptId ?? undefined,
      platformCalls: 1,
      ...(outcome.ok ? {} : { error: outcome.errorCode }),
    };
  }

  async deliverSpace({
    requestId,
    artifactId,
    access = {},
    publisher,
    edge = null,
    jobId = null,
    config = null,
    channel = null,
    now = null,
  } = {}) {
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    if (typeof requestId !== "string" || !REQUEST_ID_PATTERN.test(requestId)) {
      return { ok: false, code: "invalid_request", platformCalls: 0, sent: false, published: false };
    }
    const existing = this.#selectReceipt({ requestId, target: "space" });
    if (existing) return this.#duplicateResult(existing, "space");
    if (jobId && this.jobs?.expireIfDue) {
      const expired = await this.jobs.expireIfDue(jobId, { now: at });
      if (expired?.expired) {
        return {
          ok: false,
          code: "expired",
          sent: false,
          published: false,
          jobId,
          platformCalls: 0,
          settled: expired.settled ?? null,
          actualMicros: expired.actualMicros ?? null,
          estimated: expired.estimated ?? null,
          error: "视频生成任务已过期，费用不因过期退换，且不发起发布。",
        };
      }
    }
    const verified = await this.artifacts.verifyArtifact({ id: artifactId, access, now: at });
    if (!verified?.ok) {
      return {
        ok: false,
        code: verified?.reason ?? "invalid_artifact",
        sent: false,
        published: false,
        platformCalls: 0,
      };
    }
    const artifact = verified.artifact;
    const capability = this.capabilities?.delivery
      ? this.capabilities.delivery({
          target: "space",
          mediaKind: artifact.kind,
          config,
          channel,
          edge,
        })
      : deliveryCapability({
          target: "space",
          mediaKind: artifact.kind,
          config,
          channel,
          edge,
        });
    if (!capability.available) {
      return {
        ok: false,
        code: capability.reason,
        error: capability.message,
        target: "space",
        sent: false,
        published: false,
        artifactId: artifact.id,
        platformReason: capability.platformReason ?? null,
        platformCalls: 0,
      };
    }
    if (!publisher || typeof publisher.publishMedia !== "function") {
      return {
        ok: false,
        code: "publisher_unavailable",
        sent: false,
        published: false,
        artifactId: artifact.id,
        platformCalls: 0,
      };
    }
    let result;
    try {
      result = await publisher.publishMedia({
        kind: artifact.kind,
        mime: artifact.mime,
        artifactId: artifact.id,
        resourceId: artifact.resourceId,
        routeId: artifact.routeId,
        audience: artifact.audience,
        origin: artifact.origin,
        access,
      });
    } catch (error) {
      const failure = this.#failureFromThrown(error);
      this.#recordOutcome({
        requestId,
        target: "space",
        artifact,
        access,
        outcome: {
          status: failure.status === "failed" ? "failed" : "unknown",
          platformReceiptId: null,
          errorCode: failure.errorCode,
        },
        now: at,
      });
      return {
        ok: failure.ok,
        code: failure.code,
        sent: false,
        published: false,
        artifactId: artifact.id,
        platformCalls: 1,
        error: failure.errorCode,
      };
    }
    let outcome;
    if (result && result.status === "published") {
      const platformReceiptId = nonEmptyString(result.receiptId ?? result.tid);
      outcome = platformReceiptId
        ? { status: "published", platformReceiptId, ok: true, code: "published" }
        : {
            status: "unknown",
            ok: false,
            code: "unknown",
            errorCode: "receipt_missing_id",
          };
    } else if (result && result.status === "unknown") {
      outcome = {
        status: "unknown",
        ok: false,
        code: "unknown",
        errorCode: result.code ?? "space_unknown",
      };
    } else if (result && result.status === "failed") {
      if (result.definitelyNotAccepted === true) {
        outcome = {
          status: "failed",
          ok: false,
          code: result.code ?? "delivery_rejected",
          errorCode: result.code ?? "delivery_rejected",
        };
      } else {
        outcome = {
          status: "unknown",
          ok: false,
          code: "unknown",
          errorCode: result.code ?? "space_failed_ambiguous",
        };
      }
    } else {
      outcome = { status: "unknown", ok: false, code: "unknown", errorCode: "receipt_missing" };
    }
    this.#recordOutcome({
      requestId,
      target: "space",
      artifact,
      access,
      outcome,
      now: at,
    });
    return {
      ok: outcome.ok,
      code: outcome.code,
      sent: false,
      published: outcome.status === "published",
      artifactId: artifact.id,
      receiptId: outcome.platformReceiptId ?? undefined,
      platformCalls: 1,
      ...(outcome.ok ? {} : { error: outcome.errorCode }),
    };
  }
}

export function createMediaDeliveryService(options) {
  return new MediaDeliveryService(options);
}
