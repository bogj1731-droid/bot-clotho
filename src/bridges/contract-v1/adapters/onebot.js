/**
 * OneBot Bridge Operation 执行适配器。
 *
 * 把标准 OperationRequest 映射到现有 OneBotAdapter 方法，并把结果收敛为
 * contract-v1 OperationResult。Gateway 只依赖本契约，不直呼 adapter.send 等。
 */
import {
  createOperationRequest,
  createOperationResult,
} from "../operations.js";

const NOT_EXECUTED_CATEGORIES = new Set([
  "validation",
  "policy",
  "unsupported",
  "auth",
  "permission",
  "rate-limit",
  "state",
  "control",
]);

function confirmedNotExecuted(error) {
  if (error?.confirmedNotExecuted === true) return true;
  if (error?.dispatched === true) return false;
  const category = String(error?.category ?? "");
  if (!category) return false;
  if (NOT_EXECUTED_CATEGORIES.has(category)) return true;
  if (category === "api") {
    const status = Number(error?.status);
    return Number.isFinite(status) && status >= 400 && status < 500;
  }
  return false;
}

function failureReason(error) {
  if (typeof error?.code === "string" && error.code) return error.code.slice(0, 200);
  if (typeof error?.message === "string" && error.message) {
    return error.message.slice(0, 300);
  }
  return "ONEBOT_OPERATION_FAILED";
}

function platformMessageIdOf(receipt) {
  if (receipt === null || receipt === undefined) return null;
  if (typeof receipt === "string") return receipt || null;
  if (typeof receipt === "number" && Number.isFinite(receipt)) return String(receipt);
  if (typeof receipt !== "object") return null;
  for (const key of ["message_id", "msg_id", "id"]) {
    const value = receipt[key];
    if (typeof value === "string" && value) return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  if (receipt.data !== undefined) return platformMessageIdOf(receipt.data);
  return null;
}

function operationError(code, message, category = "validation") {
  return Object.assign(new Error(message), { code, category });
}

async function resolveMediaDataUrl(reference, resolveMedia) {
  if (typeof resolveMedia !== "function") {
    throw operationError(
      "ONEBOT_MEDIA_REFERENCE_UNRESOLVED",
      `缺少媒体引用 ${reference} 的解析器`,
      "validation",
    );
  }
  const resolved = await resolveMedia(reference);
  const value =
    typeof resolved === "string"
      ? resolved
      : resolved?.dataUrl ?? resolved?.dataURL ?? null;
  if (typeof value !== "string" || !value) {
    throw operationError(
      "ONEBOT_MEDIA_REFERENCE_MISSING",
      `媒体引用 ${reference} 无法解析`,
      "validation",
    );
  }
  return value;
}

async function segmentsToReply(segments, resolveMedia) {
  const parts = [];
  const faces = [];
  const images = [];
  const audios = [];
  for (const segment of segments) {
    if (segment.kind === "text") {
      parts.push(segment.text);
    } else if (segment.kind === "mention") {
      parts.push(`@${segment.userId}`);
    } else if (segment.kind === "emoji") {
      if (!segment.emojiId) {
        throw operationError(
          "ONEBOT_EMOJI_UNSUPPORTED",
          "OneBot 仅支持带 emojiId 的表情段",
          "unsupported",
        );
      }
      faces.push(String(segment.emojiId));
    } else if (segment.kind === "image") {
      images.push(await resolveMediaDataUrl(segment.reference, resolveMedia));
    } else if (segment.kind === "audio") {
      audios.push(await resolveMediaDataUrl(segment.reference, resolveMedia));
    } else {
      throw operationError(
        "ONEBOT_SEGMENT_UNSUPPORTED",
        `OneBot 不支持段类型 ${segment.kind}`,
        "unsupported",
      );
    }
  }
  return { text: parts.join(""), faces, images, audios };
}

/**
 * 执行一条 OneBot OperationRequest，返回已按 Bridge 契约校验的 OperationResult。
 */
export async function executeOneBotOperation({
  adapter,
  event,
  request: rawRequest,
  resolveMedia = null,
  replyMetadata = null,
  now = () => Date.now(),
}) {
  const request = createOperationRequest(rawRequest);
  const occurredAt = Math.max(0, Math.floor(now()));
  const finish = (input) =>
    createOperationResult(
      {
        requestId: request.requestId,
        attemptId: request.attemptId,
        occurredAt,
        platformId: null,
        actual: null,
        reason: null,
        receiptRef: null,
        ...input,
      },
      { request },
    );

  if (!adapter || typeof adapter !== "object") {
    return finish({
      status: "unavailable",
      reason: "ONEBOT_ADAPTER_MISSING",
    });
  }

  try {
    switch (request.op) {
      case "message.send":
      case "message.reply": {
        if (typeof adapter.send !== "function") {
          return finish({
            status: "unsupported",
            reason: "ONEBOT_SEND_UNSUPPORTED",
          });
        }
        const reply = {
          ...(replyMetadata && typeof replyMetadata === "object"
            ? replyMetadata
            : {}),
          ...(await segmentsToReply(request.segments, resolveMedia)),
        };
        const receipt = await adapter.send(event, reply);
        const platformId = platformMessageIdOf(receipt);
        if (!platformId) {
          return finish({
            status: "unknown",
            reason: "ONEBOT_PLATFORM_MESSAGE_ID_MISSING",
          });
        }
        return finish({ status: "sent", platformId });
      }
      case "media.image.send":
      case "media.audio.send": {
        if (typeof adapter.send !== "function") {
          return finish({
            status: "unsupported",
            reason: "ONEBOT_SEND_UNSUPPORTED",
          });
        }
        if (!request.media?.reference) {
          return finish({
            status: "failed",
            reason: "ONEBOT_MEDIA_REFERENCE_MISSING",
          });
        }
        const dataUrl = await resolveMediaDataUrl(
          request.media.reference,
          resolveMedia,
        );
        const reply = {
          ...(replyMetadata && typeof replyMetadata === "object"
            ? replyMetadata
            : {}),
          text: "",
          faces: [],
          images: request.op === "media.image.send" ? [dataUrl] : [],
          audios: request.op === "media.audio.send" ? [dataUrl] : [],
          stickerOnly: true,
        };
        const receipt = await adapter.send(event, reply);
        const platformId = platformMessageIdOf(receipt);
        if (!platformId) {
          return finish({
            status: "unknown",
            reason: "ONEBOT_PLATFORM_MESSAGE_ID_MISSING",
          });
        }
        return finish({ status: "sent", platformId });
      }
      case "media.video.send":
      case "media.file.send":
        return finish({
          status: "unsupported",
          reason: "ONEBOT_MEDIA_TYPE_UNSUPPORTED",
        });
      case "message.recall": {
        if (typeof adapter.recall !== "function") {
          return finish({
            status: "unsupported",
            reason: "ONEBOT_RECALL_UNSUPPORTED",
          });
        }
        await adapter.recall(event, request.target.id);
        return finish({
          status: "sent",
          actual: { recalled: true, messageId: request.target.id },
        });
      }
      case "typing.set": {
        if (request.state !== "typing") {
          return finish({
            status: "unavailable",
            reason: "ONEBOT_TYPING_PAUSE_UNSUPPORTED",
          });
        }
        if (typeof adapter.setInputStatus !== "function") {
          return finish({
            status: "unsupported",
            reason: "ONEBOT_TYPING_UNSUPPORTED",
          });
        }
        const outcome = await adapter.setInputStatus(event);
        if (outcome?.status === "unsupported") {
          return finish({
            status: "unsupported",
            reason: "ONEBOT_TYPING_UNSUPPORTED",
          });
        }
        if (outcome?.status === "paused") {
          return finish({
            status: "unavailable",
            reason: "ONEBOT_TYPING_PAUSED",
          });
        }
        if (outcome?.status === "skipped") {
          return finish({
            status: "unavailable",
            reason: "ONEBOT_TYPING_SKIPPED",
          });
        }
        return finish({
          status: "sent",
          actual: { state: request.state },
        });
      }
      case "poke.send": {
        if (typeof adapter.poke !== "function") {
          return finish({
            status: "unsupported",
            reason: "ONEBOT_POKE_UNSUPPORTED",
          });
        }
        await adapter.poke(event, request.target.id);
        return finish({
          status: "sent",
          actual: { poked: true, userId: request.target.id },
        });
      }
      case "reaction.send": {
        if (typeof adapter.react !== "function") {
          return finish({
            status: "unsupported",
            reason: "ONEBOT_REACTION_UNSUPPORTED",
          });
        }
        await adapter.react(event, request.target.id, request.emojiId);
        return finish({
          status: "sent",
          actual: { reacted: true, messageId: request.target.id },
        });
      }
      default:
        return finish({
          status: "unsupported",
          reason: "ONEBOT_OPERATION_UNSUPPORTED",
        });
    }
  } catch (error) {
    const confirmed = confirmedNotExecuted(error);
    return finish({
      status: confirmed ? "failed" : "unknown",
      reason: failureReason(error),
    });
  }
}

export { confirmedNotExecuted, platformMessageIdOf };
