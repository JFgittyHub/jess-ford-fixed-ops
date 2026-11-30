import "./test-dom.ts";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { pinClock, resetClock } from "./clock.ts";
import { copyStorageKey, saveCopiedVisit } from "./copied-visit.ts";
import { cleanFreeText } from "./online-request.ts";
import { commitPaste, copiedFrom, copyWorkerKey } from "./paste-appointment.ts";
import type { ShopStorage } from "./shop-storage.ts";
import { createShopStore } from "./store.ts";
import type { Appointment } from "./types.ts";
import { fullVin } from "./vin.ts";

afterEach(() => resetClock());

const when = "2026-11-16T20:00:00.000Z";
const friday = "2026-11-20";
const TOO_LONG = "Keep each concern to 500 characters.";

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

function visitInput(store: ReturnType<typeof shop>, concern: string): Omit<Appointment, "id" | "orderId"> {
  const { customer, vehicle, lof } = party(store);
  return {
    date: friday, time: "09:00", minutes: 60, customerId: customer.id, vehicleId: vehicle.id,
    advisorId: "megan", techId: "elena", concern, vin: vehicle.vin, laborOpIds: [lof.id], lane: "drop", status: "scheduled",
    lines: [{ id: "a", code: "A", concern, laborOpId: lof.id, hours: 1 }],
  };
}

describe("round 36 a concern over 500 is refused", () => {
  it("refuses 501 characters on every write path, keeps exactly 500, and refuses text that grows under NFC", () => {
    const store = shop();
    const { customer, vehicle, lof } = party(store);
    const over = "D".repeat(501);
    const exact = "C".repeat(500);
    const before = store.getState().appointments.length;
    const { status: _status, ...addable } = visitInput(store, over);
    const added = store.getState().addAppointment(addable);
    assert.equal(added, TOO_LONG);
    assert.equal(store.getState().appointments.length, before);
    const { status: _again, ...bareInput } = visitInput(store, over);
    const bare = store.getState().addAppointment({ ...bareInput, lines: [], concern: over });
    assert.equal(bare, TOO_LONG);
    assert.equal(store.getState().appointments.length, before);
    const created = store.getState().saveAdvisorAppointment(visitInput(store, over));
    assert.equal(created.ok, false);
    assert.equal(created.error, TOO_LONG);
    assert.equal(store.getState().appointments.length, before);
    const kept = store.getState().saveAdvisorAppointment(visitInput(store, exact));
    assert.equal(kept.ok, true, kept.error ?? "");
    const row = store.getState().appointments.find((item) => item.id === kept.appointmentId);
    assert.equal(row?.lines[0]?.concern, exact);
    assert.equal(row?.lines[0]?.concern.length, 500);
    const edited = store.getState().saveAdvisorAppointment({ ...visitInput(store, over), lines: [{ id: "a", code: "A", concern: over, laborOpId: lof.id, hours: 1 }] }, kept.appointmentId);
    assert.equal(edited.ok, false);
    assert.equal(edited.error, TOO_LONG);
    assert.equal(store.getState().appointments.find((item) => item.id === kept.appointmentId)?.lines[0]?.concern, exact);
    const lineEdit = store.getState().updateAppointment(kept.appointmentId, { lines: [{ id: "a", code: "A", concern: over, laborOpId: lof.id, hours: 1 }] });
    assert.equal(lineEdit.ok, false);
    assert.equal(lineEdit.error, TOO_LONG);
    assert.equal(store.getState().appointments.find((item) => item.id === kept.appointmentId)?.lines[0]?.concern, exact);
    const concernOnly = store.getState().updateAppointment(kept.appointmentId, { concern: over });
    assert.equal(concernOnly.ok, false);
    assert.equal(concernOnly.error, TOO_LONG);
    assert.equal(store.getState().appointments.find((item) => item.id === kept.appointmentId)?.lines[0]?.concern, exact);
    const fresh = store.getState().customers.length;
    const newbie = store.getState().saveNewCustomerAppointment({
      name: "Rita Gomez", phone: "5095550191", email: "", year: 2021, make: "Ford", model: "Escape",
      vin: fullVin({ prefix: "1FTAB12C", year: 2021, plant: "G", serial: 5301 }), plate: "RITA53",
      date: friday, time: "11:00", minutes: 60, advisorId: "megan", techId: "elena", lane: "drop",
      concern: over, lines: [{ id: "n", code: "A", concern: over, laborOpId: lof.id, hours: 1 }], laborOpIds: [lof.id],
    });
    assert.equal(newbie.ok, false);
    assert.equal(newbie.error, TOO_LONG);
    assert.equal(store.getState().customers.length, fresh);
    assert.equal(store.getState().appointments.find((item) => item.id === kept.appointmentId)?.lines[0]?.concern, exact);
    const visits = store.getState().appointments.length;
    const pasted = commitPaste(store, {
      ...visitInput(store, over),
      date: friday,
      time: "14:00",
      techId: "marcus",
    });
    assert.equal(pasted.ok, false);
    assert.equal(pasted.error, TOO_LONG);
    assert.equal(store.getState().appointments.length, visits);
    const expanded = "\u0958".repeat(260);
    assert.equal(expanded.length, 260);
    assert.ok(cleanFreeText(expanded).trim().length > 500);
    const nfc = store.getState().updateAppointment(kept.appointmentId, { lines: [{ id: "a", code: "A", concern: expanded, laborOpId: lof.id, hours: 1 }] });
    assert.equal(nfc.ok, false);
    assert.equal(nfc.error, TOO_LONG);
    assert.equal(store.getState().appointments.find((item) => item.id === kept.appointmentId)?.lines[0]?.concern, exact);
    void customer;
    void vehicle;
  });
});

describe("round 36 a copy keeps the whole concern", () => {
  it("stores the full summary from a saved 500-character line and from three 200-character lines", () => {
    const store = shop();
    const { customer } = party(store);
    const state = store.getState();
    const storage = memoryStorage();
    const key = copyStorageKey("megan", state.activeStoreId);
    const workerKey = copyWorkerKey(state);
    const full = "C".repeat(500);
    const saved = store.getState().saveAdvisorAppointment(visitInput(store, full));
    assert.equal(saved.ok, true, saved.error ?? "");
    const row = store.getState().appointments.find((item) => item.id === saved.appointmentId);
    assert.ok(row);
    assert.ok(row.concern.length > 500);
    const copied = saveCopiedVisit(storage, { workingAsId: "megan", storeId: state.activeStoreId, workerKey, copy: copiedFrom(row) });
    assert.deepEqual(copied, { ok: true });
    const stored = JSON.parse(storage.getItem(key) ?? "");
    assert.equal(stored.copy.concern, row.concern);
    assert.equal(stored.copy.lines[0].concern, full);
    const ops = store.getState().laborOps.slice(0, 3);
    const lines = ops.map((op, index) => ({ id: `m${index}`, code: String.fromCharCode(65 + index), concern: `${index}`.repeat(200), laborOpId: op.id, hours: 0.5 }));
    const other = store.getState().customers.find((item) => item.id !== customer.id);
    const otherVehicle = store.getState().vehicles.find((item) => item.customerId === other?.id);
    assert.ok(other && otherVehicle);
    const many = store.getState().saveAdvisorAppointment({
      date: friday, time: "10:00", minutes: 90, customerId: other.id, vehicleId: otherVehicle.id,
      advisorId: "megan", techId: "marcus", concern: lines.map((line) => line.concern).join(" "),
      lines, vin: otherVehicle.vin, laborOpIds: ops.map((op) => op.id), lane: "drop", status: "scheduled",
    });
    assert.equal(many.ok, true, many.error ?? "");
    const manyRow = store.getState().appointments.find((item) => item.id === many.appointmentId);
    assert.ok(manyRow);
    assert.ok(manyRow.concern.length > 500);
    const manyCopied = saveCopiedVisit(storage, { workingAsId: "megan", storeId: state.activeStoreId, workerKey, copy: copiedFrom(manyRow) });
    assert.deepEqual(manyCopied, { ok: true });
    const manyStored = JSON.parse(storage.getItem(key) ?? "");
    assert.equal(manyStored.copy.concern, manyRow.concern);
    assert.deepEqual(manyStored.copy.lines.map((line: { concern: string }) => line.concern), lines.map((line) => line.concern));
    const refused = saveCopiedVisit(storage, { workingAsId: "megan", storeId: state.activeStoreId, workerKey, copy: copiedFrom({ ...row, lines: [{ ...row.lines[0], concern: "E".repeat(501) }] }) });
    assert.deepEqual(refused, { ok: false, error: "That copy is too long to keep." });
    assert.equal(JSON.parse(storage.getItem(key) ?? "").copy.concern, manyRow.concern);
    const bare = saveCopiedVisit(storage, { workingAsId: "megan", storeId: state.activeStoreId, workerKey, copy: copiedFrom({ ...row, lines: [], laborOpIds: [], concern: "Q".repeat(501) }) });
    assert.deepEqual(bare, { ok: false, error: "That copy is too long to keep." });
    assert.equal(JSON.parse(storage.getItem(key) ?? "").copy.concern, manyRow.concern);
  });
});

describe("round 36 an hours-less move is judged from the calendar", () => {
  it("asks before a same-length move or a time-only edit of seed a9 onto a 9 hour day", () => {
    const store = shop("derek");
    const visit = store.getState().appointments.find((row) => row.id === "a9");
    const { customer, vehicle, lof } = party(store);
    assert.ok(visit);
    assert.equal(visit.lines.every((line) => line.hours === undefined), true);
    const filler = store.getState().saveAdvisorAppointment({
      date: friday, time: "08:00", minutes: 540, customerId: customer.id, vehicleId: vehicle.id,
      advisorId: "megan", techId: visit.techId, concern: "Fill the day",
      lines: [{ id: "f", code: "A", concern: "Fill the day", laborOpId: lof.id, hours: 9 }],
      vin: vehicle.vin, laborOpIds: [lof.id], lane: "drop", status: "scheduled",
    });
    assert.equal(filler.ok, true, filler.error ?? "");
    const moved = store.getState().moveAppointment(visit.id, { date: friday, time: "07:30" });
    assert.equal(moved.ok, false);
    assert.equal(moved.needsOverride, true, JSON.stringify(moved));
    assert.match(moved.warning ?? "", /would have|overload/);
    assert.equal(store.getState().appointments.find((row) => row.id === "a9")?.date, visit.date);
    assert.equal(store.getState().appointments.find((row) => row.id === "a9")?.minutes, visit.minutes);
    assert.equal(store.getState().appointments.find((row) => row.id === "a9")?.lengthOverrideMinutes ?? null, null);
    const edited = store.getState().updateAppointment(visit.id, { date: friday, time: "07:30" });
    assert.equal(edited.ok, false);
    assert.equal(edited.needsOverride, true, JSON.stringify(edited));
    assert.equal(store.getState().appointments.find((row) => row.id === "a9")?.time, visit.time);
  });
});
