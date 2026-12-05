import { describe, expect, it } from "vitest";
import { makeMessageDispatchHookContext, makeQueueEntry } from "@get-bb/plugin-sdk/testing";
import { receptionDecision, receptionEnabled, receptionNoticeDue } from "../lib/reception";
import { parseRoster } from "../model";

const pluginId = "agent-roster";
const role = "coordinator:1";
const child = "thr_child";
const parent = "thr_parent";
const outside = "thr_outside";
const context = makeMessageDispatchHookContext;
const decide = (ctx: ReturnType<typeof context>, active = true, enabled = true) => receptionDecision(
  ctx, pluginId, () => active ? role : undefined, (key) => enabled && key === role,
  (id, target) => id === child && target === parent, () => false,
);
const agent = { thread: { id: parent }, initiator: "agent", senderThreadId: child } as const;

describe("Приёмная: message.dispatch", () => {
  it("holds an own child's report and skips an unrelated or ordinary thread", () => {
    expect(decide(context(agent))).toEqual({ action: "wait", reason: "В приёмной · coordinator:1" });
    expect(decide(context(agent), false)).toEqual({ action: "proceed" });
    expect(decide(context({ ...agent, senderThreadId: outside }))).toEqual({ action: "proceed" });
  });

  it("lets owners and plugin notices through even if a child id is present", () => {
    expect(decide(context({ ...agent, initiator: "user" }))).toEqual({ action: "proceed" });
    expect(decide(context({ ...agent, originPluginId: "thread-watch" }))).toEqual({ action: "proceed" });
    expect(decide(context({ ...agent, initiator: "system" }))).toEqual({ action: "proceed" });
  });

  it("holds a trusted BB completion notice and skips unrelated system notices", () => {
    const row = makeQueueEntry({
      threadId: parent,
      waitingOn: null, senderThreadId: null, initiator: "system", origin: null, originPluginId: null,
      systemNotice: { kind: "child-completed", subject: { kind: "thread", threadId: child, threadName: "Исполнитель" } },
    });
    expect(decide(context({ thread: { id: parent }, initiator: "system", queuedMessages: [row] }))).toMatchObject({ action: "wait" });
    expect(decide(context({
      thread: { id: parent }, initiator: "system", queuedMessages: [{ ...row, systemNotice: { ...row.systemNotice!, kind: "ownership-assigned" } }],
    }))).toEqual({ action: "proceed" });
  });

  it("keeps a held row tied to its role after moving and lets it go after role removal", () => {
    const row = makeQueueEntry({
      threadId: parent, senderThreadId: child, initiator: "agent",
      waitingOn: { kind: "plugin", pluginId, reason: "В приёмной · coordinator:1" },
    });
    const retry = context({ ...agent, queuedMessages: [row] });
    expect(decide(retry, false)).toMatchObject({ action: "wait" });
    expect(decide(retry, false, false)).toEqual({ action: "proceed" });
    const user = makeQueueEntry({ threadId: parent, waitingOn: null, senderThreadId: null, initiator: "user" });
    expect(decide(context({ ...agent, initiator: "mixed", queuedMessages: [row, user] }))).toEqual({ action: "proceed" });
  });

  it("fails open when the in-memory lookup throws", () => {
    const result = receptionDecision(context(agent), pluginId, () => role, () => true, () => {
      throw new Error("test lookup failure");
    }, () => false);
    expect(result).toEqual({ action: "proceed" });
  });

  it("defaults the inbox on for existing orchestrators and respects the explicit switch", () => {
    const { roles } = parseRoster({ version: 1, roles: [
      { id: "one", name: "One", kind: "orchestrator" },
      { id: "two", name: "Two", kind: "orchestrator", boxEnabled: false },
      { id: "three", name: "Three", kind: "agent", boxEnabled: true },
    ] });
    expect(roles.map(receptionEnabled)).toEqual([true, false, false]);
  });
});

describe("Приёмная: сигналы", () => {
  it("waits 75 seconds to combine reports and spaces busy notices by 15 minutes", () => {
    expect(receptionNoticeDue(74_999, 0, undefined, false)).toBe(false);
    expect(receptionNoticeDue(75_000, 0, undefined, false)).toBe(true);
    expect(receptionNoticeDue(75_000, 0, undefined, true)).toBe(true);
    expect(receptionNoticeDue(974_999, 100_000, 75_000, true)).toBe(false);
    expect(receptionNoticeDue(975_000, 100_000, 75_000, true)).toBe(true);
    expect(receptionNoticeDue(374_999, 100_000, 75_000, false)).toBe(false);
    expect(receptionNoticeDue(375_000, 100_000, 75_000, false)).toBe(true);
  });
});
