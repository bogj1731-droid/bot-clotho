/**
 * 统一只读资源验证桥接。
 *
 * 旧表情与新媒体是两个既有对象域，各自保留权威：
 * - `kind: "sticker"` -> 旧 StickerLibrary（index.json + data/stickers/files）；
 * - `kind: "image"` / `"audio"` -> 新 ResourceRepository（SQLite + data/resources/files）。
 *
 * 发送前只按计划里已固化的可信 kind 选域，模型不能通过 payload 字段换域；
 * 这里不写索引、不迁移、不做第二事实库。hydrate 返回的 dataUrl 只交给本次
 * adapter 调用，不回写计划/投递账本。
 */

function resourceRef(unit) {
  if (unit?.kind !== "image" && unit?.kind !== "audio") return null;
  const resource = unit.resource;
  if (!resource || typeof resource !== "object") return null;
  const id = typeof resource.id === "string" ? resource.id.trim() : "";
  if (!id) return null;
  if (unit.kind === "audio") {
    return resource.kind === "audio" ? { kind: "audio", id } : null;
  }
  if (resource.kind !== "sticker" && resource.kind !== "image") return null;
  return { kind: resource.kind, id };
}

export function createResourceAuthority({ stickers = null, resources = null } = {}) {
  async function verifyResource(unit, access = null) {
    const ref = resourceRef(unit);
    if (!ref) {
      // 非媒体单元不归资源桥接管；内联兼容图（无 resource.id）继续由
      // gateway 的既有 inline 规则处理，这里不替它授权。语音没有内联
      // 兼容路径，必须始终有可信 resource。
      return unit?.kind !== "image" && unit?.kind !== "audio";
    }
    try {
      if (ref.kind === "sticker") {
        if (typeof stickers?.verifyResource !== "function") return false;
        const verified = await stickers.verifyResource({ id: ref.id, access });
        return verified?.ok === true;
      }
      if (typeof resources?.verifyResource !== "function") return false;
      const verified = await resources.verifyResource({ id: ref.id, access });
      return verified?.ok === true;
    } catch {
      return false;
    }
  }

  async function hydrateResource(unit, access = null) {
    const ref = resourceRef(unit);
    if (!ref) return null;
    try {
      const hydrated =
        ref.kind === "sticker"
          ? typeof stickers?.hydrateResource === "function"
            ? await stickers.hydrateResource({ id: ref.id, access })
            : null
          : typeof resources?.hydrate === "function"
            ? await resources.hydrate({ id: ref.id, access })
            : null;
      const expectedPrefix = unit.kind === "audio" ? "data:audio/" : "data:image/";
      if (
        hydrated?.ok !== true ||
        typeof hydrated.dataUrl !== "string" ||
        !hydrated.dataUrl.startsWith(expectedPrefix)
      ) {
        return null;
      }
      return hydrated;
    } catch {
      return null;
    }
  }

  return { verifyResource, hydrateResource };
}
