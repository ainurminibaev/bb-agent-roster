import type { ReceptionLetter } from "./reception";

export function isWaiting(letter: ReceptionLetter) {
  return letter.state === "ждёт" || letter.state === "доставляется";
}

export function receptionSummary(letters: readonly ReceptionLetter[]) {
  const waiting = letters.filter(isWaiting);
  const names = new Map<string, string>();
  for (const letter of waiting) {
    for (const person of letter.people) names.set(person.id, person.name);
  }
  const count = waiting.length;
  const senders = [...names.values()].join(", ");
  const label = count === 0 ? "Приёмная пуста" : `В приёмной ${count}${senders ? `: ${senders}` : ""}`;
  const buttonLabel = `Приёмная: ${count} ждут${senders ? ` — ${senders}` : ""}`;
  return { count, label, buttonLabel };
}

/** 0.6.3: a reminder is due once per compaction, only for a thread that got the rules mid-session. */
export function compactionMemoDue(notice: "on" | "off" | undefined, since: number, lastCompactionAt: number | undefined) {
  return notice === "on" && lastCompactionAt !== undefined && lastCompactionAt > since;
}
