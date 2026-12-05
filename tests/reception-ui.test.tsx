// @vitest-environment jsdom
import { fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { describe, expect, it } from "vitest";
import type { ReceptionLetter } from "../lib/reception";
import { receptionSummary } from "../lib/reception-summary";
import { RECEPTION_ICON, RECEPTION_TAB, ReceptionPanel } from "../reception-ui";
import { rpcContract } from "../server";

const app = await loadPluginApp(() => import("../app"));
const action = app.threadHeaderActions.find(({ id }) => id === "reception")!;
const tab = app.tabs.find(({ id }) => id === "reception")!;

function letter(id: string, state: ReceptionLetter["state"], name: string) {
  return {
    id, state, threadId: "thr_test", at: 0, text: "", label: "сообщение",
    people: [{ id: name, name }],
  } satisfies ReceptionLetter;
}

const waiting = [letter("one", "ждёт", "Исполнитель А"), letter("two", "доставляется", "Исполнитель Б")];

describe("Приёмная", () => {
  it("counts incoming letters by state and names each sender once", () => {
    expect(receptionSummary([
      ...waiting,
      letter("three", "ждёт", "Исполнитель А"),
      letter("four", "принято", "Исполнитель В"),
      letter("five", "доставлено", "Исполнитель В"),
      letter("six", "удалено", "Исполнитель В"),
      letter("seven", "отправлено", "Исполнитель В"),
    ])).toEqual({ count: 3, label: "В приёмной 3: Исполнитель А, Исполнитель Б", buttonLabel: "Приёмная: 3 ждут — Исполнитель А, Исполнитель Б" });
    expect(receptionSummary([])).toMatchObject({ count: 0, label: "Приёмная пуста" });
  });

  it("opens the fixed tab and updates or hides the button on reception events", async () => {
    let letters = waiting;
    let enabled = true;
    const slot = renderSlot(action, { threadId: "thr_test", projectId: "proj_test", isCompactViewport: false }, {
      experimental_rpcContract: rpcContract,
      rpc: { reception_summary: () => ({ enabled, ...receptionSummary(letters) }) },
      experimental_panel: { openTab: () => true },
    });
    try {
      const button = await slot.findByRole("button", { name: "Приёмная: 2 ждут — Исполнитель А, Исполнитель Б" });
      fireEvent.click(button);
      expect(slot.inspection.experimental_panelCalls).toEqual([
        { method: "openTab", options: { tab: RECEPTION_TAB } },
      ]);

      letters = [];
      await slot.behavior.emitRealtime("reception-changed", null);
      await slot.findByRole("button", { name: "Приёмная: 0 ждут" });

      enabled = false;
      await slot.behavior.emitRealtime("roster-changed", null);
      await waitFor(() => expect(slot.queryByRole("button", { name: "Приёмная: 0 ждут" })).toBeNull());
      expect(slot.inspection.rpcCalls.map(({ method }) => method)).toEqual([
        "reception_summary", "reception_summary", "reception_summary",
      ]);
    } finally {
      slot.lifecycle.unmount();
    }
  });
  it("shows the history limit in the visible panel and leaves the hidden panel idle", async () => {
    expect(tab.icon).toBe(RECEPTION_ICON);
    const panel = { component: ReceptionPanel };
    const props = { threadId: "thr_test" };
    const options = {
      experimental_rpcContract: rpcContract,
      rpc: { reception_view: () => ({ enabled: true, letters: waiting, historyTruncated: true }) },
    };
    const hidden = renderSlot(panel, props, { ...options, tabVisible: false });
    expect(hidden.inspection.rpcCalls).toEqual([]);
    hidden.lifecycle.unmount();
    const opened = renderSlot(panel, props, options);
    try {
      await opened.findByText("Показаны последние 200 писем истории.");
      expect(opened.inspection.rpcCalls.map(({ method }) => method)).toEqual(["reception_view"]);
    } finally {
      opened.lifecycle.unmount();
    }
  });
});
