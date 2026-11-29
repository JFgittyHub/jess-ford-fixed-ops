import "./test-dom.ts";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { AppointmentFields } from "../routes/schedule.tsx";
import { PAST_CLOSE_REASON, realCloseReason } from "./capacity.ts";
import { pinClock, resetClock } from "./clock.ts";
import { allowCopiedAppointment, copyLimit, copyStorageKey, saveCopiedVisit } from "./copied-visit.ts";
import { copiedFrom, copyWorkerKey } from "./paste-appointment.ts";
import type { ShopStorage } from "./shop-storage.ts";
import { createShopStore } from "./store.ts";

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

describe("round 34 the copy cap", () => {
  it("refuses a serialized copy over the limit and stores nothing", () => {
    const store = shop();
    const { customer, vehicle, lof } = party(store);
    const storeId = store.getState().activeStoreId;
    const workerKey = copyWorkerKey(store.getState());
    const storage = memoryStorage();
    const key = copyStorageKey("megan", storeId);
    const quotes = "\"".repeat(500);
    const copy = {
      ...copiedFrom({
        id: "x", date: friday, time: "09:00", minutes: 60, customerId: customer.id, vehicleId: vehicle.id,
        advisorId: "megan", techId: "elena", concern: quotes, lines: [],
        vin: vehicle.vin, laborOpIds: [lof.id], lane: "drop", status: "scheduled", orderId: null,
      }),
      lines: Array.from({ length: 20 }, () => ({ id: "", code: "A", concern: quotes, laborOpId: "o".repeat(64), hours: 24 })),
    };
    const packed = JSON.stringify({ workingAsId: "megan", storeId, workerKey, copy: allowCopiedAppointment(copy) });
    assert.ok(packed.length > copyLimit());
    const saved = saveCopiedVisit(storage, { workingAsId: "megan", storeId, workerKey, copy });
    assert.deepEqual(saved, { ok: false, error: "That copy is too long to keep." });
    assert.equal(storage.getItem(key), null);
  });

  it("keeps a 500-character concern in full and refuses a longer one without replacing the previous copy", () => {
    const store = shop();
    const { customer, vehicle, lof } = party(store);
    const storeId = store.getState().activeStoreId;
    const workerKey = copyWorkerKey(store.getState());
    const storage = memoryStorage();
    const key = copyStorageKey("megan", storeId);
    const full = "C".repeat(500);
    const base = copiedFrom({
      id: "x", date: friday, time: "09:00", minutes: 60, customerId: customer.id, vehicleId: vehicle.id,
      advisorId: "megan", techId: "elena", concern: "Oil", lines: [{ id: "a", code: "A", concern: "Oil", laborOpId: lof.id, hours: 1 }],
      vin: vehicle.vin, laborOpIds: [lof.id], lane: "drop", status: "scheduled", orderId: null,
    });
    const kept = saveCopiedVisit(storage, { workingAsId: "megan", storeId, workerKey, copy: { ...base, concern: full } });
    assert.equal(kept.ok, true);
    const stored = storage.getItem(key) ?? "";
    assert.equal(JSON.parse(stored).copy.concern, full);
    assert.equal(JSON.parse(stored).copy.concern.length, 500);
    const refused = saveCopiedVisit(storage, { workingAsId: "megan", storeId, workerKey, copy: { ...base, concern: "D".repeat(828) } });
    assert.deepEqual(refused, { ok: false, error: "That copy is too long to keep." });
    assert.equal(JSON.parse(storage.getItem(key) ?? "").copy.concern, full);
    const lineRefused = saveCopiedVisit(storage, {
      workingAsId: "megan", storeId, workerKey,
      copy: { ...base, lines: [{ id: "", code: "A", concern: "E".repeat(501), laborOpId: lof.id, hours: 1 }] },
    });
    assert.deepEqual(lineRefused, { ok: false, error: "That copy is too long to keep." });
    assert.equal(JSON.parse(storage.getItem(key) ?? "").copy.concern, full);
  });
});

describe("round 34 added lines and capacity", () => {
  it("leaves the visit at 90 while an added LOF line has no concern, then saves 120 once the concern is filled", () => {
    const store = shop("alicia");
    const state = store.getState();
    const visit = state.appointments.find((row) => row.id === "a9");
    const lof = state.laborOps.find((op) => op.opcode === "LOF");
    assert.ok(visit && lof);
    const before = store.getState().appointments.length;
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
    assert.equal(host.querySelector<HTMLInputElement>("[aria-label='Hours for line A']")?.value, "1.5");
    assert.equal(host.querySelector<HTMLSelectElement>("[aria-label='Visit length']")?.value, "90");
    const add = [...host.querySelectorAll("button")].find((button) => button.textContent === "Add line");
    flushSync(() => add?.click());
    const op = host.querySelector<HTMLSelectElement>("[aria-label='Labor op for line B']");
    assert.ok(op);
    flushSync(() => {
      op.value = lof.id;
      op.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const hours = host.querySelector<HTMLInputElement>("[aria-label='Hours for line B']");
    assert.ok(hours);
    flushSync(() => setInput(hours, "0.5"));
    for (const width of [390, 820, 1280]) {
      host.style.width = `${width}px`;
      assert.equal(host.querySelector<HTMLSelectElement>("[aria-label='Visit length']")?.value, "90", `${width}`);
    }
    flushSync(() => host.querySelector("form")?.requestSubmit());
    assert.match(host.querySelector("[role='alert']")?.textContent ?? "", /Add a concern for this labor op/);
    assert.equal(store.getState().appointments.find((row) => row.id === "a9")?.minutes, 90);
    assert.equal(store.getState().appointments.length, before);
    let lineB: HTMLElement | null = host.querySelector("[aria-label='Labor op for line B']")?.parentElement ?? null;
    while (lineB && !lineB.querySelector("[aria-label='Hours for line B']")) lineB = lineB.parentElement;
    const concern = lineB?.querySelector<HTMLInputElement>("input:not([type='number'])");
    assert.ok(concern);
    flushSync(() => setInput(concern, "Rotate"));
    assert.equal(host.querySelector<HTMLSelectElement>("[aria-label='Visit length']")?.value, "120");
    flushSync(() => host.querySelector("form")?.requestSubmit());
    assert.equal(store.getState().appointments.find((row) => row.id === "a9")?.minutes, 120);
    assert.equal(store.getState().appointments.length, before);
    flushSync(() => root.unmount());
    host.remove();
  });

  it("judges minutes plus the visit's existing labor ops as a length change", () => {
    const store = shop("derek");
    const { customer, vehicle, lof } = party(store);
    const other = store.getState().customers.find((row) => row.id !== customer.id);
    const otherVehicle = store.getState().vehicles.find((row) => row.customerId === other?.id);
    assert.ok(other && otherVehicle);
    const fill = store.getState().saveAdvisorAppointment({
      date: friday, time: "08:00", minutes: 480, customerId: customer.id, vehicleId: vehicle.id,
      advisorId: "derek", techId: "marcus", concern: "Fill", lines: [{ id: "f", code: "A", concern: "Fill", laborOpId: lof.id, hours: 8 }],
      vin: vehicle.vin, laborOpIds: [lof.id], lane: "drop", status: "scheduled",
    });
    const short = store.getState().saveAdvisorAppointment({
      date: friday, time: "07:30", minutes: 60, customerId: other.id, vehicleId: otherVehicle.id,
      advisorId: "megan", techId: "marcus", concern: "Oil", lines: [{ id: "s", code: "A", concern: "Oil", laborOpId: lof.id, hours: 1 }],
      vin: otherVehicle.vin, laborOpIds: [lof.id], lane: "drop", status: "scheduled",
    });
    assert.equal(fill.ok && short.ok, true, fill.error ?? short.error ?? "");
    const row = store.getState().appointments.find((item) => item.id === short.appointmentId);
    assert.ok(row && row.laborOpIds.length > 0);
    const before = store.getState().overrides.length;
    const asked = store.getState().updateAppointment(short.appointmentId, { minutes: 300, laborOpIds: [...row.laborOpIds] });
    assert.equal(asked.ok, false);
    assert.equal(asked.needsOverride, true, JSON.stringify(asked));
    assert.equal(store.getState().appointments.find((item) => item.id === short.appointmentId)?.minutes, 60);
    assert.equal(store.getState().overrides.length, before);
    const kept = store.getState().updateAppointment(short.appointmentId, { minutes: 300, laborOpIds: [...row.laborOpIds] }, undefined, false, true);
    assert.equal(kept.ok, true, kept.error ?? "");
    assert.equal(store.getState().appointments.find((item) => item.id === short.appointmentId)?.minutes, 300);
    assert.equal(store.getState().overrides.filter((item) => item.appointmentId === short.appointmentId && item.reason === "tech-hours").length, 1);
  });

  it("counts a confirmed calendar block that is longer than the line hours", () => {
    const store = shop("derek");
    const { customer, vehicle, lof } = party(store);
    const other = store.getState().customers.find((row) => row.id !== customer.id);
    const otherVehicle = store.getState().vehicles.find((row) => row.customerId === other?.id);
    assert.ok(other && otherVehicle);
    const booked = store.getState().saveAdvisorAppointment({
      date: friday, time: "08:00", minutes: 60, customerId: customer.id, vehicleId: vehicle.id,
      advisorId: "derek", techId: "marcus", concern: "Oil", lines: [{ id: "a", code: "A", concern: "Oil", laborOpId: lof.id, hours: 1 }],
      vin: vehicle.vin, laborOpIds: [lof.id], lane: "drop", status: "scheduled",
    });
    assert.equal(booked.ok, true, booked.error ?? "");
    const lengthened = store.getState().updateAppointment(booked.appointmentId, { minutes: 630 }, "Customer stayed late", false, true);
    assert.equal(lengthened.ok, true, lengthened.error ?? JSON.stringify(lengthened));
    const saved = store.getState().appointments.find((row) => row.id === booked.appointmentId);
    assert.equal(saved?.minutes, 630);
    assert.equal(saved?.lines[0]?.hours, 1);
    const next = store.getState().saveAdvisorAppointment({
      date: friday, time: "07:30", minutes: 30, customerId: other.id, vehicleId: otherVehicle.id,
      advisorId: "megan", techId: "marcus", concern: "Quick", lines: [{ id: "b", code: "A", concern: "Quick", laborOpId: lof.id, hours: 0.5 }],
      vin: otherVehicle.vin, laborOpIds: [lof.id], lane: "drop", status: "scheduled",
    });
    assert.equal(next.ok, true, next.error ?? "");
    assert.match(next.warning ?? "", /would have/);
  });
});

describe("round 34 the past-close hint", () => {
  it("states the 8-character and 3-letter rule when a reason is refused", () => {
    assert.match(PAST_CLOSE_REASON, /at least 8 characters/);
    assert.match(PAST_CLOSE_REASON, /at least 3 letters/);
    assert.equal(realCloseReason("yes....."), "yes.....");
    assert.equal(realCloseReason("Tow truck"), "Tow truck");
    const store = shop("derek");
    const { customer, vehicle, lof } = party(store);
    const booked = store.getState().saveAdvisorAppointment({
      date: friday, time: "16:00", minutes: 60, customerId: customer.id, vehicleId: vehicle.id,
      advisorId: "derek", techId: "elena", concern: "Late", lines: [{ id: "a", code: "A", concern: "Late", laborOpId: lof.id, hours: 1 }],
      vin: vehicle.vin, laborOpIds: [lof.id], lane: "drop", status: "scheduled",
    });
    assert.equal(booked.ok, true, booked.error ?? "");
    const shy = store.getState().updateAppointment(booked.appointmentId, { time: "17:00" }, "yes");
    assert.equal(shy.ok, false);
    assert.equal(shy.error, PAST_CLOSE_REASON);
    assert.match(shy.error ?? "", /8 characters/);
    assert.match(shy.error ?? "", /3 letters/);
    assert.equal(store.getState().appointments.find((row) => row.id === booked.appointmentId)?.time, "16:00");
  });
});
