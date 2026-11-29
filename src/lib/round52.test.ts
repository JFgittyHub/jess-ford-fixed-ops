import "./test-dom.ts";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { AppointmentFields } from "../routes/schedule.tsx";
import { pinClock, resetClock } from "./clock.ts";
import { copyStorageKey, saveCopiedVisit } from "./copied-visit.ts";
import { copiedFrom, copyWorkerKey } from "./paste-appointment.ts";
import type { ShopStorage } from "./shop-storage.ts";
import { createShopStore } from "./store.ts";
import type { Appointment } from "./types.ts";

afterEach(() => resetClock());

const when = "2026-11-16T20:00:00.000Z";
const friday = "2026-11-20";

function memoryStorage(): ShopStorage {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => { items.set(key, value); },
    removeItem: (key) => { items.delete(key); },
  };
}

function shop(who = "megan") {
  pinClock(when);
  const store = createShopStore({ demoMode: true, storage: memoryStorage() });
  store.getState().setWorkingAs(who);
  return store;
}

function party(store: ReturnType<typeof shop>) {
  const state = store.getState();
  const customer = state.customers.find((row) => state.vehicles.some((vehicle) => vehicle.customerId === row.id)) ?? state.customers[0];
  const vehicle = state.vehicles.find((row) => row.customerId === customer?.id) ?? state.vehicles[0];
  const lof = state.laborOps.find((op) => op.opcode === "LOF");
  assert.ok(customer && vehicle && lof);
  return { customer, vehicle, lof };
}

function setInput(node: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(node, value);
  node.dispatchEvent(new Event("input", { bubbles: true }));
}

function book(store: ReturnType<typeof shop>, input: Omit<Appointment, "id" | "orderId">) {
  return store.getState().saveAdvisorAppointment(input);
}

describe("round 35 a saved line copies in full", () => {
  it("copies a saved 500-character line and three 200-character lines, and refuses a longer one", () => {
    const store = shop();
    const { customer, vehicle, lof } = party(store);
    const state = store.getState();
    const storeId = state.activeStoreId;
    const workerKey = copyWorkerKey(state);
    const storage = memoryStorage();
    const key = copyStorageKey("megan", storeId);
    const full = "C".repeat(500);
    const saved = book(store, {
      date: friday, time: "09:00", minutes: 60, customerId: customer.id, vehicleId: vehicle.id,
      advisorId: "megan", techId: "elena", concern: full, lines: [{ id: "a", code: "A", concern: full, laborOpId: lof.id, hours: 1 }],
      vin: vehicle.vin, laborOpIds: [lof.id], lane: "drop", status: "scheduled",
    });
    assert.equal(saved.ok, true, saved.error ?? "");
    const row = store.getState().appointments.find((item) => item.id === saved.appointmentId);
    assert.ok(row);
    assert.equal(row.lines[0]?.concern, full);
    const copied = saveCopiedVisit(storage, { workingAsId: "megan", storeId, workerKey, copy: copiedFrom(row) });
    assert.deepEqual(copied, { ok: true });
    const stored = JSON.parse(storage.getItem(key) ?? "");
    assert.equal(stored.copy.lines[0].concern, full);
    assert.equal(stored.copy.lines[0].concern.length, 500);

    const ops = store.getState().laborOps.slice(0, 3);
    assert.equal(ops.length, 3);
    const lines = ops.map((op, index) => ({ id: `m${index}`, code: String.fromCharCode(65 + index), concern: `${index}`.repeat(200), laborOpId: op.id, hours: 0.5 }));
    const other = store.getState().customers.find((item) => item.id !== customer.id);
    const otherVehicle = store.getState().vehicles.find((item) => item.customerId === other?.id);
    assert.ok(other && otherVehicle);
    const many = book(store, {
      date: friday, time: "10:00", minutes: 90, customerId: other.id, vehicleId: otherVehicle.id,
      advisorId: "megan", techId: "marcus", concern: lines.map((line) => line.concern).join(" "),
      lines, vin: otherVehicle.vin, laborOpIds: ops.map((op) => op.id), lane: "drop", status: "scheduled",
    });
    assert.equal(many.ok, true, many.error ?? "");
    const manyRow = store.getState().appointments.find((item) => item.id === many.appointmentId);
    assert.ok(manyRow);
    const manyCopied = saveCopiedVisit(storage, { workingAsId: "megan", storeId, workerKey, copy: copiedFrom(manyRow) });
    assert.deepEqual(manyCopied, { ok: true });
    const manyStored = JSON.parse(storage.getItem(key) ?? "");
    assert.deepEqual(manyStored.copy.lines.map((line: { concern: string }) => line.concern), lines.map((line) => line.concern));

    const tooLong = copiedFrom({ ...row, lines: [{ ...row.lines[0], concern: "E".repeat(501) }] });
    const refused = saveCopiedVisit(storage, { workingAsId: "megan", storeId, workerKey, copy: tooLong });
    assert.deepEqual(refused, { ok: false, error: "That copy is too long to keep." });
    assert.deepEqual(JSON.parse(storage.getItem(key) ?? "").copy.lines.map((line: { concern: string }) => line.concern), lines.map((line) => line.concern));
    const bare = copiedFrom({ ...row, lines: [], laborOpIds: [], concern: "Q".repeat(501) });
    const bareRefused = saveCopiedVisit(storage, { workingAsId: "megan", storeId, workerKey, copy: bare });
    assert.deepEqual(bareRefused, { ok: false, error: "That copy is too long to keep." });
    assert.deepEqual(JSON.parse(storage.getItem(key) ?? "").copy.lines.map((line: { concern: string }) => line.concern), lines.map((line) => line.concern));
  });
});

describe("round 35 a concern stays within 500 characters", () => {
  it("stops an 826-character line at 500, including a quote and é, and saves that text in full", () => {
    const store = shop("alicia");
    const state = store.getState();
    const visit = state.appointments.find((row) => row.id === "a9");
    assert.ok(visit);
    const before = visit.lines[0]?.concern ?? "";
    const typed = `é"${"n".repeat(498)}TAIL${"x".repeat(322)}`;
    assert.equal(typed.length, 826);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    flushSync(() => {
      root.render(createElement(AppointmentFields, {
        initial: { ...visit, lengthOverrideMinutes: visit.lengthOverrideMinutes ?? null },
        customers: state.customers, vehicles: state.vehicles, advisors: state.advisors, techs: state.techs,
        laborOps: state.laborOps, transports: state.settings.scheduling.transportOptions,
        submitLabel: "Save changes", scheduling: state.settings.scheduling,
        onSubmit: (value, _transfer, _reason, _close, confirmDouble, confirmOverride) => {
          const { id: _id, orderId: _orderId, ...editable } = visit;
          const result = store.getState().saveAdvisorAppointment({
            ...editable,
            ...value,
            status: visit.status,
          }, visit.id, undefined, undefined, undefined, confirmDouble === true, confirmOverride === true);
          if (!result.ok) return result.error;
          return null;
        },
      }));
    });
    let card: HTMLElement | null = host.querySelector("[aria-label='Hours for line A']")?.parentElement ?? null;
    while (card && !card.querySelector("input:not([type='number'])")) card = card.parentElement;
    const concern = card?.querySelector<HTMLInputElement>("input:not([type='number'])");
    assert.ok(concern);
    assert.equal(concern.maxLength, 500);
    flushSync(() => setInput(concern, typed));
    assert.equal(concern.value, typed.slice(0, 500));
    assert.equal(host.querySelector("[data-concern-count]")?.textContent, "500/500");
    flushSync(() => host.querySelector("form")?.requestSubmit());
    const kept = store.getState().appointments.find((row) => row.id === "a9")?.lines[0]?.concern;
    assert.equal(kept, typed.slice(0, 500));
    assert.equal(kept?.length, 500);
    assert.equal(kept?.includes("é\""), true);
    assert.equal(kept?.includes("TAIL"), false);
    flushSync(() => root.unmount());
    host.remove();
    assert.notEqual(before, kept);
  });
});

describe("round 35 an hours-less calendar block counts", () => {
  it("warns the next booking after a confirmed minutes-only lengthen of seed a9", () => {
    const store = shop("derek");
    const visit = store.getState().appointments.find((row) => row.id === "a9");
    const { customer, vehicle, lof } = party(store);
    assert.ok(visit);
    assert.equal(visit.lines.every((line) => line.hours === undefined), true);
    assert.equal(visit.lengthOverrideMinutes ?? null, null);
    const lengthened = store.getState().updateAppointment(visit.id, { minutes: 600 }, "Customer stayed late", false, true);
    assert.equal(lengthened.ok, true, lengthened.error ?? JSON.stringify(lengthened));
    const saved = store.getState().appointments.find((row) => row.id === "a9");
    assert.equal(saved?.minutes, 600);
    assert.equal(saved?.lengthOverrideMinutes ?? null, null);
    assert.equal(saved?.lines[0]?.hours, undefined);
    const next = book(store, {
      date: visit.date, time: "07:30", minutes: 60, customerId: customer.id, vehicleId: vehicle.id,
      advisorId: "derek", techId: visit.techId, concern: "Quick", lines: [{ id: "b", code: "A", concern: "Quick", laborOpId: lof.id, hours: 1 }],
      vin: vehicle.vin, laborOpIds: [lof.id], lane: "drop", status: "scheduled",
    });
    assert.equal(next.ok, true, next.error ?? "");
    assert.match(next.warning ?? "", /would have/);
  });
});
