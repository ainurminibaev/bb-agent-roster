import { useCallback, useEffect, useState } from "react";
import { experimental_useAppPanel, experimental_useTabVisible, useBbNavigate, useComposer, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { Icon } from "./components/ui/icon";
import type { ReceptionLetter } from "./lib/reception";
import { isWaiting } from "./lib/reception-summary";
import { stripServiceTags } from "./model";
import type { rpcContract } from "./server";

const dateFormat = new Intl.DateTimeFormat("ru", { dateStyle: "short", timeStyle: "short" });

export const RECEPTION_ICON = "agent-roster/reception";
export const RECEPTION_TAB = { id: "reception", context: { kind: "thread" }, availability: "fixed" } as const;

function useReceptionData<T>(threadId: string | null, load: (threadId: string) => Promise<T>) {
  const [result, setResult] = useState<{ threadId: string; data?: T; error?: boolean }>();
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  useRealtime("reception-changed", reload);
  useRealtime("roster-changed", reload);
  useEffect(() => {
    if (!threadId) return;
    let current = true;
    void load(threadId).then(
      (data) => { if (current) setResult({ threadId, data }); },
      () => { if (current) setResult({ threadId, error: true }); },
    );
    return () => { current = false; };
  }, [load, threadId, revision]);
  return { ...(result?.threadId === threadId ? result : {}), reload };
}

export function useReceptionSummary(threadId: string | null) {
  const rpc = useRpc<typeof rpcContract>();
  const load = useCallback((id: string) => rpc.call("reception_summary", { threadId: id }), [rpc]);
  const { data } = useReceptionData(threadId, load);
  return data?.enabled ? data : null;
}

export function ReceptionAction({ threadId }: { threadId: string }) {
  const panel = experimental_useAppPanel();
  const summary = useReceptionSummary(threadId);
  if (!summary) return null;
  return (
    <button type="button" title={summary.buttonLabel} aria-label={summary.buttonLabel}
      className="relative inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      onClick={() => panel.openTab({ tab: RECEPTION_TAB })}>
      <Icon name={RECEPTION_ICON} className="size-4" />
      {summary.count > 0 && <span aria-hidden="true" className="absolute -right-0.5 top-0 text-[9px] leading-none tabular-nums">{summary.count}</span>}
    </button>
  );
}

export function ReceptionComposerAction() {
  const { scope } = useComposer();
  return scope.kind === "thread" ? <ReceptionAction threadId={scope.threadId} /> : null;
}

export function ReceptionPanel({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const visible = experimental_useTabVisible();
  const load = useCallback((id: string) => rpc.call("reception_view", { threadId: id }), [rpc]);
  const { data, error, reload } = useReceptionData(visible ? threadId : null, load);
  const navigate = useBbNavigate();
  const linkNavigator = navigate as typeof navigate & {
    experimental_threadHref?: (id: string, options?: { messageSeq: number }) => string | null;
  };
  function threadLink(id: string, text: string, seq?: number) {
    const style = "break-words text-left underline underline-offset-2";
    const href = linkNavigator.experimental_threadHref?.(id, seq === undefined ? undefined : { messageSeq: seq });
    return href
      ? <a href={href} className={style}>{text}</a>
      : <button type="button" className={style} onClick={() => navigate.toThread(id)}>{text}</button>;
  }
  if (!visible) return null;
  if (error) return (
    <div role="alert" className="space-y-2 text-sm">
      <p>Не удалось открыть приёмную.</p>
      <button type="button" className="underline underline-offset-2" onClick={reload}>Повторить</button>
    </div>
  );
  if (!data) return <p role="status" className="text-sm text-muted-foreground">Загружаем переписку…</p>;
  if (!data.enabled) return <p className="text-sm text-muted-foreground">Приёмная выключена.</p>;
  const waiting = data.letters.filter(isWaiting);
  const history = data.letters.filter((letter) => !isWaiting(letter));

  function letters(items: ReceptionLetter[]) {
    return (
      <ul className="divide-y divide-border">
        {items.map((letter) => (
          <li key={letter.id} className="space-y-2 py-3 text-sm">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="font-medium">{letter.state}</span>
              <span className="text-muted-foreground">{letter.label}</span>
              <time className="text-xs tabular-nums text-muted-foreground" dateTime={new Date(letter.at).toISOString()}>
                {dateFormat.format(letter.at)}
              </time>
            </div>
            {letter.people.length > 0 && (
              <div className="flex flex-wrap gap-x-3 gap-y-1">
                <span className="text-muted-foreground">{letter.state === "отправлено" ? "Кому" : "От"}</span>
                {letter.people.map((person) => (
                  <span key={person.id} className="inline-flex min-w-0 flex-wrap gap-x-2">
                    {threadLink(person.id, person.name)}
                    {letter.links?.filter((link) => person.id === link.threadId).map((link) => (
                      <span key={link.seq}>{threadLink(link.threadId, letter.state === "отправлено" ? "Сообщение" : "Отчёт", link.seq)}</span>
                    ))}
                  </span>
                ))}
              </div>
            )}
            <details className="min-w-0">
              <summary className="cursor-pointer break-words">{stripServiceTags(letter.text).split(/\r?\n/, 1)[0]?.slice(0, 130) || "Открыть сообщение"}</summary>
              <p className="mt-2 whitespace-pre-wrap break-words">{stripServiceTags(letter.text) || "Сообщение без текста"}</p>
            </details>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div className="space-y-5">
      <section aria-label="Ожидают приёма">
        <h2 className="text-sm font-semibold">Ожидают приёма{waiting.length ? ` · ${waiting.length}` : ""}</h2>
        {waiting.length ? letters(waiting) : <p className="mt-2 text-sm text-muted-foreground">Ожидающих сообщений нет.</p>}
      </section>
      <section aria-label="История переписки">
        <h2 className="text-sm font-semibold">История переписки</h2>
        {history.length ? letters(history) : <p className="mt-2 text-sm text-muted-foreground">История пока пуста.</p>}
        {data.historyTruncated && <p className="mt-2 text-sm text-muted-foreground">Показаны последние 200 писем истории.</p>}
      </section>
    </div>
  );
}
