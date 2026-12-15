/**
 * Context 兼容门面（只读映射）。
 *
 * 把旧账本 Event 与既有 ContextSnapshot 的字段映射给旧调用点；只做映射，
 * 不解析身份、不授权、不读写存储，也不生成第二个上下文或权限对象。
 */
import { assertContextSnapshot } from "../core/context.js";
import { assertEvent } from "../core/contracts.js";
import { routeKey } from "../core/keys.js";

export function legacyEventToContextInput(event) {
  assertEvent(event);
  const route = Object.freeze({
    platform: event.route.platform,
    namespace: event.route.namespace,
    botAccountId: event.route.botAccountId,
    conversationType: event.route.conversationType,
    conversationId: event.route.conversationId,
  });
  const routeId = routeKey(route);
  const actorRef =
    event.senderId === null || event.senderId === undefined
      ? null
      : Object.freeze({
          platform: route.platform,
          namespace: route.namespace,
          externalId: event.senderId,
        });
  return Object.freeze({ route, actorRef, routeId });
}

export function legacyAccessFields(snapshot) {
  assertContextSnapshot(snapshot);
  return snapshot.access;
}

export function legacyPersonaProvenance(snapshot) {
  assertContextSnapshot(snapshot);
  return Object.freeze({
    personaId: snapshot.persona.personaId,
    packageRev: snapshot.persona.packageRev,
    personaSource: snapshot.persona.personaSource,
  });
}
