/**
 * 09-Autonomy 候选服务：登记生产者、纯产出、统一门、只读解释视图与执行。
 *
 * 生产者约定（由各业务协调器实现）：
 *   { id, capability, produce(context) -> Candidate[],
 *     gateContext(candidate, context) -> object,
 *     execute?(candidate, admission, context) -> result }
 * produce 必须纯/只读：不调用模型、不访问网络、不发送、不写发送状态。
 * 只读视图只运行 produce + admit(execute=false)，不进入执行器。
 */
import {
  CANDIDATE_CAPABILITIES,
  candidateView,
  validateCandidate,
} from "./catalog.js";
import { createCandidateGate } from "./gate.js";
import { createCandidateExecutor } from "./executor.js";

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class CandidateService {
  constructor({ gate = null, executor = null, stage3 = null, now = Date.now } = {}) {
    this.gate = gate ?? createCandidateGate({ now });
    this.executor = executor ?? (stage3 ? createCandidateExecutor({ stage3, now }) : null);
    this.producers = new Map();
    this.now = typeof now === "function" ? now : () => Number(now);
  }

  register(producer) {
    if (!plainObject(producer) || typeof producer.id !== "string" || !producer.id) {
      throw new TypeError("CandidateService.register 需要带 id 的生产者");
    }
    if (typeof producer.capability !== "string" || !producer.capability) {
      throw new TypeError("CandidateService 生产者需要 capability");
    }
    if (!CANDIDATE_CAPABILITIES[producer.capability]) {
      throw new TypeError(`CandidateService 能力未登记：${producer.capability}`);
    }
    if (typeof producer.produce !== "function") {
      throw new TypeError("CandidateService 生产者需要 produce 函数");
    }
    if (typeof producer.gateContext !== "function") {
      throw new TypeError("CandidateService 生产者需要 gateContext 函数");
    }
    if (this.producers.has(producer.id)) {
      throw new Error(`候选生产者已登记：${producer.id}`);
    }
    this.producers.set(producer.id, producer);
    return producer;
  }

  unregister(id) {
    return this.producers.delete(id);
  }

  list() {
    return [...this.producers.values()].map((producer) => ({
      id: producer.id,
      capability: producer.capability,
      hasExecutor:
        typeof producer.execute === "function" || Boolean(this.executor),
    }));
  }

  async evaluate(id, context = {}, { execute = true } = {}) {
    const producer = this.producers.get(id);
    if (!producer) {
      return {
        producerId: id,
        capability: null,
        produced: 0,
        results: [],
        error: { code: "PRODUCER_NOT_FOUND", message: `未登记候选生产者：${id}` },
      };
    }
    let rawCandidates;
    try {
      rawCandidates = await producer.produce(context);
    } catch (error) {
      return {
        producerId: id,
        capability: producer.capability,
        produced: 0,
        results: [],
        error: {
          code: typeof error?.code === "string" ? error.code : "PRODUCE_FAILED",
          message:
            typeof error?.message === "string"
              ? error.message.slice(0, 300)
              : "候选生产失败",
        },
      };
    }
    const list = Array.isArray(rawCandidates) ? rawCandidates : [];
    const results = [];
    for (const raw of list) {
      const validation = validateCandidate(raw, { now: Number(this.now()) });
      const envelope = validation.ok ? validation.candidate : raw;
      let gateContext = {};
      try {
        gateContext = (await producer.gateContext(envelope, context)) ?? {};
      } catch (error) {
        results.push({
          candidate: validation.ok ? validation.candidate : null,
          candidateView: validation.ok ? candidateView(validation.candidate) : null,
          admitted: false,
          allowed: false,
          executed: false,
          ok: false,
          code: "GATE_CONTEXT_FAILED",
          reason:
            typeof error?.message === "string"
              ? error.message.slice(0, 200)
              : "门上下文构造失败",
          admission: null,
        });
        continue;
      }
      const admission = await this.gate.admit(raw, gateContext);
      const base = {
        candidate: validation.ok ? validation.candidate : null,
        candidateView: validation.ok ? candidateView(validation.candidate) : null,
        admission,
        denied: admission.allowed !== true,
        code: admission.code ?? null,
        reason: admission.reason ?? null,
      };
      if (admission.allowed !== true) {
        results.push({
          ...base,
          admitted: false,
          allowed: false,
          executed: false,
          ok: false,
        });
        continue;
      }
      if (!execute) {
        results.push({
          ...base,
          admitted: true,
          allowed: true,
          executed: false,
          ok: true,
          dryRun: true,
        });
        continue;
      }
      if (typeof producer.execute !== "function") {
        if (!this.executor) {
          results.push({
            ...base,
            admitted: true,
            allowed: true,
            executed: false,
            ok: false,
            code: "EXECUTOR_MISSING",
            reason: "候选服务没有执行器",
          });
          continue;
        }
        const outcome = await this.executor.execute(validation.candidate, admission, context);
        results.push({ ...base, ...outcome });
        continue;
      }
      let outcome;
      try {
        outcome = await producer.execute(validation.candidate, admission, context);
      } catch (error) {
        outcome = {
          admitted: true,
          allowed: true,
          executed: true,
          ok: false,
          code: typeof error?.code === "string" ? error.code : "EXECUTE_FAILED",
          reason:
            typeof error?.message === "string"
              ? error.message.slice(0, 300)
              : "候选执行失败",
        };
      }
      results.push({ ...base, ...outcome });
    }
    return {
      producerId: id,
      capability: producer.capability,
      produced: list.length,
      results,
    };
  }

  run(id, context = {}) {
    return this.evaluate(id, context, { execute: true });
  }

  /** 只读解释视图：纯产出 + 门判断，绝不执行、不产生消息/平台调用。 */
  view(id, context = {}) {
    return this.evaluate(id, context, { execute: false });
  }

  /** 聚合各生产者的只读视图；单个生产者失败不影响其它条目。 */
  async viewAll(context = {}) {
    const entries = [];
    for (const producer of this.producers.values()) {
      const result = await this.view(producer.id, context);
      entries.push({
        producerId: result.producerId,
        capability: result.capability,
        produced: result.produced,
        candidates: result.results.map((item) => ({
          candidate: item.candidateView,
          allowed: item.admission?.allowed === true,
          code: item.admission?.code ?? result.error?.code ?? null,
          reason: item.admission?.reason ?? result.error?.message ?? null,
          checks: item.admission?.checks ?? [],
          gateVersions: item.admission?.gateVersions ?? {},
        })),
        error: result.error ?? null,
      });
    }
    return { at: new Date(Number(this.now())).toISOString(), producers: entries };
  }
}

export function createCandidateService(options = {}) {
  return new CandidateService(options);
}
