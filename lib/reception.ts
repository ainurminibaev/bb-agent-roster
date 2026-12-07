import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { BbPluginApi, MessageDispatchHookContext } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { Role } from "../model";
import { receptionSummary } from "./reception-summary";

type ThreadQueuedMessage = MessageDispatchHookContext["queuedMessages"][number];
type ThreadResponse = MessageDispatchHookContext["thread"];

export const RECEPTION_CHANGED = "reception-changed";
const VIEW_SCAN_INTERVAL_MS = 30_000;
const VIEW_HISTORY_LIMIT = 200;
const WAITING_STATES_SQL = "('ждёт', 'доставляется')";
const HOLD = "В приёмной · ";
const FIRST_NOTICE_MS = 75_000;
const BUSY_NOTICE_MS = 15 * 60_000;
const IDLE_REPEAT_MS = 15 * 60_000;
const NOTICE_KINDS = new Set(["child-completed", "child-failed", "child-interrupted", "child-needs-attention", "child-outcome-batch"]);

export const receptionLetter = z.object({
  id: z.string(),
  threadId: z.string(),
  people: z.array(z.object({ id: z.string(), name: z.string() })),
  text: z.string(),
  at: z.number(),
  label: z.enum(["сообщение", "вопрос", "сбой", "застрял", "готово"]),
  state: z.enum(["ждёт", "доставляется", "принято", "доставлено", "удалено", "отправлено"]),
  copyThreadId: z.string().optional(),
  copyId: z.string().optional(),
  copyToken: z.string().optional(),
  links: z.array(z.object({ threadId: z.string(), seq: z.number() })).optional(),
});
export type ReceptionLetter = z.infer<typeof receptionLetter>;

export function receptionEnabled(role: Role) {
  return role.kind === "orchestrator" && role.boxEnabled !== false;
}

function roleKey(role: Role) {
  return `${role.id}:${role.createdAt}`;
}

function textOf(blocks: readonly { type: string }[]) {
  return blocks.flatMap((block) => "text" in block && typeof block.text === "string" ? [block.text] : []).join("\n");
}

function childNoticeIds(row: ThreadQueuedMessage): string[] {
  const subject = row.systemNotice?.subject;
  if (!subject || !NOTICE_KINDS.has(row.systemNotice!.kind)) return [];
  return subject.kind === "thread" ? [subject.threadId]
    : subject.kind === "thread-batch" ? (subject.outcomes ?? []).map((item) => item.threadId)
    : [];
}

function labelFor(row: ThreadQueuedMessage, text: string): ReceptionLetter["label"] {
  switch (row.systemNotice?.kind) {
    case "child-completed": return "готово";
    case "child-failed":
    case "child-interrupted": return "сбой";
    case "child-needs-attention": return "застрял";
    case "child-outcome-batch": {
      const subject = row.systemNotice.subject;
      return subject && "outcomes" in subject && subject.outcomes?.some((outcome) => outcome.status !== "completed") ? "сбой" : "готово";
    }
    default:
      if (/^\s*\[вопрос\]/iu.test(text)) return "вопрос";
      if (/^\s*\[застрял\]/iu.test(text)) return "застрял";
      return "сообщение";
  }
}

/** Every row must qualify. BB applies the decision to the entire dispatch group. */
export function receptionDecision(
  ctx: MessageDispatchHookContext,
  pluginId: string,
  currentRole: () => string | undefined,
  roleIsEnabled: (key: string) => boolean,
  isChild: (id: string, parent: string) => boolean,
  isCopy: (text: string) => boolean,
): { action: "proceed" } | { action: "wait"; reason: string } {
  try {
    const target = ctx.thread.id;
    const queued = ctx.queuedMessages;
    const existing = (row: ThreadQueuedMessage) => {
      const wait = row.waitingOn;
      return wait?.kind === "plugin" && wait.pluginId === pluginId && wait.reason.startsWith(HOLD)
        ? wait.reason.slice(HOLD.length) : undefined;
    };
    const qualifies = (row: ThreadQueuedMessage) => {
      const previous = existing(row);
      if (previous !== undefined) return roleIsEnabled(previous) ? previous : undefined;
      if (row.originPluginId || row.payload.kind !== "inline") return undefined;
      if (row.initiator === "agent" && row.senderThreadId && isChild(row.senderThreadId, target)) return currentRole();
      const children = row.initiator === "system" ? childNoticeIds(row) : [];
      if (children.length && children.every((id) => isChild(id, target))) return currentRole();
      return undefined;
    };
    if (ctx.originPluginId || isCopy(ctx.input.text)) return { action: "proceed" };
    const role = queued.length ? qualifies(queued[0]!)
      : ctx.initiator === "agent" && ctx.senderThreadId && ctx.senderThreadId !== "mixed" && isChild(ctx.senderThreadId, target)
        ? currentRole() : undefined;
    if (role && queued.every((row) => qualifies(row) === role)) return { action: "wait", reason: HOLD + role };
  } catch {
    // This checkpoint runs before every delivery, including the owner's messages.
  }
  return { action: "proceed" };
}

/** Turn end: the orchestrator has just finished a turn while reports were waiting. */
export type ReceptionTurn = { newest: number; idleAt?: number; lastBusy?: boolean };

export function receptionNoticeDue(now: number, oldest: number, last: number | undefined, busy: boolean, turn?: ReceptionTurn) {
  // Signal at once when a turn ends with reports waiting, unless the orchestrator already heard
  // about them after that turn. A turn started by our own idle signal does not re-trigger it.
  if (!busy && turn?.idleAt !== undefined && turn.idleAt >= oldest && (last === undefined ||
    (turn.idleAt > last && (turn.lastBusy || turn.newest > last)))) return true;
  if (now - oldest < FIRST_NOTICE_MS) return false;
  if (last === undefined) return true;
  if (busy) return now - last >= BUSY_NOTICE_MS;
  return now - last >= (last < oldest ? 5 * 60_000 : IDLE_REPEAT_MS);
}

export function createReception(
  bb: BbPluginApi,
  roles: () => readonly Role[],
  resolveGroups: () => Promise<Map<string, string>>,
  memoFor: (threadId: string) => Promise<string> = async () => "",
) {
  const children = new Map<string, { parent: string | null; name: string }>();
  let groups = new Map<string, string>();
  let ready = false;
  const keyOf = (threadId: string) => {
    const role = roles().find((item) => receptionEnabled(item) &&
      (item.binding.mode === "pinned" ? item.binding.threadId === threadId : groups.get(item.id) === threadId));
    return role && roleKey(role);
  };
  const enabled = (key: string) => roles().some((role) => roleKey(role) === key && receptionEnabled(role));
  const childOf = (id: string, parent: string) => children.get(id)?.parent === parent;
  const remember = (thread: Pick<ThreadResponse, "id" | "parentThreadId" | "title">) =>
    children.set(thread.id, { parent: thread.parentThreadId, name: thread.title || thread.id });

  // Hook reads only memory. The queue is authoritative for waiting rows.
  const copying = new Set<string>();
  const copyPrefix = (token: string) => `[Приёмная ${token}]`;
  const copyMarker = "[Приёмная ";
  const tokenOf = (text: string) => text.startsWith(copyMarker) ? text.slice(copyMarker.length, text.indexOf("]")) : "";
  const isCopy = (text: string) => copying.has(tokenOf(text));
  let db: ReturnType<BbPluginApi["storage"]["database"]> | undefined;
  function database() {
    if (!db) {
      const opened = bb.storage.database();
      opened.exec(`CREATE TABLE IF NOT EXISTS reception_letter (
        id TEXT PRIMARY KEY, role TEXT NOT NULL, at INTEGER NOT NULL, letter TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS reception_letter_role_at ON reception_letter(role, at, id);
      CREATE TABLE IF NOT EXISTS reception_signal (role TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS reception_cursor (
        role TEXT NOT NULL, target TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(role, target)
      );`);
      db = opened;
    }
    return db;
  }
  function parse(row: unknown) {
    if (!row) return undefined;
    const letter = JSON.parse((row as { letter: string }).letter);
    if (letter?.label === "ждёт") letter.label = "застрял";
    return receptionLetter.parse(letter);
  }
  function publicLetter({ copyToken, ...letter }: ReceptionLetter) {
    return letter;
  }
  const read = (id: string) => parse(database().prepare("SELECT letter FROM reception_letter WHERE id = ?").get(id));
  function store(key: string, letter: ReceptionLetter) {
    database().prepare(`INSERT INTO reception_letter(id, role, at, letter) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET letter = excluded.letter`).run(letter.id, key, letter.at, JSON.stringify(letter));
    bb.realtime.publish(RECEPTION_CHANGED, null);
  }
  const history = (key: string) => database().prepare("SELECT letter FROM reception_letter WHERE role = ? ORDER BY at DESC, id DESC")
    .all(key).map((row) => parse(row)!);
  const ownWait = (row: ThreadQueuedMessage) => {
    const wait = row.waitingOn;
    return wait?.kind === "plugin" && wait.pluginId === bb.pluginId && wait.reason.startsWith(HOLD) ? wait.reason.slice(HOLD.length) : undefined;
  };
  function register(row: ThreadQueuedMessage) {
    const key = ownWait(row);
    if (!key || read(row.id)) return;
    const ids = row.senderThreadId ? [row.senderThreadId] : childNoticeIds(row);
    if (row.payload.kind !== "inline") return;
    const text = textOf(row.content).replace(/^\[bb system\]\s*/u, "").trim();
    const letter: ReceptionLetter = {
      id: row.id, threadId: row.threadId, people: [...new Set(ids)].map((id) => ({ id, name: children.get(id)?.name ?? id })),
      text, at: row.createdAt, state: "ждёт", label: labelFor(row, text),
    };
    store(key, letter);
    if (letter.label === "готово") void linkReports(key, letter).catch(report);
  }

  async function linkReports(key: string, letter: ReceptionLetter) {
    const links = await Promise.all(letter.people.map(async ({ id }) => {
      const timeline = await bb.sdk.threads.conversationOutline({ threadId: id });
      const output = timeline.items.slice().reverse().find((item) => item.role === "assistant");
      if (output && "messageSeq" in output && typeof output.messageSeq === "number") {
        return { threadId: id, seq: output.messageSeq };
      }
      return null;
    }));
    const current = read(letter.id);
    if (current && links.some(Boolean)) store(key, { ...current, links: links.filter((link) => link !== null) });
  }
  function finish(row: ThreadQueuedMessage, state: "доставлено" | "удалено") {
    const item = read(row.id);
    if (!item || item.state !== "ждёт") return;
    const key = (database().prepare("SELECT role FROM reception_letter WHERE id = ?").get(row.id) as { role: string }).role;
    store(key, { ...item, state });
  }
  function report(error: unknown) {
    bb.log.warn(`Ошибка приёмной (${error instanceof Error ? error.name : "Unknown"})`);
  }
  bb.experimental_hooks.on("message.dispatch", (ctx) => {
    if (!ready) return { action: "proceed" };
    return receptionDecision(ctx, bb.pluginId, () => keyOf(ctx.thread.id), enabled, childOf, isCopy);
  });
  for (const event of ["thread.created", "thread.active", "thread.idle", "thread.archived", "thread.unarchived", "thread.deleted"] as const) {
    bb.events.on(event, ({ thread }) => {
      remember(thread);
      if (event === "thread.idle" && [...destinations.values()].includes(thread.id)) {
        idleAt.set(thread.id, Date.now());
        void runSignals();
      }
    });
  }
  bb.events.on("experimental_thread.parentChanged", ({ thread }) => { remember(thread); });
  bb.events.on("message.queued", ({ entry }) => {
    try { register(entry); } catch (error) {
      ready = false;
      report(error);
      void bb.experimental_hooks.recheck("message.dispatch").catch(report);
    }
  });
  bb.events.on("message.dispatched", ({ entry }) => {
    copying.delete(tokenOf(textOf(entry.content)));
    try { finish(entry, "доставлено"); } catch (error) { report(error); }
  });
  bb.events.on("message.cancelled", ({ entry }) => { try { finish(entry, "удалено"); } catch (error) { report(error); } });

  let destinations = new Map<string, string>();
  // In memory only: after a restart the regular timing applies.
  const idleAt = new Map<string, number>();
  const lastBusy = new Map<string, boolean>();
  async function refresh() {
    database();
    groups = await resolveGroups();
    const targets = new Map<string, string>();
    for (const role of roles().filter(receptionEnabled)) {
      const id = role.binding.mode === "pinned" ? role.binding.threadId : groups.get(role.id);
      if (!id) continue;
      targets.set(roleKey(role), id);
      if ([...destinations.values()].includes(id)) continue;
      for (const archived of [false, true]) {
        let offset = 0;
        for (;;) {
          const batch = await bb.sdk.threads.list({ parentThreadId: id, archived, includeHidden: true, limit: 200, offset });
          batch.forEach(remember);
          if (batch.length < 200) break;
          offset += batch.length;
        }
      }
    }
    destinations = targets;
    for (const row of await bb.sdk.threads.queue.list({ waitHolder: `plugin:${bb.pluginId}` })) register(row);
    for (const role of roles().filter(receptionEnabled)) {
      for (const item of history(roleKey(role))) {
        if (item.copyToken) copying.add(item.copyToken);
      }
    }
    ready = true;
  }
  let refreshJob = Promise.resolve();
  function changed() {
    const job = refreshJob.then(refresh);
    refreshJob = job.catch((error) => { ready = false; report(error); });
    return job.finally(() => bb.experimental_hooks.recheck("message.dispatch").catch(report));
  }

  async function signals() {
    const live = await bb.sdk.threads.queue.list({ waitHolder: `plugin:${bb.pluginId}` });
    const now = Date.now();
    for (const [key, threadId] of destinations) {
      if (!enabled(key)) continue;
      const waiting = live.filter((row) => ownWait(row) === key);
      if (!waiting.length) continue;
      waiting.forEach(register);
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.status !== "idle" && thread.status !== "active") continue;
      const last = database().prepare("SELECT at FROM reception_signal WHERE role = ?").get(key) as { at: number } | undefined;
      const oldest = Math.min(...waiting.map((row) => row.createdAt));
      const busy = thread.status === "active";
      const newest = Math.max(...waiting.map((row) => row.createdAt));
      if (!receptionNoticeDue(now, oldest, last?.at, busy, { newest, idleAt: idleAt.get(threadId), lastBusy: lastBusy.get(key) })) continue;
      const names = [...new Set(waiting.flatMap((row) => read(row.id)?.people.map((person) => person.name.replace(/[\r\n]/g, " ")) ?? []))];
      const memo = await memoFor(threadId).catch(() => "");
      const text = `В приёмной ${waiting.length}${busy && names.length ? ` · ${names.join(", ")}` : ""}${memo ? `\n${memo}` : ""}`;
      const sent = await bb.sdk.threads.send({ threadId, mode: "auto", input: [{ type: "text", text, mentions: [] }] });
      if (sent) {
        database().prepare("INSERT OR REPLACE INTO reception_signal(role, at) VALUES (?, ?)").run(key, now);
        lastBusy.set(key, busy);
      }
    }
  }
  let signalJob = Promise.resolve();
  function runSignals() {
    const job = signalJob.then(signals);
    signalJob = job.catch(report);
    return signalJob;
  }
  bb.background.service("reception", {
    async start(signal) {
      try { await changed(); } catch { /* the next pass retries initialization */ }
      while (!signal.aborted) {
        try {
          if (!ready) await changed();
          await runSignals();
        } catch (error) { report(error); }
        await sleep(15_000, undefined, { signal }).catch(() => undefined);
      }
    },
  });

  async function outgoing(threadId: string, key: string) {
    const role = roles().find((item) => roleKey(item) === key);
    if (!role) return;
    const byTarget = database().prepare("SELECT seq FROM reception_cursor WHERE role = ? AND target = ?");
    const saveCursor = database().prepare("INSERT INTO reception_cursor(role, target, seq) VALUES (?, ?, ?) ON CONFLICT(role, target) DO UPDATE SET seq = MAX(seq, excluded.seq)");
    for (const [id, person] of children) {
      if (person.parent !== threadId) continue;
      const cursor = byTarget.get(key, id) as { seq: number } | undefined;
      let after = cursor?.seq ?? 0;
      for (;;) {
        const events = await bb.sdk.threads.events.list({
          threadId: id, order: "asc", afterSeq: String(after), limit: "100", types: ["client/turn/requested"],
        });
        for (const event of events) {
          if (event.type !== "client/turn/requested" || event.data.senderThreadId !== threadId || event.createdAt < role.createdAt) continue;
          const letterId = `sent:${id}:${event.seq}`;
          if (!read(letterId)) store(key, {
            id: letterId, threadId, people: [{ id, name: person.name }],
            at: event.createdAt, text: textOf(event.data.input),
            label: "сообщение", state: "отправлено", links: [{ threadId: id, seq: event.seq }],
          });
        }
        if (!events.length) break;
        after = events[events.length - 1]!.seq;
        saveCursor.run(key, id, after);
        if (events.length < 100) break;
      }
    }
  }

  const lastViewScan = new Map<string, number>();
  const viewScans = new Map<string, Promise<void>>();
  function scanForView(threadId: string, key: string) {
    if (!ready) return;
    const running = viewScans.get(key);
    if (running) return running;
    const now = Date.now();
    const last = lastViewScan.get(key);
    if (last !== undefined && now - last < VIEW_SCAN_INTERVAL_MS) return;
    lastViewScan.set(key, now);
    const scan = outgoing(threadId, key).catch(report).finally(() => viewScans.delete(key));
    viewScans.set(key, scan);
    return scan;
  }

  function waitingLetters(key: string) {
    return database().prepare(`SELECT letter FROM reception_letter WHERE role = ?
      AND json_extract(letter, '$.state') IN ${WAITING_STATES_SQL} ORDER BY at DESC, id DESC`)
      .all(key).map((row) => parse(row)!);
  }

  function waitingFor(threadId: string) {
    const key = keyOf(threadId);
    return key ? waitingLetters(key).map(publicLetter) : [];
  }

  async function view(threadId: string) {
    const key = keyOf(threadId);
    if (!key) return { enabled: false, letters: [], historyTruncated: false };
    await scanForView(threadId, key);
    const recent = database().prepare(`SELECT letter FROM reception_letter WHERE role = ?
      AND json_extract(letter, '$.state') NOT IN ${WAITING_STATES_SQL} ORDER BY at DESC, id DESC LIMIT ?`)
      .all(key, VIEW_HISTORY_LIMIT + 1);
    const letters = [...waitingLetters(key), ...recent.slice(0, VIEW_HISTORY_LIMIT).map((row) => parse(row)!)].map(publicLetter);
    return { enabled: true, letters, historyTruncated: recent.length > VIEW_HISTORY_LIMIT };
  }

  let taking = Promise.resolve();
  async function accept(threadId: string, selection: string) {
    const key = keyOf(threadId);
    if (!key) throw new Error("У этого треда нет действующей приёмной.");
    const run = taking.then(async () => {
      const candidates = history(key).filter((item) => item.state === "ждёт" || item.state === "доставляется");
      const items = selection === "все" ? candidates : selection === "все-сбой"
        ? candidates.filter((item) => item.label === "сбой")
        : candidates.filter((item) => item.id === selection);
      const accepted: ReceptionLetter[] = [];
      for (const item of items) {
        if (keyOf(threadId) !== key) throw new Error("Роль приёмной изменилась.");
        const pending = (await bb.sdk.threads.queuedMessages.list({ threadId: item.threadId })).find((row) => row.id === item.id);
        const delivery = { ...item, state: "доставляется" as const };
        if (pending) {
          if (ownWait(pending) !== key) continue;
          if (!delivery.text && pending.payload.kind === "inline") delivery.text = textOf(pending.content);
          if (item.threadId !== threadId) {
            await copy(threadId, pending, key, delivery);
          } else {
            store(key, delivery);
          }
          await bb.sdk.threads.queuedMessages.delete({ threadId: item.threadId, queuedMessageId: item.id });
        } else if (item.state !== "доставляется" || (item.copyThreadId && !item.copyId)) {
          continue;
        }
        const complete = { ...delivery, state: "принято" as const };
        store(key, complete);
        const { copyToken, ...letter } = complete;
        accepted.push(letter);
      }
      return accepted;
    });
    taking = run.then(() => undefined, () => undefined);
    return run;
  }

  async function copy(threadId: string, row: ThreadQueuedMessage, key: string, delivery: ReceptionLetter) {
    if (row.payload.kind !== "inline") throw new Error("Приёмная может принять только исходное сообщение.");
    if (delivery.copyId) return;
    if (delivery.copyThreadId && delivery.copyThreadId !== threadId) throw new Error("Копия уже направлена в предыдущий тред.");
    const recovering = !!delivery.copyThreadId;
    const token = delivery.copyToken ?? randomUUID();
    delivery.copyToken = token;
    const prefix = copyPrefix(token);
    delivery.copyThreadId = threadId;
    store(key, delivery);
    const existing = (await bb.sdk.threads.queuedMessages.list({ threadId })).find((entry) =>
      entry.payload.kind === "inline" && textOf(entry.content).startsWith(prefix));
    if (existing) {
      delivery.copyId = existing.id;
      store(key, delivery);
      return;
    }
    if (recovering) {
      let before: string | undefined;
      for (;;) {
        const events = await bb.sdk.threads.events.list({
          threadId, order: "desc", beforeSeq: before, limit: "100", types: ["client/turn/requested"],
        });
        if (events.some((event) => event.type === "client/turn/requested" && textOf(event.data.input).includes(prefix))) {
          delivery.copyId = row.id;
          store(key, delivery);
          return;
        }
        if (events.length < 100 || events[events.length - 1]!.createdAt < delivery.at) break;
        before = String(events[events.length - 1]!.seq);
      }
    }
    const sender = row.senderThreadId ?? delivery.people[0]?.id;
    copying.add(token);
    const created = await bb.sdk.threads.queuedMessages.create({
      threadId, ...(sender ? { senderThreadId: sender } : {}),
      input: [{ type: "text", mentions: [], text: `${prefix} из приёмной, исходно от ${sender ?? "BB"}\n` }, ...row.content],
    });
    delivery.copyId = created.id;
    store(key, delivery);
  }

  async function reparent(oldId: string, newId: string) {
    if (oldId === newId) return;
    const live = [...children].filter(([, child]) => child.parent === oldId);
    for (const [id] of live) {
      const child = await bb.sdk.threads.get({ threadId: id });
      if (child.parentThreadId !== oldId || child.archivedAt || child.deletedAt) continue;
      await bb.sdk.threads.update({ threadId: id, parentThreadId: newId });
      remember({ ...child, parentThreadId: newId });
    }
  }
  function summaryFor(threadId: string) {
    const key = keyOf(threadId);
    if (!key) return null;
    try {
      return receptionSummary(waitingLetters(key));
    } catch (error) {
      report(error);
      return null;
    }
  }

  return { isReady: () => ready, activeThreads: () => [...destinations.values()], view, summaryFor, waitingFor, accept, changed, reparent, outgoing, keyOf, enabledFor: (threadId: string) => !!keyOf(threadId) };
}
