// 查询意图的轻量解析。只用于选择“当前/历史版本”、优先的边谓词与展开
// 深度；真正的权限、来源和版本过滤由调用方注入的访问上下文与证据组在
// service 中先完成。这里不把原话拼进任何外部请求。

import { parseSearchReference } from "../search.js";

const PREDICATE_RULES = Object.freeze([
  {
    pattern:
      /谁(?:当时|后来)?(?:答应|同意|应下|会来|会去|参加)|答应去|谁会去|谁参加|谁去/,
    predicates: ["plans_to_join"],
    restrict: true,
  },
  {
    pattern: /谁(?:确实|真的|实际|后来)?(?:去过|去了|参与|参加)/,
    predicates: ["participated"],
    restrict: true,
  },
  {
    pattern: /谁(?:被|被谁)?(?:提到|提过|提起)|提到谁/,
    predicates: ["mentions"],
    restrict: true,
  },
  {
    pattern: /哪些(?:活动|事|地方)|和什么有关|与什么有关|哪里.*活动/,
    predicates: ["subject_of"],
    restrict: true,
  },
]);

const FOLLOW_UP_PATTERN =
  /后来|进展|后续|接着|然后|怎么样了|后来怎样|改期|取消|延期|改到/;
const HISTORICAL_PATTERN =
  /上次|之前|原来|过去|当时|以前|曾经|改期前|改到|那次/;
const FIELD_RULES = Object.freeze([
  {
    field: "time",
    pattern: /什么时候|时间|几号|哪天|何时|日期|几点/,
  },
  {
    field: "place",
    pattern: /哪里|地点|在哪|哪儿/,
  },
  {
    field: "people",
    pattern: /谁|哪些人|参与者/,
  },
  {
    field: "progress",
    pattern: /后来|进展|怎么样|怎样|状态|改期|取消|延期/,
  },
]);

/**
 * @param {string} query
 * @returns {{
 *   exactReference: object|null,
 *   followUp: boolean,
 *   preferHistorical: boolean,
 *   field: string|null,
 *   predicateFilter: string[]|null,
 *   preferredPredicates: string[]
 * }}
 */
export function parseRecallIntent(query) {
  const raw = String(query ?? "");
  const field = FIELD_RULES.find((rule) => rule.pattern.test(raw))?.field ?? null;
  const predicateRule = PREDICATE_RULES.find((rule) => rule.pattern.test(raw));
  const preferred = predicateRule?.predicates?.slice() ?? [];
  if (FOLLOW_UP_PATTERN.test(raw) && !preferred.includes("follows_up")) {
    preferred.push("follows_up");
  }
  return {
    exactReference: parseSearchReference(raw),
    followUp: FOLLOW_UP_PATTERN.test(raw),
    preferHistorical: HISTORICAL_PATTERN.test(raw),
    field,
    predicateFilter: predicateRule?.restrict ? predicateRule.predicates.slice() : null,
    preferredPredicates: preferred,
  };
}

// 供测试或诊断使用的只读标签；不参与排序，也不进入模型视图。
export const RECALL_FIELD_LABELS = Object.freeze({
  time: "时间",
  place: "地点",
  people: "参与者",
  progress: "进展",
});
