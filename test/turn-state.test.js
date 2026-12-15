import test from "node:test";
import assert from "node:assert/strict";
import {
  TERMINAL_TURN_STATES,
  TurnStateError,
  canTransitionTurnState,
  createAttemptId,
  createPlanId,
  createTurnId,
  createTurnState,
  isTerminalTurnState,
  restoreTurnState,
} from "../src/conversation/turn-state.js";

test("turn-state follows the single conversation chain to a terminal state", () => {
  const state = createTurnState({ turnId: "turn-1", conversationKey: "c:1" });
  assert.equal(state.state, "collecting");
  for (const next of [
    "context_building",
    "generating",
    "reviewing",
    "planning",
    "delivering",
    "committing",
    "committed",
  ]) {
    assert.equal(state.canAdvance(next), true, `should advance to ${next}`);
    state.advance(next, { reason: `to_${next}`, at: 100 });
  }
  assert.equal(state.state, "committed");
  assert.equal(state.terminal, true);
  assert.equal(isTerminalTurnState(state.state), true);
  assert.equal(state.history[0].to, "collecting");
  assert.equal(state.history.length, 8);
});

test("terminal states have no outgoing transition", () => {
  for (const terminal of TERMINAL_TURN_STATES) {
    assert.equal(isTerminalTurnState(terminal), true);
    for (const candidate of [
      "collecting",
      "generating",
      "planning",
      "delivering",
      "committed",
      "cancelled",
    ]) {
      if (candidate === terminal) continue;
      assert.equal(
        canTransitionTurnState(terminal, candidate),
        false,
        `${terminal} must not advance to ${candidate}`,
      );
    }
  }
  const state = createTurnState({ initial: "collecting" });
  state.advance("cancelled", { reason: "user_cancelled" });
  assert.throws(
    () => state.advance("generating"),
    (error) => error instanceof TurnStateError && error.code === "INVALID_TRANSITION",
  );
});

test("cancel is allowed before transport and locked once transport/commit starts", () => {
  const collecting = createTurnState({ initial: "collecting" });
  const cancelled = collecting.cancel({ reason: "superseded" });
  assert.equal(cancelled.changed, true);
  assert.equal(collecting.state, "cancelled");
  assert.equal(collecting.terminal, true);

  const generating = createTurnState({ initial: "generating" });
  const result = generating.cancel({ reason: "new_input" });
  assert.equal(result.changed, true);
  assert.equal(generating.state, "cancelled");

  const delivering = createTurnState({ initial: "delivering" });
  const locked = delivering.cancel({ transportStarted: true });
  assert.equal(locked.changed, false);
  assert.equal(locked.locked, true);
  assert.equal(delivering.state, "delivering");
  assert.equal(delivering.terminal, false);

  const committing = createTurnState({ initial: "committing" });
  assert.equal(committing.cancel().locked, true);
  assert.equal(committing.state, "committing");
});

test("turn/attempt/plan ids are deterministic and bound together", () => {
  const turnId = createTurnId("route:a", { now: () => 1700000000000, random: () => 0.5 });
  const again = createTurnId("route:a", { now: () => 1700000000000, random: () => 0.5 });
  const other = createTurnId("route:b", { now: () => 1700000000000, random: () => 0.5 });
  assert.equal(turnId, again);
  assert.notEqual(turnId, other);
  assert.match(turnId, /^turn_/);
  const attemptId = createAttemptId(turnId, 1);
  assert.equal(attemptId, `attempt_${turnId}_1`);
  assert.equal(createPlanId(turnId, attemptId), `plan_${turnId}_${attemptId}`);
});

test("serialized state restores and rejects invalid history", () => {
  const state = createTurnState({ turnId: "turn-2", conversationKey: "c:2" });
  state.advance("context_building", { reason: "collected", at: 10 });
  state.advance("generating", { reason: "generate", at: 20 });
  const restored = restoreTurnState(state.toJSON());
  assert.equal(restored.state, "generating");
  assert.equal(restored.turnId, "turn-2");
  assert.equal(restored.history.length, 3);
  assert.throws(
    () =>
      restoreTurnState({
        turnId: "bad",
        state: "collecting",
        history: [{ from: "committed", to: "collecting", at: 1, reason: "bad" }],
      }),
    (error) => error instanceof TurnStateError,
  );
});
