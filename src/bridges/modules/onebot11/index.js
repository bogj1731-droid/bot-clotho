import { createOneBotModuleRuntime } from "../onebot-runtime.js";

export function initialize(host) {
  return runtime.initialize(host);
}

export function dispose() {
  return runtime.dispose();
}

export function createInstance(options) {
  return runtime.createInstance(options);
}

const runtime = createOneBotModuleRuntime({
  moduleId: "onebot11",
  platform: "onebot",
});
