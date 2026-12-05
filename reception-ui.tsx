import { useCallback, useEffect, useState } from "react";
import { useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { ReceptionLetter } from "./lib/reception";
import { stripServiceTags } from "./model";
import type { rpcContract } from "./server";

type Reception = { enabled: boolean; letters: ReceptionLetter[] };
const dateFormat = new Intl.DateTimeFormat("ru", { dateStyle: "short", timeStyle: "short" });

export function useReception(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [result, setResult] = useState<{ threadId: string; data?: Reception; error?: boolean }>();
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  useRealtime("reception-changed", reload);
  useRealtime("roster-changed", reload);
  useEffect(() => {
    let current = true;
    void rpc.call("reception_view", { threadId }).then(
      (data) => { if (current) setResult({ threadId, data }); },
      () => { if (current) setResult({ threadId, error: true }); },
    );
    return () => { current = false; };
  }, [rpc, threadId, revision]);
  return { ...(result?.threadId === threadId ? result : {}), reload };
}

export function ReceptionPanel({ threadId }: { threadId: string }) {
  const { data, error, reload } = useReception(threadId);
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
  if (error) return (
    <div role="alert" className="space-y-2 text-sm">
      <p>Не удалось открыть приёмную.</p>
      <button type="button" className="underline underline-offset-2" onClick={reload}>Повторить</button>
    </div>
  );
  if (!data) return <p role="status" className="text-sm text-muted-foreground">Загружаем переписку…</p>;
  if (!data.enabled) return <p className="text-sm text-muted-foreground">Приёмная выключена.</p>;
  const waiting = data.letters.filter((letter) => letter.state === "ждёт" || letter.state === "доставляется");
  const history = data.letters.filter((letter) => letter.state !== "ждёт" && letter.state !== "доставляется");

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
      </section>
    </div>
  );
}
