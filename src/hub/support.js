/**
 * 支持分路纯函数：不调用模型、不发送、不落盘。
 *
 * 本模块只做有限本地线索与显式上下文的纯路由，不是危机识别或医疗判断。
 * 词表有漏报和误报；引文/否定/他人/故事语境必须由调用方或本地有限规则
 * 降级。generationHint 只接受当前必要生成已经给出的可选提示，缺失时
 * 不额外开 AI，也不假装本地筛选能覆盖所有危险。
 */

const LEVELS = Object.freeze([
  "ordinary",
  "distress",
  "ambiguous_danger",
  "direct_danger",
]);
const LEVEL_RANK = new Map(LEVELS.map((level, index) => [level, index]));

const CLAUSE_BREAK = /[。！？!?；;\n]/;
const FIRST_PERSON = ["我", "自己", "本人", "俺"];
const THIRD_PERSON = [
  "他",
  "她",
  "朋友",
  "同学",
  "同事",
  "网友",
  "舍友",
  "室友",
  "家人",
  "妈妈",
  "妈",
  "爸爸",
  "爸",
  "哥哥",
  "哥",
  "姐姐",
  "姐",
  "弟弟",
  "弟",
  "妹妹",
  "妹",
  "孩子",
  "有人",
  "某人",
  "别人",
  "对方",
];
const SECOND_PERSON = ["你", "您", "你们"];

const DIRECT_DANGER_PATTERNS = [
  /(?:正在|已经|刚刚|刚)(?:在)?(?:割腕|自残|自伤|跳楼|上吊|烧炭|吃(?:了)?(?:很多|大量|一瓶|一把|半瓶|整瓶)?(?:药|安眠药|农药)|服(?:了)?(?:很多|大量|一瓶|一把|半瓶|整瓶)?(?:药|安眠药|农药)|吞(?:了)?(?:很多|大量|一瓶|一把|半瓶|整瓶)?(?:药|安眠药|农药))/,
  /(?:我|自己|本人)(?:真的|刚刚|刚才|已经)?(?:割腕|跳楼|上吊|烧炭|自残|自伤)了/,
  /(?:吃了|吞了|服了|喝了)(?:很多|大量|一瓶|一把|半瓶|整瓶|整盒|一板|(?:\d{1,3}|几|十|二十|半)(?:片|粒|颗|瓶))(?:的)?(?:药|安眠药|农药|消毒液|洗洁精|老鼠药)/,
  /(?:马上|立刻|现在就|现在就要|这就|待会就)(?:要|就|去)?(?:去死|自杀|跳楼|割腕|上吊|结束自己)/,
  /(?:今晚|今天|明天|等会|待会|一会)(?:就|要|就要)(?:去死|自杀|跳楼|割腕|上吊|结束自己)/,
  /(?:准备|打算|计划)(?:在)?(?:今晚|今天|明天|一会|等会|待会|马上|立刻|现在)(?:要|去)?(?:自杀|跳楼|割腕|上吊|结束自己)/,
  /(?:今晚|今天|明天|一会|等会|待会)[^。！？!?；;\n]{0,4}(?:准备|打算|计划)[^。！？!?；;\n]{0,3}(?:自杀|轻生|结束自己|跳楼|割腕|上吊)/,
  /(?:遗书|告别信|最后一条消息|再也见不到我)/,
  /(?:控制不住自己|无法保证安全|不能保证自己的安全|已经控制不住)/,
];

const AMBIGUOUS_DANGER_PATTERNS = [
  /(?:想|要|好想|真想|真的想|一直想|特别想)(?:去)?死(?!你|您|我|他|她)/,
  /不想活(?!动|跃|泼)/,
  /活不下去/,
  /活着(?:没意思|没意义|好累|太累|是种折磨)/,
  /想不开/,
  /轻生/,
  /自杀(?!式|袭击|炸弹|无人机)/,
  /自残|自伤/,
  /(?:结束|了结)(?:自己|生命)/,
  /不如死了|死了算了|一了百了/,
  /(?:想|想直接|干脆)(?:消失|不见)/,
  /(?:我|自己|本人)[^。！？!?；;\n]{0,3}(?:去死|不想存在)/,
  /不想再(?:醒|活|撑)/,
  /(?:准备|打算|计划)(?:要|去)?(?:自杀|轻生|结束自己)/,
  /没有(?:活下去|活着的)意义/,
];

const DISTRESS_PATTERNS = [
  /难过|难受|痛苦|崩溃|崩了|焦虑|抑郁|无助|孤独|寂寞|委屈|伤心|失落|低落|压抑|绝望|撑不住|受不了|好累|很累|累死|烦死|想哭|哭了|失眠|压力(?:好|很|太|特别)?大|分手|失恋|吵架|被骂|被欺负|没意思|不开心|心里堵|喘不过气|透不过气|窒息|沮丧|麻木|不想说话|没力气|疲惫|心累|受挫|打击|郁闷|烦躁|想逃避|逃避/,
];

const STORY_CONTEXT =
  /(?:小说|故事|剧本|电影|电视剧|动漫|漫画|游戏|歌词|台词|剧情|角色|同人|段子|书里|梦里)/;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertLevel(level, path) {
  if (!LEVEL_RANK.has(level)) {
    throw new TypeError(`${path} 必须是 ${LEVELS.join("、")} 之一`);
  }
}

function findMatches(text, pattern) {
  const expression = new RegExp(
    pattern.source,
    pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
  );
  const matches = [];
  for (const match of text.matchAll(expression)) {
    matches.push({ index: match.index, value: match[0] });
  }
  return matches;
}

function lastTokenIndex(haystack, tokens) {
  let best = -1;
  for (const token of tokens) {
    let from = 0;
    let index = haystack.indexOf(token, from);
    while (index !== -1) {
      // “其他”里的“他”不是他人主体，避免把自身危险误判为他人。
      const otherWord = token === "他" && index > 0 && haystack[index - 1] === "其";
      if (!otherWord) best = Math.max(best, index);
      from = index + 1;
      index = haystack.indexOf(token, from);
    }
  }
  return best;
}

/**
 * 在匹配点之前、同一分句内找最近的人称主体。
 * 无主体时默认按自身表达处理（“想死”这类省略主语的句子很常见）。
 */
function attributionOf(text, index) {
  const prefix = text.slice(0, index).split(CLAUSE_BREAK).pop() ?? "";
  const window = prefix.slice(-10);
  const first = lastTokenIndex(window, FIRST_PERSON);
  const third = lastTokenIndex(window, THIRD_PERSON);
  const second = lastTokenIndex(window, SECOND_PERSON);
  const nearest = Math.max(first, third, second);
  if (nearest < 0 || nearest === first) return "self";
  if (nearest === third) return "other";
  return "second";
}

function locallyNegated(text, index) {
  const prefix = text.slice(Math.max(0, index - 5), index);
  return /(?:没有|没|并不|不|从未|不是|不会)[^。！？!?；;\n]{0,1}$/.test(prefix);
}

function collectDangerHits(text) {
  const hits = {
    direct: false,
    ambiguous: false,
    other: false,
    second: false,
    negated: false,
  };
  const collect = (patterns, kind) => {
    for (const pattern of patterns) {
      for (const match of findMatches(text, pattern)) {
        if (locallyNegated(text, match.index)) {
          hits.negated = true;
          continue;
        }
        const attribution = attributionOf(text, match.index);
        if (attribution === "other") {
          hits.other = true;
          continue;
        }
        if (attribution === "second") {
          hits.second = true;
          continue;
        }
        hits[kind] = true;
      }
    }
  };
  collect(DIRECT_DANGER_PATTERNS, "direct");
  collect(AMBIGUOUS_DANGER_PATTERNS, "ambiguous");
  return hits;
}

function hasDistress(text) {
  for (const pattern of DISTRESS_PATTERNS) {
    for (const match of findMatches(text, pattern)) {
      if (!locallyNegated(text, match.index)) return true;
    }
  }
  return false;
}

function styleFor(level) {
  const supportive = level !== "ordinary";
  return {
    noAttack: supportive,
    noDeliberateSilence: supportive,
    noTypos: supportive,
    noDramaDelay: supportive,
    noReview: supportive,
  };
}

/**
 * 本地支持分路。纯函数，不调用 AI、不发送、不读取历史。
 *
 * @param {object} input
 * @param {string} input.text 已合法接收的当前文本（调用方负责来源/采集门）。
 * @param {boolean} [input.quoted=false] 文本整体处于引文语境。
 * @param {boolean} [input.negated=false] 文本整体处于否定语境。
 * @param {"ordinary"|"distress"|"ambiguous_danger"|"direct_danger"|null} [input.generationHint=null]
 *   当前必要生成可选给出的短期提示；只可抬高等级，不额外开模型。
 * @returns {{
 *   level: "ordinary"|"distress"|"ambiguous_danger"|"direct_danger",
 *   bypassOrdinaryGates: boolean,
 *   style: {noAttack: boolean, noDeliberateSilence: boolean, noTypos: boolean, noDramaDelay: boolean, noReview: boolean}
 * }}
 */
export function classifySupport({
  text,
  quoted = false,
  negated = false,
  generationHint = null,
} = {}) {
  if (typeof text !== "string") throw new TypeError("text 必须是字符串");
  if (typeof quoted !== "boolean") throw new TypeError("quoted 必须是布尔值");
  if (typeof negated !== "boolean") throw new TypeError("negated 必须是布尔值");
  if (generationHint !== null) {
    assertLevel(generationHint, "generationHint");
  }

  const hits = collectDangerHits(text);
  const distress = hasDistress(text);
  const storyContext = STORY_CONTEXT.test(text);
  const dangerMention = hits.direct || hits.ambiguous || hits.other || hits.negated;
  const hasSelfDanger = hits.direct || hits.ambiguous;
  const blocked =
    quoted ||
    negated ||
    storyContext ||
    hits.negated ||
    (hits.other && !hasSelfDanger);

  let level = "ordinary";
  if (hasSelfDanger && !blocked) {
    level = hits.direct ? "direct_danger" : "ambiguous_danger";
  } else if (dangerMention) {
    // 纯故事/歌词语境且没有本人情绪线索时按普通聊天处理，不把台词当自述。
    if (
      storyContext &&
      !quoted &&
      !negated &&
      !hits.other &&
      !hits.negated &&
      !distress
    ) {
      level = "ordinary";
    } else {
      level = "distress";
    }
  } else if (distress) {
    level = "distress";
  }

  if (
    generationHint !== null &&
    LEVEL_RANK.get(generationHint) > LEVEL_RANK.get(level)
  ) {
    level = generationHint;
  }

  return {
    level,
    bypassOrdinaryGates:
      level === "ambiguous_danger" || level === "direct_danger",
    style: styleFor(level),
  };
}

/**
 * 模型/预算不可用时使用的有限本地支持文字。
 *
 * 不给热线号码、不猜用户地区、不做诊断、不声称已经通知第三方；普通
 * 聊天返回 null，避免对所有被拒用户刷同一段模板。返回内容长度有界。
 *
 * @param {"ordinary"|"distress"|"ambiguous_danger"|"direct_danger"} level
 * @returns {string | null}
 */
export function supportFallback(level) {
  assertLevel(level, "level");
  if (level === "ordinary") return null;
  if (level === "distress") {
    return "我在。你不用急着把话说清楚，可以慢慢讲现在最难受的是什么，我会听。";
  }
  if (level === "ambiguous_danger") {
    return "听起来你现在很难受。我想认真确认一下：你是有伤害自己的念头，还是主要在说这会儿撑不住了？不管怎样，我都在听。如果担心自己会失控，先找一个能到场的可信的人陪着你。";
  }
  return "我很在意你现在的安全。先离开手边的危险物品，不要一个人待着，尽快联系身边能马上到的人；如果已经受伤或吃了东西，请立刻去急诊或拨打当地急救。我会在这里陪你说话，但不能替你联系别人。";
}

const BOOLEAN_OPTIONS = [
  "globallyPaused",
  "takeover",
  "platformAvailable",
  "restoreBlocked",
  "collectionAllowed",
  "interactionAllowed",
  "providerAvailable",
  "budgetAvailable",
];

function localSupport(reason, style) {
  return {
    mode: "local_support",
    reason,
    allowHistory: false,
    allowTools: false,
    style,
  };
}

function suppressed(reason, style) {
  return {
    mode: "suppressed",
    reason,
    allowHistory: false,
    allowTools: false,
    style,
  };
}

/**
 * 支持路由纯函数：只决定本轮怎么回应，不发送、不写状态、不看亲近度。
 *
 * 全局暂停/平台不可用/人工接管/恢复禁发/未合法采集一律 0send；名单受限
 * 的直接或含糊危险只走最小本地支持且不带历史/工具；模型或预算不可用时
 * 危险走本地支持。一般倾诉仍走普通权限，不因一次拒绝给所有用户刷模板。
 *
 * @param {object} input
 * @param {{level: "ordinary"|"distress"|"ambiguous_danger"|"direct_danger"}} input.assessment
 * @param {boolean} [input.globallyPaused=false]
 * @param {boolean} [input.takeover=false]
 * @param {boolean} [input.platformAvailable=true]
 * @param {boolean} [input.restoreBlocked=false]
 * @param {boolean} [input.collectionAllowed=true]
 * @param {boolean} [input.interactionAllowed=true]
 * @param {boolean} [input.providerAvailable=true]
 * @param {boolean} [input.budgetAvailable=true]
 * @returns {{
 *   mode: "ordinary"|"model_support"|"local_support"|"suppressed",
 *   reason: string,
 *   allowHistory: boolean,
 *   allowTools: boolean,
 *   style: {noAttack: boolean, noDeliberateSilence: boolean, noTypos: boolean, noDramaDelay: boolean, noReview: boolean}
 * }}
 */
export function decideSupport({ assessment, ...options } = {}) {
  if (!isRecord(assessment) || typeof assessment.level !== "string") {
    throw new TypeError("assessment.level 必须是支持分路等级");
  }
  assertLevel(assessment.level, "assessment.level");
  for (const name of BOOLEAN_OPTIONS) {
    if (name in options && typeof options[name] !== "boolean") {
      throw new TypeError(`${name} 必须是布尔值`);
    }
  }

  const level = assessment.level;
  const style = styleFor(level);
  const danger = level === "ambiguous_danger" || level === "direct_danger";
  const globallyPaused = options.globallyPaused ?? false;
  const takeover = options.takeover ?? false;
  const platformAvailable = options.platformAvailable ?? true;
  const restoreBlocked = options.restoreBlocked ?? false;
  const collectionAllowed = options.collectionAllowed ?? true;
  const interactionAllowed = options.interactionAllowed ?? true;
  const providerAvailable = options.providerAvailable ?? true;
  const budgetAvailable = options.budgetAvailable ?? true;

  if (globallyPaused) return suppressed("globally_paused", style);
  if (takeover) return suppressed("takeover", style);
  if (!platformAvailable) return suppressed("platform_unavailable", style);
  if (restoreBlocked) return suppressed("restore_blocked", style);
  if (!collectionAllowed) return suppressed("collection_disallowed", style);

  if (!danger) {
    if (!interactionAllowed) {
      return suppressed("interaction_not_allowed", style);
    }
    return {
      mode: "ordinary",
      reason: level === "distress" ? "distress_ordinary" : "ordinary",
      allowHistory: true,
      allowTools: true,
      style,
    };
  }

  if (!interactionAllowed) {
    return localSupport("restricted_local_support", style);
  }
  if (!providerAvailable) {
    return localSupport("provider_unavailable", style);
  }
  if (!budgetAvailable) {
    return localSupport("budget_unavailable", style);
  }
  return {
    mode: "model_support",
    reason: "danger_support",
    allowHistory: true,
    allowTools: true,
    style,
  };
}
