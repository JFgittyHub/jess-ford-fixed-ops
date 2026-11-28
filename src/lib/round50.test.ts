import "./test-dom.ts";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { AppointmentFields } from "../routes/schedule.tsx";
import { realCloseReason, PAST_CLOSE_REASON } from "./capacity.ts";
import { pinClock, resetClock } from "./clock.ts";
import { copyLimit, copyStorageKey, readCopiedVisit, saveCopiedVisit } from "./copied-visit.ts";
import { copiedFrom, copyWorkerKey, useDeskCopy } from "./paste-appointment.ts";
import type { ShopStorage } from "./shop-storage.ts";
import { createShopStore, useShop } from "./store.ts";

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

describe("round 33 length checks", () => {
  it("judges a minutes change on a visit that already has labor ops, and writes nothing without confirm", () => {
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
    const asked = store.getState().updateAppointment(short.appointmentId, { minutes: 300 });
    assert.equal(asked.ok, false);
    assert.equal(asked.needsOverride, true, JSON.stringify(asked));
    assert.equal(store.getState().appointments.find((item) => item.id === short.appointmentId)?.minutes, 60);
    assert.equal(store.getState().overrides.length, before);
    const kept = store.getState().updateAppointment(short.appointmentId, { minutes: 300 }, undefined, false, true);
    assert.equal(kept.ok, true, kept.error ?? "");
    assert.equal(store.getState().appointments.find((item) => item.id === short.appointmentId)?.minutes, 300);
    assert.equal(store.getState().overrides.filter((item) => item.appointmentId === short.appointmentId && item.reason === "tech-hours").length, 1);
  });

  it("shows 90 minutes for a blank-concern LOF 0.5 on a 90-minute visit", () => {
    const store = shop("alicia");
    const state = store.getState();
    const visit = state.appointments.find((row) => row.id === "a9");
    const lof = state.laborOps.find((op) => op.opcode === "LOF");
    assert.ok(visit && lof);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    flushSync(() => {
      root.render(createElement(AppointmentFields, {
        initial: {
          ...visit,
          concern: "",
          lines: [{ id: "a", code: "A", concern: "", laborOpId: lof.id, hours: 0.5 }],
          laborOpIds: [lof.id],
          lengthOverrideMinutes: null,
        },
        customers: state.customers, vehicles: state.vehicles, advisors: state.advisors, techs: state.techs,
        laborOps: state.laborOps, transports: state.settings.scheduling.transportOptions,
        submitLabel: "Save changes", scheduling: state.settings.scheduling, onSubmit: () => null,
      }));
    });
    assert.equal(host.querySelector<HTMLInputElement>("[aria-label='Hours for line A']")?.value, "0.5");
    assert.equal(host.querySelector<HTMLSelectElement>("[aria-label='Visit length']")?.value, "90");
    flushSync(() => root.unmount());
    host.remove();
  });
});

describe("round 33 reasons, copies, and sign-in", () => {
  it("refuses a dotted reason and a bare yes, and collapses extra spaces", () => {
    assert.equal(realCloseReason("yes"), null);
    assert.equal(realCloseReason("........"), null);
    assert.equal(realCloseReason("   Tow   truck  "), "Tow truck");
    const store = shop("derek");
    const { customer, vehicle, lof } = party(store);
    const booked = store.getState().saveAdvisorAppointment({
      date: friday, time: "16:00", minutes: 60, customerId: customer.id, vehicleId: vehicle.id,
      advisorId: "derek", techId: "elena", concern: "Late", lines: [{ id: "a", code: "A", concern: "Late", laborOpId: lof.id, hours: 1 }],
      vin: vehicle.vin, laborOpIds: [lof.id], lane: "drop", status: "scheduled",
    });
    assert.equal(booked.ok, true, booked.error ?? "");
    const dots = store.getState().updateAppointment(booked.appointmentId, { time: "17:00" }, "........");
    assert.equal(dots.ok, false);
    assert.equal(dots.error, PAST_CLOSE_REASON);
    assert.equal(store.getState().appointments.find((row) => row.id === booked.appointmentId)?.time, "16:00");
    const spaced = store.getState().updateAppointment(booked.appointmentId, { time: "17:00" }, "   Tow   truck  ");
    assert.equal(spaced.ok, true, spaced.error ?? "");
    assert.equal(store.getState().overrides.find((row) => row.id === spaced.overrideId)?.note, "Tow truck");
  });

  it("stores a quoted copy or says it is too long, and drops an oversized record", () => {
    const store = shop();
    const { customer, vehicle, lof } = party(store);
    const copy = copiedFrom({
      id: "x", date: friday, time: "09:00", minutes: 60, customerId: customer.id, vehicleId: vehicle.id,
      advisorId: "megan", techId: "elena", concern: "Oil", lines: [{ id: "a", code: "A", concern: "Oil", laborOpId: lof.id, hours: 1 }],
      vin: vehicle.vin, laborOpIds: [lof.id], lane: "drop", status: "scheduled", orderId: null,
    });
    const workerKey = copyWorkerKey(store.getState());
    const key = copyStorageKey("megan", store.getState().activeStoreId);
    const noisy = saveCopiedVisit(localStorage, {
      workingAsId: "megan",
      storeId: store.getState().activeStoreId,
      workerKey,
      copy: { ...copy, concern: `${"\"é".repeat(250)}` },
    });
    if (!noisy.ok) {
      assert.match(noisy.error, /too long to keep/);
      assert.equal(localStorage.getItem(key)?.includes("\"é") ?? false, false);
    } else {
      assert.match(localStorage.getItem(key) ?? "", new RegExp(customer.id));
    }
    const huge = JSON.stringify({
      workingAsId: "megan",
      storeId: store.getState().activeStoreId,
      workerKey,
      copy,
      extra: "x".repeat(copyLimit()),
    });
    assert.ok(huge.length > copyLimit());
    localStorage.setItem(key, huge);
    assert.equal(readCopiedVisit(localStorage, "megan", store.getState().activeStoreId, workerKey), null);
    assert.equal(localStorage.getItem(key), null);
  });

  it("clears the in-memory Working as and the copy when sign-in drops the desk", () => {
    useShop.getState().setWorkingAs("megan");
    const row = useShop.getState().appointments.find((item) => item.advisorId === "megan");
    assert.ok(row);
    const storeId = useShop.getState().activeStoreId;
    saveCopiedVisit(localStorage, { workingAsId: "megan", storeId, workerKey: copyWorkerKey(useShop.getState()), copy: copiedFrom(row) });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    function Probe() {
      const workingAsId = useShop((state) => state.workingAsId);
      const activeStore = useShop((state) => state.activeStoreId);
      const copy = useDeskCopy(
        workingAsId,
        activeStore,
        copyWorkerKey(useShop.getState()),
        () => "",
        (id) => useShop.getState().customers.find((item) => item.id === id)?.name ?? "",
      );
      return createElement("p", null, copy.name || "none");
    }
    flushSync(() => root.render(createElement(Probe)));
    assert.notEqual(host.textContent, "none");
    flushSync(() => { useShop.getState().clearWorkingIdentity(); });
    assert.equal(useShop.getState().workingAsId, "");
    assert.equal(host.textContent, "none");
    flushSync(() => root.unmount());
    host.remove();
  });
});

describe("round 33 advisor overlap", () => {
  it("asks before a form edit that only changes the advisor onto an overlap", () => {
    const store = shop();
    const state = store.getState();
    const { customer, vehicle, lof } = party(store);
    const other = state.customers.find((row) => row.id !== customer.id);
    const otherVehicle = state.vehicles.find((row) => row.customerId === other?.id);
    assert.ok(other && otherVehicle);
    const mine = store.getState().saveAdvisorAppointment({
      date: friday, time: "09:00", minutes: 60, customerId: customer.id, vehicleId: vehicle.id,
      advisorId: "megan", techId: "elena", concern: "Oil", lines: [{ id: "a", code: "A", concern: "Oil", laborOpId: lof.id, hours: 1 }],
      vin: vehicle.vin, laborOpIds: [lof.id], lane: "drop", status: "scheduled",
    });
    const theirs = store.getState().saveAdvisorAppointment({
      date: friday, time: "09:00", minutes: 60, customerId: other.id, vehicleId: otherVehicle.id,
      advisorId: "derek", techId: "marcus", concern: "Rotate", lines: [{ id: "b", code: "A", concern: "Rotate", laborOpId: lof.id, hours: 1 }],
      vin: otherVehicle.vin, laborOpIds: [lof.id], lane: "drop", status: "scheduled",
    });
    assert.equal(mine.ok && theirs.ok, true, mine.error ?? theirs.error ?? "");
    const current = store.getState().appointments.find((row) => row.id === theirs.appointmentId);
    assert.ok(current);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    flushSync(() => {
      root.render(createElement(AppointmentFields, {
        initial: current,
        customers: state.customers, vehicles: state.vehicles, advisors: state.advisors, techs: state.techs,
        laborOps: state.laborOps, transports: state.settings.scheduling.transportOptions,
        submitLabel: "Save changes", scheduling: state.settings.scheduling,
        onSubmit: (value, _transfer, _reason, _close, confirmDouble, confirmOverride) => {
          const result = store.getState().saveAdvisorAppointment(value, current.id, undefined, undefined, undefined, confirmDouble === true, confirmOverride === true);
          if (!result.ok && result.needsDoubleBook) return { error: null, needsDoubleBook: true, warning: result.warning ?? null };
          return result.ok ? null : result.error;
        },
      }));
    });
    const advisor = host.querySelector<HTMLSelectElement>("[aria-label='Advisor']");
    assert.ok(advisor);
    flushSync(() => {
      advisor.value = "megan";
      advisor.dispatchEvent(new Event("change", { bubbles: true }));
    });
    flushSync(() => host.querySelector("form")?.requestSubmit());
    assert.ok(host.querySelector("[data-double-book]"));
    const leave = [...host.querySelectorAll("button")].find((button) => button.textContent === "Leave it");
    flushSync(() => leave?.click());
    assert.equal(store.getState().appointments.find((row) => row.id === current.id)?.advisorId, "derek");
    assert.equal(store.getState().overrides.filter((row) => row.reason === "double-book").length, 0);
    flushSync(() => host.querySelector("form")?.requestSubmit());
    const keep = [...host.querySelectorAll("button")].find((button) => button.textContent === "Keep both");
    flushSync(() => keep?.click());
    assert.equal(store.getState().appointments.find((row) => row.id === current.id)?.advisorId, "megan");
    assert.equal(store.getState().overrides.filter((row) => row.appointmentId === current.id && row.reason === "double-book").length, 1);
    flushSync(() => root.unmount());
    host.remove();
  });
});
