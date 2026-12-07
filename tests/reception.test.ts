import { describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { receptionDecision, receptionEnabled, receptionNoticeDue } from "../lib/reception";
import { parseRoster } from "../model";
import plugin, { STORAGE_KEY } from "../server";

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

  it("signals at once when the orchestrator finishes a turn with reports waiting", () => {
    // Reports came during the turn, nothing announced yet: no 75-second wait.
    expect(receptionNoticeDue(31_000, 10_000, undefined, false, { newest: 20_000, idleAt: 30_000 })).toBe(true);
    // Announced mid-turn: once more right after the turn.
    expect(receptionNoticeDue(200_000, 10_000, 100_000, false, { newest: 20_000, idleAt: 190_000, lastBusy: true })).toBe(true);
    // New report after the last signal, turn ended later.
    expect(receptionNoticeDue(200_000, 10_000, 100_000, false, { newest: 150_000, idleAt: 190_000, lastBusy: false })).toBe(true);
    // The turn our own idle signal started does not trigger another one.
    expect(receptionNoticeDue(200_000, 10_000, 100_000, false, { newest: 20_000, idleAt: 190_000, lastBusy: false })).toBe(false);
    // Already announced after the turn ended.
    expect(receptionNoticeDue(200_000, 10_000, 195_000, false, { newest: 20_000, idleAt: 190_000, lastBusy: true })).toBe(false);
    // Report arrived after the turn ended: the regular 75-second wait.
    expect(receptionNoticeDue(60_000, 40_000, undefined, false, { newest: 40_000, idleAt: 30_000 })).toBe(false);
    // Still busy: regular timing.
    expect(receptionNoticeDue(31_000, 10_000, undefined, true, { newest: 20_000, idleAt: 30_000 })).toBe(false);
  });
});

async function readHarness(childCount: number) {
  const children = Array.from({ length: childCount }, (_, index) =>
    makeThreadResponse({ id: `thr_executor_${index}`, parentThreadId: parent, title: `Исполнитель ${index}` }));
  const eventsList = vi.fn(async () => []);
  const queueList = vi.fn(async () => []);
  const host = createFakePluginHost({
    pluginId,
    sdk: {
      threads: {
        list: async ({ archived }: { archived: boolean }) => archived ? [] : children,
        queue: { list: queueList },
        events: { list: eventsList },
      },
    },
  });
  const { behavior, lifecycle } = host.harness;
  await host.bb.storage.kv.set(STORAGE_KEY, { version: 1, roles: [{
    id: "coordinator", name: "Оркестратор", kind: "orchestrator", createdAt: 1,
    binding: { mode: "pinned", threadId: parent },
  }] });
  await plugin(host.bb);
  const service = behavior.runService("reception");
  try {
    await vi.waitFor(() => expect(queueList).toHaveBeenCalledTimes(2));
  } catch (error) {
    await lifecycle.dispose();
    throw error;
  }
  return { host, behavior, lifecycle, service, children, eventsList };
}

describe("Приёмная: чтение", () => {
  it("uses zero event reads for summaries and at most one scan per 30 s across panel reads and ten reception events", async () => {
    const { host, behavior, lifecycle, service, children, eventsList } = await readHarness(20);
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const summary = () => behavior.callRpc("reception_summary", { threadId: parent });
    const view = () => behavior.callRpc("reception_view", { threadId: parent });
    try {
      expect(await summary()).toMatchObject({ enabled: true, count: 0 });
      expect(eventsList).not.toHaveBeenCalled();
      const reads = [view(), view()];
      for (let index = 0; index < 10; index++) {
        const entry = makeQueueEntry({
          id: `mail-${index}`, threadId: parent, senderThreadId: children[index]!.id,
          initiator: "agent", waitingOn: { kind: "plugin", pluginId, reason: `В приёмной · ${role}` },
          content: [{ type: "text", text: "[застрял] Тестовое письмо", mentions: [] }],
        });
        expect((await behavior.emitThreadEvent("message.queued", { entry })).errors).toEqual([]);
        expect(await summary()).toMatchObject({ enabled: true, count: index + 1 });
        reads.push(view());
      }
      const views = await Promise.all(reads);
      expect(views.at(-1)).toMatchObject({ letters: expect.arrayContaining([expect.objectContaining({ label: "застрял", state: "ждёт" })]) });
      expect(host.harness.inspection.realtimeSignals.filter(({ channel }) => channel === "reception-changed")).toHaveLength(10);
      expect(eventsList).toHaveBeenCalledTimes(20);
      clock.mockReturnValue(start + 29_999);
      await view();
      await summary();
      expect(eventsList).toHaveBeenCalledTimes(20);
      clock.mockReturnValue(start + 30_000);
      await Promise.all([view(), view()]);
      expect(eventsList).toHaveBeenCalledTimes(40);
    } finally {
      clock.mockRestore();
      service.controller.abort();
      await service.done;
      await lifecycle.dispose();
    }
  });

  it("returns all waiting letters, the newest 200 history entries, and migrates legacy labels on read", async () => {
    const { host, behavior, lifecycle, service, eventsList } = await readHarness(0);
    try {
      const insert = host.bb.storage.database().prepare("INSERT INTO reception_letter(id, role, at, letter) VALUES (?, ?, ?, ?)");
      function seed(id: string, at: number, state: string, label = "сообщение") {
        insert.run(id, role, at, JSON.stringify({ id, threadId: parent, at, state, label, people: [], text: "Письмо" }));
      }
      for (let n = 0; n < 202; n++) seed(`seen-${n}`, n, "принято");
      seed("waiting-old", -10, "ждёт", "ждёт");
      seed("in-delivery-old", -20, "доставляется");
      expect(await behavior.callRpc("reception_summary", { threadId: parent })).toMatchObject({ enabled: true, count: 2 });
      expect(await behavior.callRpc("reception_summary", { threadId: outside })).toMatchObject({ enabled: false, count: 0 });
      expect(eventsList).not.toHaveBeenCalled();
      const result = await behavior.callRpc("reception_view", { threadId: parent }) as {
        letters: { id: string; label: string }[];
        historyTruncated: boolean;
      };
      expect(result.historyTruncated).toBe(true);
      expect(result.letters.map(({ id }) => id)).toEqual([
        "waiting-old", "in-delivery-old", ...Array.from({ length: 200 }, (_, index) => `seen-${201 - index}`),
      ]);
      expect(result.letters[0]?.label).toBe("застрял");
    } finally {
      service.controller.abort();
      await service.done;
      await lifecycle.dispose();
    }
  });
});
