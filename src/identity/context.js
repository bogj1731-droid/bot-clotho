/**
 * T00 受信归属上下文。
 *
 * 这些字段由宿主从当前账号绑定、身份服务与群映射解析后注入；模型工具参数、
 * 缓存昵称或旧任务不能用来推导新的身份/受众授权。来源与受众权限仍由现有
 * security/access 与名单在读发前复查，本模块不扩权、不自动共享原文。
 */
import { fail, ok } from "../core/contracts.js";
import {
  isNonNegativeSafeInteger,
  isNonEmptyString,
  isPositiveSafeInteger,
  isRecord,
  routeIdOf,
  validateRoute,
} from "./ownership-common.js";

function validateSourceRefs(value) {
  if (!Array.isArray(value)) {
    return fail("INVALID_CONTEXT", "sourceRefs 必须是数组");
  }
  const refs = [];
  for (const item of value) {
    if (!isRecord(item)) {
      return fail("INVALID_CONTEXT", "sourceRefs 元素必须是普通对象");
    }
    if (!isNonEmptyString(item.key)) {
      return fail("INVALID_CONTEXT", "sourceRefs.key 必须是非空字符串");
    }
    if (!isNonNegativeSafeInteger(item.version)) {
      return fail("INVALID_CONTEXT", "sourceRefs.version 必须是非负安全整数");
    }
    refs.push(Object.freeze({ key: item.key, version: item.version }));
  }
  return { ok: true, refs: Object.freeze(refs) };
}

export class IdentityContextService {
  #identityService;
  #personaService;
  #accountService;
  #sessionService;

  /**
   * @param {{identityService: import("./service.js").IdentityService,
   *          personaService: import("../persona/identity-service.js").PersonaService,
   *          accountService: import("./account-service.js").AccountService,
   *          sessionService: import("./session-service.js").SessionOwnershipService}} services
   */
  constructor({
    identityService,
    personaService,
    accountService,
    sessionService,
  } = {}) {
    if (
      !identityService ||
      typeof identityService.resolve !== "function" ||
      !personaService ||
      typeof personaService.snapshotFor !== "function" ||
      !accountService ||
      typeof accountService.resolveAccountForRoute !== "function" ||
      !sessionService ||
      typeof sessionService.resolveGroup !== "function"
    ) {
      throw new TypeError(
        "IdentityContextService 需要 identityService、personaService、accountService 与 sessionService",
      );
    }
    this.#identityService = identityService;
    this.#personaService = personaService;
    this.#accountService = accountService;
    this.#sessionService = sessionService;
  }

  /**
   * 解析一次会话/任务的受信归属上下文。未传 bindingRev 时使用账号当前
   * 有效绑定；传入 bindingRev 时按该历史版本取快照，供旧任务复建归属。
   *
   * packageRev 可由宿主从任务记录显式传入以钉住旧任务使用的包版本；未传时
   * 使用人格当前定义版本。
   * @param {{route: object, actorRef?: object|null, bindingRev?: number|null,
   *          packageRev?: number|null, purpose?: string, audienceRev?: number,
   *          sourceRefs?: Array<{key: string, version: number}>,
   *          groupRef?: object|null, permissionVersion?: number}} input
   */
  async resolve(input = {}) {
    if (!isRecord(input)) {
      return fail("INVALID_CONTEXT", "resolve 参数必须是普通对象");
    }
    const routeError = validateRoute(input.route);
    if (routeError) return routeError;
    const route = input.route;

    const accountResult = await this.#accountService.resolveAccountForRoute(route);
    if (!accountResult.ok) return accountResult;
    const account = accountResult.value;

    let bindingResult;
    if (input.bindingRev !== undefined && input.bindingRev !== null) {
      if (!isPositiveSafeInteger(input.bindingRev)) {
        return fail("INVALID_CONTEXT", "bindingRev 必须是正整数");
      }
      bindingResult = await this.#accountService.getBinding(
        account.accountId,
        input.bindingRev,
      );
    } else {
      bindingResult = await this.#accountService.getCurrentBinding(account.accountId);
    }
    if (!bindingResult.ok) return bindingResult;
    const binding = bindingResult.value;

    const snapshotResult = await this.#personaService.snapshotFor(
      account.accountId,
      binding.bindingRev,
    );
    if (!snapshotResult.ok) return snapshotResult;
    const snapshot = snapshotResult.value;
    let packageRev = snapshot.packageRev;
    if (input.packageRev !== undefined && input.packageRev !== null) {
      if (!isPositiveSafeInteger(input.packageRev)) {
        return fail("INVALID_CONTEXT", "packageRev 必须是正整数");
      }
      packageRev = input.packageRev;
    }

    let actor = {
      actorLinkId: null,
      identityId: null,
      identityRev: null,
    };
    if (input.actorRef !== undefined && input.actorRef !== null) {
      const actorResult = await this.#identityService.resolve(input.actorRef);
      if (!actorResult.ok) return actorResult;
      actor = {
        actorLinkId: actorResult.value.linkId,
        identityId: actorResult.value.identityId,
        identityRev: actorResult.value.identityVersion,
      };
    }

    let group = {
      groupId: null,
      groupKey: null,
      groupMapped: false,
      groupMappingRev: null,
    };
    if (route.conversationType === "group") {
      const groupResult = await this.#sessionService.resolveGroup(route, {
        groupRef: input.groupRef,
      });
      if (!groupResult.ok) return groupResult;
      group = {
        groupId: groupResult.value.groupId,
        groupKey: groupResult.value.groupKey,
        groupMapped: groupResult.value.mapped,
        groupMappingRev: groupResult.value.mappingRev,
      };
    }

    const purpose = input.purpose ?? "chat";
    if (
      typeof purpose !== "string" ||
      purpose.trim() === "" ||
      purpose.length > 64
    ) {
      return fail("INVALID_CONTEXT", "purpose 必须是非空字符串（不超过 64 字符）");
    }
    const audienceRev = input.audienceRev ?? 0;
    if (!isNonNegativeSafeInteger(audienceRev)) {
      return fail("INVALID_CONTEXT", "audienceRev 必须是非负安全整数");
    }
    const refsResult = validateSourceRefs(input.sourceRefs ?? []);
    if (!refsResult.ok) return refsResult;
    const permissionVersion = input.permissionVersion ?? 0;
    if (!isNonNegativeSafeInteger(permissionVersion)) {
      return fail("INVALID_CONTEXT", "permissionVersion 必须是非负安全整数");
    }
    const version = Object.freeze({
      accountId: account.accountId,
      bindingRev: binding.bindingRev,
      personaId: snapshot.personaId,
      packageRev,
      identityRev: actor.identityRev,
      audienceRev,
      groupMappingRev: group.groupMappingRev,
      permissionVersion,
    });

    return ok(
      Object.freeze({
        personaId: snapshot.personaId,
        packageRev,
        accountId: account.accountId,
        bindingRev: binding.bindingRev,
        bindingActive: snapshot.active,
        actorLinkId: actor.actorLinkId,
        identityId: actor.identityId,
        identityRev: actor.identityRev,
        groupId: group.groupId,
        groupKey: group.groupKey,
        groupMapped: group.groupMapped,
        groupMappingRev: group.groupMappingRev,
        routeId: routeIdOf(route),
        purpose,
        audienceRev,
        sourceRefs: refsResult.refs,
        snapshot,
        permissionVersion,
        version,
      }),
    );
  }
}
