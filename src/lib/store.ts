import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { advisorBookingNote, assessAppointment, overrideReason, overrideReasonLabel, pastCloseMessage, realCloseReason, staffBlockMessage, visitLengthError, visitRunsPastClose, visitTimeError, PAST_CLOSE_REASON, type CapacityResult } from "./capacity";
import { clearCopiedVisits } from "./copied-visit";
import { clearTabWorker, writeTabWorker } from "./tab-worker";
import { blockAfterLineEdit, blockMinutes, linesThatSetLength, minutesFromLineHours, roundLaborHours, snapBlockMinutes, storedLaborLines } from "./labor-lines";
import { bookingConcernError, vehicleBookingError } from "./booking";
import { ARRIVED_CANCEL_CONFIRM, CANCEL_NOTE_MAX, CANCELLED_LOCKED, cancelInputError, deskActor, displayRecordedWhen, mayCancelAppointment, mayCloseRepairOrder, normalizeCancelHistory, repairOrderCancelBlock, repairOrderReinstateBlock } from "./cancel";
import { now } from "./clock";
import { cleanFreeText, dedupeKey, makeOnlineCode, phoneKey, submitOnlineRequest, type OnlineRequestInput } from "./online-request";
import { appointmentMinutes as laborAppointmentMinutes, decisionNotice, planApproval, reminderMethod, reminderNotice, tomorrowIso } from "./notices";
import { addDays, clockTime, formatVisit, lengthLabel, money2, snapHalfHour, bayFromStatus, DEFAULT_FEES, DEFAULT_TAX_RATE, localStamp, today } from "./format";
import { concernFromJobs, concernFromLines, jobLine, lineLetter, nextLineCode, type JobLine } from "./jobs";
import { blankWa, normalizeWa, type ExtraAuth, type WaRecord } from "./wa";
import { blankSheet, demoSheet, type MpiPoint } from "./mpi";
import { defaultPayTypes } from "./pay";
import { laborCatalog, createEmptyShop, createSeed, ADVISOR_NUMBERS, TECH_NUMBERS } from "./seed";
import { addClosedDate, addOnlineService, addTransportOption, laneLabel, normalizeLane, normalizeScheduling, patchBookingWindow, patchDayHours, removeClosedDate, removeOnlineService, removeTransportOption, renameTransportOption, updateOnlineService } from "./scheduling";
import { fullVin, isFullVin, normalizeVin, vinCheckWarning, vinEntryError, vinScheduleError } from "./vin";
import { isDemoMode } from "./demo";
import { browserLocalStorage, SHOP_STORAGE_KEY, shopPersistStorage, type ShopStorage } from "./shop-storage";
import { formatVisitDate, lastVisitHint, lastVisitMileage, mileageFloorMessage, mileageInOverrideText, mileageOutGapMessage, mileageOutOverrideText, openedInstant, preparedReason } from "./mileage";
import { earliestVisitStart, firstOwnership, mergeVinDuplicates, transferOwnership, transferReason } from "./ownership";
import { RO_CREATE_REFUSAL, RO_WRITE_REFUSAL, roCreationEnabled, roWritesEnabled } from "./ro-flags";
import { sectionLockEnabled } from "./section-lock";
import { tenDigitPhone } from "./desk-customers";
import { inRange, MONEY_MAX, HOURS_MAX, QTY_MAX, asText, phoneDigits, NAME_MAX, TEXT_MAX, REASON_MAX } from "./range";
import { applyPartStock, bookRepairOrder, closeRepairOrder, closeRepairOrderWithNoWork, diagnosisOnRecord, linkLaborAndParts, mileageOverrideAllows, noWorkCloseError, unbookRepairOrder } from "./ro";
import { closedRecord, orderMoney, vehicleTitle } from "./metrics";
import type { Advisor, Appointment, AppointmentCancel, BookingWindow, Campaign, CancelReason, ClosedRecord, CloseSnapshot, Customer, DatedAuthorization, DayHours, ExpenseTxn, FeeLine, LaborLine, LaborOp, OnlineService, OverrideReason, OverrideRecord, OwnershipChange, PartLine, PartSku, PayKind, RepairOrder, RequestAction, RoCloseType, RoHistoryEntry, RoPayment, RoStatus, RoleChange, ServiceManager, SettingsChange, ShopData, StoreId, Tech, TechBoard, Vehicle, WeekdayIndex } from "./types";

/** Desk save already judged capacity and will record the override. A direct add does not carry this token. */
const AUDITED_ADD = Symbol("audited-add");

export interface NewOrderInput {
  customerId: string;
  vehicleId: string;
  advisorId: string;
  lines: { concern: string }[];
  mileage: number;
  mileageOut?: number | null;
  /** Service manager only. Lets mileage in sit below the last visit. */
  mileageReason?: string;
  promiseTime: string;
  labor?: Omit<LaborLine, "id">[];
}

export interface NewCustomerInput {
  name: string;
  phone: string;
  year: number;
  model: string;
  make?: string;
  /** Full 17-character VIN. Outside demo mode nothing is generated when this is blank. */
  vin?: string;
  mobile?: string;
  email?: string;
  /** Required when the VIN is already on file for another customer. */
  confirmTransfer?: boolean;
  /** Why the vehicle is moving to this customer. Required with confirmTransfer. */
  transferReason?: string;
}

interface ShopActions {
  focusOrderId: string | null;
  activeStoreId: StoreId;
  /** Demo user's store. Booking is refused when this is not the open store. */
  userStoreId: StoreId;
  stores: Record<StoreId, ShopData>;
  setFocus: (id: string | null) => void;
  switchStore: (id: StoreId, options?: { keepWorker?: boolean }) => void;
  updateSettings: (patch: Partial<ShopData["settings"]>) => void;
  updateDayHours: (weekday: WeekdayIndex, patch: Partial<Pick<DayHours, "closed" | "open" | "close">>) => void;
  addClosedDate: (iso: string) => boolean;
  removeClosedDate: (iso: string) => void;
  updateBookingWindow: (patch: Partial<BookingWindow>) => void;
  addOnlineService: (input: { name: string; laborHours: number }) => boolean;
  updateOnlineService: (id: string, patch: Partial<Pick<OnlineService, "name" | "laborHours">>) => boolean;
  removeOnlineService: (id: string) => void;
  addTransportOption: (name: string) => boolean;
  renameTransportOption: (id: string, name: string) => boolean;
  removeTransportOption: (id: string) => boolean;
  addTech: (input: Pick<Tech, "number" | "name" | "skill" | "payStyle" | "flagRate" | "hourlyRate" | "board">) => boolean;
  updateTech: (id: string, patch: Partial<Pick<Tech, "number" | "name" | "skill" | "payStyle" | "flagRate" | "hourlyRate" | "board">>) => boolean;
  removeTech: (id: string) => "ok" | "used" | "appointments" | "role";
  addAdvisor: (input: Pick<Advisor, "number" | "name" | "base" | "laborPercent" | "partsPercent"> & { role?: Advisor["role"] }) => boolean;
  updateAdvisor: (id: string, patch: Partial<Pick<Advisor, "number" | "name" | "base" | "laborPercent" | "partsPercent" | "role">>) => boolean;
  removeAdvisor: (id: string) => "ok" | "used" | "role" | "last";
  /** Copies an advisor onto the service-manager roster. Does not change the advisor role. Working as is not a sign-in. */
  appointFirstServiceManager: (advisorId: string) => { ok: boolean; error: string | null };
  addServiceManager: (input: Pick<ServiceManager, "number" | "name" | "base" | "laborPercent" | "partsPercent">) => { ok: boolean; error: string | null };
  updateServiceManager: (id: string, patch: Partial<Pick<ServiceManager, "number" | "name" | "base" | "laborPercent" | "partsPercent" | "active">>) => { ok: boolean; error: string | null };
  removeServiceManager: (id: string) => { ok: boolean; error: string | null };
  updateOrder: (orderId: string, patch: Partial<Pick<RepairOrder, "concern" | "mileage" | "mileageOut" | "promiseTime" | "advisorId" | "status" | "bay">>) => void;
  updateJob: (orderId: string, jobId: string, patch: Partial<Pick<JobLine, "concern" | "cause" | "correction">>) => void;
  addJob: (orderId: string) => void;
  removeJob: (orderId: string, jobId: string) => void;
  updateWa: (orderId: string, patch: Partial<Omit<WaRecord, "extras">>) => void;
  addExtraAuth: (orderId: string, input: Omit<ExtraAuth, "id">) => void;
  /** Month close only counts Closed repair orders. It does not change a status. */
  invoiceOrder: (orderId: string) => void;
  bookOrder: (orderId: string) => void;
  unbookOrder: (orderId: string) => void;
  /** Advisor close. Booked becomes Closed only when the required fields are complete. Closing is final. */
  closeOrder: (orderId: string) => { ok: boolean; error: string | null };
  /** $0 close for an open or booked repair order with no work. The RO number stays. */
  closeOrderWithNoWork: (orderId: string, note: string) => { ok: boolean; error: string | null };
  /** Service manager only. Saves a below-last-visit mileage in and logs the reason. */
  recordMileageOverride: (orderId: string, mileage: number, reason: string) => { ok: boolean; error: string | null };
  /** Service manager only. Allows mileage out more than 10,000 above mileage in, with a logged reason. */
  recordMileageOutOverride: (orderId: string, mileageOut: number, reason: string) => { ok: boolean; error: string | null };
  /** Phone and address on an open repair order. Locked once the repair order is closed. */
  updateOpenContact: (orderId: string, patch: { phone?: string; address?: string }) => void;
  /** VIN on the open repair order's vehicle. Locked once the repair order is closed. */
  updateOpenVin: (orderId: string, vin: string, confirmTransfer?: boolean, transferReason?: string) => { ok: boolean; error: string | null; warning: string | null; needsTransfer?: boolean };
  /** Move labor or a part off a flagged line onto a real job line. Logged. */
  moveWorkToJob: (orderId: string, kind: "labor" | "part", lineId: string, jobId: string) => void;
  addLabor: (orderId: string, line: Omit<LaborLine, "id">) => void;
  updateLabor: (orderId: string, lineId: string, patch: Partial<LaborLine>) => void;
  removeLabor: (orderId: string, lineId: string) => void;
  clockIn: (techId: string, orderId: string) => { ok: boolean; error: string | null };
  clockOut: (techId: string) => { ok: boolean; error: string | null };
  /** Service manager only. Ends a flagged punch on a Closed repair order and logs who did it. */
  resolveFlaggedPunch: (logId: string, endedAt: string) => { ok: boolean; error: string | null };
  addPartLine: (orderId: string, line: Omit<PartLine, "id">) => void;
  updatePartLine: (orderId: string, lineId: string, patch: Partial<PartLine>) => void;
  removePartLine: (orderId: string, lineId: string) => void;
  addLaborOp: (op: Omit<LaborOp, "id">) => void;
  updateLaborOp: (id: string, patch: Partial<Omit<LaborOp, "id">>) => void;
  removeLaborOp: (id: string) => void;
  addPayType: (input: { name: string; rate: number; kind: PayKind }) => boolean;
  addFee: (input: { name: string; amount: number }) => boolean;
  updateFee: (id: string, patch: Partial<Pick<FeeLine, "name" | "amount" | "cap">>) => void;
  removeFee: (id: string) => void;
  updatePayType: (id: string, patch: Partial<{ name: string; rate: number; kind: PayKind }>) => void;
  removePayType: (id: string) => "ok" | "used" | "last" | "locked";
  attachInspection: (orderId: string) => void;
  setInspectionTech: (orderId: string, techId: string) => void;
  setInspectionPoint: (orderId: string, pointId: string, patch: Partial<Pick<MpiPoint, "status" | "reading" | "note">>) => void;
  createOrder: (input: NewOrderInput) => string;
  createCustomer: (input: NewCustomerInput) => { customerId: string; vehicleId: string; warning?: string | null; error?: string | null; needsTransfer?: boolean };
  /** New customer and repair order in one step. A VIN transfer is written only when the repair order is created. */
  openWalkIn: (input: NewCustomerInput & Omit<NewOrderInput, "customerId" | "vehicleId">) => { ok: boolean; orderId: string; error: string | null; warning: string | null; needsTransfer?: boolean };
  setAppointmentStatus: (id: string, status: ShopData["appointments"][number]["status"]) => { ok: boolean; error: string | null };
  moveAppointment: (id: string, patch: Partial<Pick<Appointment, "date" | "time" | "minutes" | "techId">>, confirmOverride?: boolean, closeReason?: string) => { ok: boolean; error: string | null; warning?: string | null; needsOverride?: boolean; needsCloseReason?: boolean; needsDoubleBook?: boolean; overrideId?: string | null };
  updateAppointment: (id: string, patch: Partial<Omit<Appointment, "id" | "orderId">>, closeReason?: string, confirmDoubleBook?: boolean, confirmOverride?: boolean) => { ok: boolean; error: string | null; warning?: string | null; needsCloseReason?: boolean; needsDoubleBook?: boolean; needsOverride?: boolean; overrideId?: string | null };
  addAppointment: (input: Omit<ShopData["appointments"][number], "id" | "orderId" | "status">, id?: string, closeReason?: string, audited?: symbol) => string;
  /** Advisor book or edit. Off-store staff is refused. A capacity warning still saves and records an override. */
  saveAdvisorAppointment: (input: Omit<Appointment, "id" | "orderId">, existingId?: string, confirmTransfer?: boolean, transferReason?: string, closeReason?: string, confirmDoubleBook?: boolean, confirmOverride?: boolean) => { ok: boolean; appointmentId: string; overrideId: string | null; error: string | null; warning?: string | null; needsTransfer?: boolean; needsCloseReason?: boolean; needsDoubleBook?: boolean; needsOverride?: boolean };
  saveNewCustomerAppointment: (input: NewCustomerInput & Omit<Appointment, "id" | "orderId" | "customerId" | "vehicleId" | "vin" | "status"> & { plate: string }, confirmTransfer?: boolean, transferReason?: string, closeReason?: string, confirmOverride?: boolean) => { ok: boolean; appointmentId: string; customerId: string; overrideId: string | null; error: string | null; warning?: string | null; needsTransfer?: boolean; needsCloseReason?: boolean; needsOverride?: boolean };
  cancelAppointment: (id: string, input: { reason: CancelReason; note?: string }, confirmArrived?: boolean) => { ok: boolean; error: string | null; arrivedConfirm: string | null };
  reinstateAppointment: (id: string, confirmOverride?: boolean) => { ok: boolean; overrideId: string | null; error: string | null; warning: string | null };
  setWorkingAs: (id: string) => void;
  /** Sign-in drops the in-memory person and the copied visit without waiting for a reload. */
  clearWorkingIdentity: () => void;
  issueOnlineChallenge: (customerId: string) => { ok: true; code: string; mobileLast4: string } | { ok: false; reason: "unknown" | "no-mobile" };
  addOnlineRequest: (input: OnlineRequestInput) => { ok: true; id: string } | { ok: false; reason: string; limit?: number; scope?: "contact" | "device" | "day" };
  approveOnlineRequest: (id: string, linkCustomerId?: string, confirmOverride?: boolean) => { ok: true; appointmentId: string; noticeId: string; warning: string | null } | { ok: false; reason: string; error?: string; warning?: string };
  declineOnlineRequest: (id: string) => { ok: true; noticeId: string } | { ok: false; reason: string };
  simulateDayBeforeReminders: () => { created: number };
  linkAppointment: (id: string, orderId: string) => void;
  setOnHand: (partId: string, onHand: number) => void;
  addSku: (sku: Omit<PartSku, "id">) => void;
  addExpense: (txn: Omit<ExpenseTxn, "id">) => void;
  removeExpense: (id: string) => void;
  setBudget: (id: string, monthly: number) => void;
  setOverhead: (id: string, monthly: number) => void;
  sendCampaign: (input: Omit<Campaign, "id" | "sentOn">) => void;
  resetDemo: (confirmReplace?: boolean) => void;
  clearShop: () => void;
}

export type ShopState = ShopData & ShopActions;

const OPERATIONAL_KEYS = [
  "advisors",
  "serviceManagers",
  "techs",
  "customers",
  "vehicles",
  "parts",
  "laborOps",
  "orders",
  "closedHistory",
  "timeLogs",
  "appointments",
  "expenses",
  "campaigns",
] as const satisfies readonly (keyof ShopData)[];

/** Customers, roster, tickets, or other shop work. Empty budgets and pay types do not count. */
export function shopHasOperationalData(state: ShopData): boolean {
  return OPERATIONAL_KEYS.some((key) => Array.isArray(state[key]) && state[key].length > 0);
}

/**
 * The sample month may replace an empty shop, or reload data that is already
 * the sample. A shop with real work stays put unless the caller confirms.
 */
export function sampleLoadAllowed(state: ShopData, confirmReplace = false): boolean {
  if (state.dataset === "sample") return true;
  if (!shopHasOperationalData(state)) return true;
  return confirmReplace === true;
}

function uid(prefix: string) {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
}

function actingStaff(state: ShopData): { id: string; name: string } {
  const picked = state.advisors.find((advisor) => advisor.id === state.workingAsId)
    ?? state.techs.find((tech) => tech.id === state.workingAsId);
  if (!picked) return { id: "", name: "" };
  return { id: picked.id, name: picked.name };
}

function demoVin() {
  const serial = 100000 + Math.floor(Math.random() * 899999);
  return fullVin({ prefix: "1FTAB12C", year: 2022, plant: "A", serial });
}

function pickShop(state: ShopData): ShopData {
  const shop = {} as ShopData;
  for (const key of dataKeys) {
    (shop as Record<keyof ShopData, ShopData[keyof ShopData]>)[key] = state[key];
  }
  return shop;
}

function withCustomerFields<T extends { phone?: string; mobile?: string; email?: string; noShows?: number }>(customers: T[] | undefined) {
  if (!Array.isArray(customers)) return customers;
  return customers.filter((row) => row && typeof row === "object").map((row) => ({
    ...row,
    phone: row.phone ?? "",
    mobile: typeof row.mobile === "string" ? row.mobile : "",
    email: typeof row.email === "string" ? row.email : "",
    noShows: typeof row.noShows === "number" && row.noShows > 0 ? Math.trunc(row.noShows) : 0,
  }));
}

function visitLabel(date: string, time: string) {
  return formatVisit(date, time);
}

function closedDateLabel(iso: string) {
  const [year, month, day] = iso.split("-").map(Number);
  const stamp = new Date(Date.UTC(year || 2026, (month || 1) - 1, day || 1, 12));
  return new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }).format(stamp);
}

const UPDATE_FIELDS = ["time", "date", "techId", "advisorId", "customerId", "concern", "lines", "vin", "minutes", "vehicleId", "lane", "laborOpIds", "status", "lengthOverrideMinutes"];
const MOVE_FIELDS = ["time", "date", "techId", "minutes"];
const ADD_FIELDS = ["date", "time", "minutes", "customerId", "vehicleId", "advisorId", "concern", "lines", "vin", "laborOpIds", "techId", "lane", "lengthOverrideMinutes"];

function foreignField(value: object, allowed: string[]) {
  return Object.keys(value).find((key) => !allowed.includes(key)) ?? "";
}

function realDay(iso: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const [year, month, day] = iso.split("-").map(Number);
  const stamp = new Date(Date.UTC(year, month - 1, day));
  return stamp.getUTCFullYear() === year && stamp.getUTCMonth() === month - 1 && stamp.getUTCDate() === day;
}

export function bookingDateMessage(iso: string, scheduling: { hours: { weekday: number; closed: boolean }[]; closedDates: string[] }) {
  return appointmentDateError(iso, scheduling);
}

function appointmentDateError(iso: string, scheduling: { hours: { weekday: number; closed: boolean }[]; closedDates: string[] }) {
  if (!realDay(iso)) return "That date is not a real day.";
  if (iso < today()) return "That day is already past.";
  const weekday = new Date(`${iso}T12:00:00.000Z`).getUTCDay();
  const hours = scheduling.hours.find((row) => row.weekday === weekday);
  if (!hours || hours.closed || scheduling.closedDates.includes(iso)) return "The shop is closed that day.";
  return "";
}

/** The first day from `from` that can take a booking, including today when it is open. */
export function nextOpenShopDay(from: string, scheduling: { hours: { weekday: number; closed: boolean }[]; closedDates: string[] }) {
  let cursor = realDay(from) && from >= today() ? from : today();
  for (let guard = 0; guard < 21; guard += 1) {
    if (!appointmentDateError(cursor, scheduling)) return cursor;
    cursor = addDays(cursor, 1);
  }
  return cursor;
}

const PAST_ONLY = "That visit is in the past. You can change the status only.";
const PAST_STATUS_ONLY = "On a past day you can mark showed or no-show only.";
const PAST_CANCEL = "A past visit can't be cancelled.";
const PAST_PUT_BACK = "A past visit can't be put back.";
const OWN_STORE = "Book on your own store. Each store keeps its own schedule.";

let appointmentCommitProbe: (() => void) | null = null;

/** Test hook. Throws inside the appointment commit so a VIN claim rolls back. */
export function setAppointmentCommitProbe(probe: (() => void) | null) {
  appointmentCommitProbe = probe;
}

function pastStatusAllowed(status: string) {
  return status === "arrived" || status === "no_show";
}

function ownStoreError(state: { userStoreId?: StoreId; activeStoreId?: StoreId }) {
  if (state.userStoreId && state.activeStoreId && state.userStoreId !== state.activeStoreId) return OWN_STORE;
  return null;
}

function pastFieldChangeError(current: Appointment, patch: Partial<Appointment>): string | null {
  if (current.date >= today()) return null;
  if (patch.time !== undefined && patch.time !== current.time) return PAST_ONLY;
  if (patch.date !== undefined && patch.date !== current.date) return PAST_ONLY;
  if (patch.minutes !== undefined && patch.minutes !== current.minutes) return PAST_ONLY;
  if (patch.customerId !== undefined && patch.customerId !== current.customerId) return PAST_ONLY;
  if (patch.vehicleId !== undefined && patch.vehicleId !== current.vehicleId) return PAST_ONLY;
  if (patch.advisorId !== undefined && patch.advisorId !== current.advisorId) return PAST_ONLY;
  if (patch.techId !== undefined && patch.techId !== current.techId) return PAST_ONLY;
  if (patch.lane !== undefined && patch.lane !== current.lane) return PAST_ONLY;
  if (typeof patch.vin === "string" && normalizeVin(patch.vin) !== normalizeVin(current.vin)) return PAST_ONLY;
  if (typeof patch.concern === "string") {
    const next = cleanFreeText(patch.concern).trim();
    if (next && next !== current.concern && next !== current.lines[0]?.concern && next !== concernFromLines(current.lines)) return PAST_ONLY;
  }
  if (Array.isArray(patch.lines)) {
    const next = patch.lines.map((line) => cleanFreeText(line.concern).trim()).filter(Boolean);
    const prev = current.lines.map((line) => line.concern);
    if (next.length !== prev.length || next.some((line, index) => line !== prev[index])) return PAST_ONLY;
  }
  if (Array.isArray(patch.laborOpIds)) {
    const prev = current.laborOpIds ?? [];
    if (patch.laborOpIds.length !== prev.length || patch.laborOpIds.some((id, index) => id !== prev[index])) return PAST_ONLY;
  }
  return null;
}

function storedPhone(value: string) {
  const key = phoneKey(cleanFreeText(value).trim());
  return key || "";
}

const HOUR_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function describeHours(row: { weekday: number; closed: boolean; open: string; close: string } | undefined) {
  if (!row) return "removed";
  const name = HOUR_DAYS[row.weekday] ?? "Day";
  if (row.closed) return `${name} closed`;
  return `${name} ${clockTime(row.open)}–${clockTime(row.close)}`;
}

function describeWindow(window: { daysAhead: number; minLeadHours: number }) {
  return `${window.daysAhead} days ahead, ${window.minLeadHours} hour lead`;
}

const CONCERN_LIMIT = 500;
const CONCERN_TOO_LONG = "Keep each concern to 500 characters.";

function concernBody(value: unknown) {
  return cleanFreeText(value).trim();
}

function appointmentConcernError(lines: { concern?: unknown }[] | undefined, concern: unknown, linesPresent: boolean) {
  if (Array.isArray(lines) && lines.some((line) => concernBody(line.concern).length > CONCERN_LIMIT)) return CONCERN_TOO_LONG;
  if (!linesPresent && concernBody(concern).length > CONCERN_LIMIT) return CONCERN_TOO_LONG;
  return null;
}

function appointmentStatusSentence(
  current: { status: string; date: string; time: string },
  next: string,
  customerName: string,
) {
  const when = visitLabel(current.date, current.time);
  if (next === "scheduled" && current.status === "no_show") {
    return `Put back to scheduled: ${customerName} for ${when}. The no-show count goes down because the visit is back on the board.`;
  }
  if (next === "scheduled" && current.status !== "scheduled") {
    return `Put back to scheduled: ${customerName} for ${when}.`;
  }
  if (next === "no_show") return `Marked no-show: ${customerName} for ${when}.`;
  if (next === "arrived") return `Marked arrived: ${customerName} for ${when}.`;
  if (next === "in_shop") return `Marked in shop: ${customerName} for ${when}.`;
  return `Status ${current.status} to ${next} for ${customerName} on ${when}.`;
}

function appointmentEditRows(
  who: { id: string; name: string },
  current: Appointment,
  patch: Partial<Appointment>,
  nextStatus: string,
  state: ShopData,
): SettingsChange[] {
  const rows: SettingsChange[] = [];
  if (nextStatus !== current.status) {
    const customerName = state.customers.find((row) => row.id === current.customerId)?.name ?? "Customer";
    const statusField = nextStatus === "no_show" ? "No-show" : nextStatus === "scheduled" ? "Put back" : nextStatus === "arrived" ? "Arrived" : "Appointment status";
    rows.push(settingsChange(
      who,
      statusField,
      current.status,
      appointmentStatusSentence(current, nextStatus, customerName),
    ));
  }
  const customerName = state.customers.find((row) => row.id === (patch.customerId || current.customerId))?.name ?? "Customer";
  const nameOf = (id: string, list: { id: string; name: string }[]) => list.find((row) => row.id === id)?.name ?? "none";
  const push = (field: string, before: string, after: string) => {
    if (before === after) return;
    rows.push(settingsChange(who, "Appointment edited", "", `Appointment edited: ${field} ${before} → ${after} for ${customerName}`));
  };
  if (patch.time && /^\d{2}:\d{2}$/.test(patch.time)) push("time", clockTime(current.time), clockTime(snapHalfHour(patch.time)));
  if (patch.date && /^\d{4}-\d{2}-\d{2}$/.test(patch.date) && patch.date !== current.date) {
    push("date", visitLabel(current.date, current.time), visitLabel(patch.date, current.time));
  }
  if (typeof patch.minutes === "number") {
    const nextMinutes = appointmentMinutes(patch.minutes, current.minutes);
    if (nextMinutes !== current.minutes) {
      rows.push(settingsChange(who, "Length", "", `Length: ${lengthLabel(current.minutes)} → ${lengthLabel(nextMinutes)} for ${customerName}`));
    }
  }
  if (patch.lane && patch.lane !== current.lane) {
    const laneName = (lane: string) => laneLabel(lane, state.settings.scheduling.transportOptions);
    push("lane", laneName(current.lane), laneName(patch.lane));
  }
  if (Array.isArray(patch.laborOpIds)) {
    const laborName = (ids: string[]) => ids.map((id) => state.laborOps.find((op) => op.id === id)?.opcode || id).filter(Boolean).join(", ") || "none";
    push("labor", laborName(current.laborOpIds ?? []), laborName(patch.laborOpIds));
  }
  if (patch.vehicleId && patch.vehicleId !== current.vehicleId) {
    const title = (id: string) => {
      const vehicle = state.vehicles.find((row) => row.id === id);
      return vehicle ? `${vehicle.year} ${vehicle.model}` : "none";
    };
    push("vehicle", title(current.vehicleId), title(patch.vehicleId));
  }
  if (patch.techId) push("technician", nameOf(current.techId, state.techs), nameOf(patch.techId, state.techs));
  if (patch.advisorId) push("advisor", nameOf(current.advisorId, state.advisors), nameOf(patch.advisorId, state.advisors));
  if (patch.customerId) push("customer", nameOf(current.customerId, state.customers), nameOf(patch.customerId, state.customers));
  if (typeof patch.vin === "string") push("VIN", current.vin || "none", normalizeVin(patch.vin) || "none");
  if (Array.isArray(patch.lines)) {
    const beforeText = concernFromLines(current.lines);
    const afterLines = patch.lines
      .map((line, index) => ({ code: line.code || lineLetter(index), concern: concernBody(line.concern) }))
      .filter((line) => line.concern);
    const concernText = typeof patch.concern === "string" ? cleanFreeText(patch.concern).trim() : "";
    const afterText = afterLines.length > 0 ? concernFromLines(afterLines) : concernText;
    const unchanged = afterText === beforeText || afterText === current.concern || (afterLines.length === 0 && (concernText === beforeText || concernText === current.concern));
    if (!unchanged) push("concern", beforeText || current.concern || "none", afterText || "none");
  } else if (typeof patch.concern === "string") {
    const applied = concernBody(patch.concern);
    const lineText = current.lines.length === 1 ? current.lines[0]?.concern ?? "" : "";
    const same = !applied || applied === current.concern || applied === lineText || applied === concernFromLines(current.lines);
    if (!same) push("concern", current.concern || "none", concernFromLines([{ code: "A", concern: applied }]) || "none");
  }
  return rows;
}

function noShowChanges(fromStatus: string, toStatus: string, fromCustomer: string, toCustomer: string) {
  const changes: { customerId: string; delta: number }[] = [];
  if (fromStatus === "no_show") changes.push({ customerId: fromCustomer, delta: -1 });
  if (toStatus === "no_show") changes.push({ customerId: toCustomer, delta: 1 });
  return changes;
}

function adjustNoShows<T extends { id: string; noShows?: number }>(customers: T[], changes: { customerId: string; delta: number }[]): T[] {
  if (changes.length === 0) return customers;
  const delta = new Map<string, number>();
  for (const change of changes) delta.set(change.customerId, (delta.get(change.customerId) ?? 0) + change.delta);
  return customers.map((customer) => {
    const next = delta.get(customer.id);
    if (!next) return customer;
    return { ...customer, noShows: Math.max(0, (customer.noShows ?? 0) + next) };
  });
}

function withScheduling(settings: ShopData["settings"] | undefined) {
  if (!settings) return settings;
  return {
    ...settings,
    phone: settings.phone ?? "",
    address: settings.address ?? "",
    fees: normalizeFees(settings.fees),
    taxRate: typeof settings.taxRate === "number" ? settings.taxRate : DEFAULT_TAX_RATE,
    scheduling: normalizeScheduling(settings.scheduling),
  };
}

function createDesk(demoMode: boolean): { activeStoreId: StoreId; stores: Record<StoreId, ShopData> } {
  if (!demoMode) {
    const coulee = createEmptyShop();
    const pullman = createEmptyShop();
    pullman.settings = {
      ...pullman.settings,
      storeName: "Jess Ford Pullman",
      city: "Pullman, WA",
      address: "Pullman service drive",
      phone: "(555) 332-2100",
      scheduling: normalizeScheduling(undefined, "pullman"),
    };
    return { activeStoreId: "grand-coulee", stores: { "grand-coulee": coulee, pullman } };
  }
  return {
    activeStoreId: "grand-coulee",
    stores: {
      "grand-coulee": createSeed("grand-coulee"),
      pullman: createSeed("pullman"),
    },
  };
}

const OPEN_STATUS_PATCH = new Set<RoStatus>(["open", "working", "parts", "ready"]);

/** Closed, or a saved reopen from an older visit. Nothing may change it. */
function lockedOrder(order: RepairOrder) {
  return order.status === "closed" || Boolean(order.authorizationLocked);
}

function isSealed(status: RoStatus) {
  return status === "closed";
}

function cleanRecordedName(value: unknown) {
  if (typeof value !== "string") return "";
  const name = value.trim();
  if (!name || name.toLowerCase() === "unknown") return "";
  return name;
}

function cleanRecordedWhen(value: unknown) {
  if (typeof value !== "string") return null;
  const when = value.trim();
  if (!when || when.toLowerCase() === "unknown") return null;
  return when;
}

/**
 * An invoiced repair order that already has a closed-history row was a closed sale.
 * It becomes Closed with who and when left empty. An invoiced repair order with no
 * history row becomes Booked.
 */
export function migrateOrderRecord(
  prior: { status?: string; closeType?: string | null; closeNote?: string; closedBy?: string; closedById?: string; closedAt?: string | null },
  inClosedHistory = false,
): Pick<RepairOrder, "status" | "closeType" | "closeNote" | "closedBy" | "closedById" | "closedAt"> {
  const rawStatus = prior.status ?? "";
  const status: RoStatus = rawStatus === "invoiced"
    ? (inClosedHistory ? "closed" : "booked")
    : rawStatus === "booked" || rawStatus === "closed" || OPEN_STATUS_PATCH.has(rawStatus as RoStatus)
      ? rawStatus as RoStatus
      : "open";
  const closeType: RoCloseType | null = prior.closeType === "no_work" && status === "closed" ? "no_work" : null;
  const closed = status === "closed";
  return {
    status,
    closeType,
    closeNote: typeof prior.closeNote === "string" ? prior.closeNote.trim().slice(0, 500) : "",
    closedBy: closed ? cleanRecordedName(prior.closedBy) : "",
    closedById: closed && typeof prior.closedById === "string" ? prior.closedById : "",
    closedAt: closed ? cleanRecordedWhen(prior.closedAt) : null,
  };
}

function migrateHistoryRow(row: ClosedRecord): ClosedRecord {
  const closeType: RoCloseType | null = row.closeType === "no_work" ? "no_work" : null;
  return {
    ...row,
    closeType,
    closeNote: typeof row.closeNote === "string" ? row.closeNote : "",
    closedBy: cleanRecordedName(row.closedBy),
    closedAt: cleanRecordedWhen(row.closedAt),
    droppedFeesNote: typeof row.droppedFeesNote === "string" ? row.droppedFeesNote : "",
  };
}

function closingAdvisor(state: ShopData): { id: string; name: string } | null {
  const manager = activeServiceManagers(state).find((row) => row.id === state.workingAsId);
  if (manager) return { id: manager.id, name: manager.name };
  const advisor = state.advisors.find((row) => row.id === state.workingAsId);
  const tech = state.techs.find((row) => row.id === state.workingAsId);
  if (tech && !advisor) {
    if (!mayCloseRepairOrder("technician")) return null;
    return { id: tech.id, name: tech.name };
  }
  if (!advisor) return null;
  if (!mayCloseRepairOrder("advisor")) return null;
  return { id: advisor.id, name: advisor.name };
}

function matchedStaff(state: ShopData): { id: string; name: string } | null {
  const manager = state.serviceManagers?.find((row) => row.id === state.workingAsId);
  if (manager) return { id: manager.id, name: manager.name };
  const advisor = state.advisors.find((row) => row.id === state.workingAsId);
  if (advisor) return { id: advisor.id, name: advisor.name };
  const tech = state.techs.find((row) => row.id === state.workingAsId);
  if (tech) return { id: tech.id, name: tech.name };
  return null;
}

function entry(who: { id: string; name: string } | null, fields: Omit<RoHistoryEntry, "at" | "who" | "whoId">): RoHistoryEntry {
  return { at: now().toISOString(), who: who?.name ?? "", whoId: who?.id ?? "", ...fields };
}

function appendHistory(order: RepairOrder, row: RoHistoryEntry): RepairOrder {
  return { ...order, history: [...(order.history ?? []), row] };
}

function storeHeader(settings?: { storeName?: string; address?: string; city?: string; phone?: string }) {
  return {
    storeName: settings?.storeName ?? "",
    storeAddress: settings?.address ?? "",
    storeCity: settings?.city ?? "",
    storePhone: settings?.phone ?? "",
  };
}

function identitySnapshot(order: RepairOrder, customer?: Customer, vehicle?: Vehicle, settings?: { storeName?: string; address?: string; city?: string; phone?: string }): CloseSnapshot {
  const wa = normalizeWa(order.wa);
  return {
    customerName: customer?.name ?? "",
    phone: customer?.phone ?? "",
    address: wa.address,
    plate: wa.plate,
    vin: vehicle?.vin ?? "",
    year: vehicle?.year ?? 0,
    make: vehicle?.make ?? "",
    model: vehicle?.model ?? "",
    ...storeHeader(settings),
  };
}

/** Fill a missing store header once. A snapshot that already has a store name is left alone. */
function stampStoreHeader(snapshot: CloseSnapshot, settings?: { storeName?: string; address?: string; city?: string; phone?: string }): CloseSnapshot {
  if (typeof snapshot.storeName === "string" && snapshot.storeName.trim()) return snapshot;
  return { ...snapshot, ...storeHeader(settings) };
}

function freezeLastVisit(order: RepairOrder, state: ShopData): RepairOrder {
  if (order.status !== "closed" || !order.closeSnapshot || typeof order.closeSnapshot.lastVisitNote === "string") return order;
  const vehicle = state.vehicles.find((row) => row.id === order.vehicleId);
  const visit = lastVisitMileage(shopsFrom(state), vehicle, {
    closedOnly: true,
    excludeOrderId: order.id,
    openedAt: order.openedAt,
    openedOn: order.openedOn,
    number: order.number,
  });
  return { ...order, closeSnapshot: { ...order.closeSnapshot, lastVisitNote: lastVisitHint(visit) } };
}

function withSnapshot(order: RepairOrder, customer?: Customer, vehicle?: Vehicle, settings?: { storeName?: string; address?: string; city?: string; phone?: string }) {
  if (order.closeSnapshot) return { ...order, closeSnapshot: stampStoreHeader(order.closeSnapshot, settings) };
  return { ...order, closeSnapshot: identitySnapshot(order, customer, vehicle, settings) };
}

function applySnapshot(copy: ClosedRecord, order: RepairOrder) {
  const snap = order.closeSnapshot;
  if (!snap) return copy;
  return {
    ...copy,
    customerName: snap.customerName,
    phone: snap.phone,
    address: snap.address,
    plate: snap.plate,
    vin: snap.vin,
    vehicle: vehicleTitle(snap.year, snap.make, snap.model),
  };
}

function appendClosedVersion(history: ClosedRecord[], order: RepairOrder, customer?: Customer, vehicle?: Vehicle) {
  if (order.closeType === "no_work" && history.some((row) => row.orderId === order.id && row.closeType === "no_work")) return history;
  const copy = applySnapshot(closedRecord(order, customer, vehicle), order);
  const versions = history.filter((row) => row.orderId === order.id).map((row) => row.version ?? 0);
  copy.version = (versions.length ? Math.max(...versions) : 0) + 1;
  copy.id = uid("hist");
  return [copy, ...history];
}

function feeList(fees: FeeLine[]) {
  return fees.map((fee) => `${fee.name} ${fee.amount}${fee.basis === "percent" ? "%" : ""} cap ${fee.cap ?? 0}`).join(", ");
}

function applyFeeChange(order: RepairOrder, fees: FeeLine[], who: { id: string; name: string } | null, text: string): RepairOrder {
  if (lockedOrder(order)) return order;
  const before = feeList(order.fees ?? []);
  const after = feeList(fees);
  if (before === after) return order;
  return appendHistory({ ...order, fees }, entry(who, { kind: "fee-changed", field: "fees", before, after, text: `${text}. ${before} → ${after}` }));
}

function shopsFrom(state: { orders: RepairOrder[]; vehicles: Vehicle[]; activeStoreId?: string; stores?: Partial<Record<string, { orders?: RepairOrder[]; vehicles?: Vehicle[] }>> }) {
  const activeId = state.activeStoreId === "pullman" ? "pullman" : "grand-coulee";
  const stores = { ...(state.stores ?? {}) };
  stores[activeId] = { ...(stores[activeId] ?? {}), orders: state.orders, vehicles: state.vehicles };
  const shops = Object.entries(stores).flatMap(([id, shop]) => {
    if (!shop || !Array.isArray(shop.orders) || !Array.isArray(shop.vehicles)) return [];
    return [{ orders: shop.orders.map((order) => ({ ...order, storeId: id })), vehicles: shop.vehicles }];
  });
  return shops.length > 0 ? shops : [{ orders: state.orders, vehicles: state.vehicles }];
}

function lastVisitFor(state: { orders: RepairOrder[]; vehicles: Vehicle[]; activeStoreId?: string; stores?: Record<string, { orders?: RepairOrder[]; vehicles?: Vehicle[] }> }, order: Pick<RepairOrder, "id" | "number" | "vehicleId" | "openedOn" | "openedAt">) {
  const vehicle = state.vehicles.find((row) => row.id === order.vehicleId);
  return lastVisitMileage(shopsFrom(state), vehicle, { excludeOrderId: order.id, openedAt: order.openedAt, openedOn: order.openedOn, number: order.number, storeId: state.activeStoreId });
}

function jobForLine(order: RepairOrder, requested?: string): string | null {
  const jobs = order.jobs ?? [];
  if (typeof requested === "string" && requested && jobs.some((job) => job.id === requested)) return requested;
  if (requested) return null;
  const real = jobs.filter((job) => !job.needsAssignment);
  if (real.length === 1) return real[0].id;
  if (jobs.length === 1) return jobs[0].id;
  return null;
}

function settleAssignment(order: RepairOrder): RepairOrder {
  const still = (id: string) => order.labor.some((line) => line.jobId === id) || order.parts.some((line) => line.jobId === id);
  const jobs = order.jobs.filter((job) => !job.needsAssignment || still(job.id));
  return jobs.length === order.jobs.length ? order : { ...order, jobs };
}

/** A Closed repair order is returned as it was saved. A valid job link is kept. */
function closedRecordUses(orders: RepairOrder[], key: "vehicleId" | "customerId", id: string) {
  return orders.some((order) => order[key] === id && (order.status === "closed" || order.authorizationLocked));
}

function rosterEditor(state: ShopData) {
  const actor = deskActor(state);
  return actor === "advisor" || actor === "service-manager";
}

function rosterEditorError(state: ShopData): string | null {
  if (!namedActor(state)) return "Choose who is working.";
  if (!rosterEditor(state)) return "Only an advisor or service manager can change this.";
  return null;
}

function ownershipRow(
  who: { id: string; name: string } | null,
  vehicleId: string,
  beforeCustomerId: string,
  afterCustomerId: string,
  vin: string,
  reason: string,
): OwnershipChange {
  return {
    at: now().toISOString(),
    who: who?.name ?? "",
    whoId: who?.id ?? "",
    beforeVehicleId: vehicleId,
    afterVehicleId: vehicleId,
    beforeCustomerId,
    afterCustomerId,
    vin,
    reason,
  };
}

function sameVin(stored: string, next: string) {
  const left = normalizeVin(stored);
  const right = normalizeVin(next);
  return isFullVin(left) && left === right;
}

function appointmentMinutes(value: number | undefined, fallback: number) {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) return fallback;
  const snapped = Math.round(value / 30) * 30;
  if (snapped < 30 || snapped > 1440) return fallback;
  return snapped;
}

function currentVehicle(vehicle: Vehicle) {
  return !vehicle.transferredTo;
}

function vehicleInUse(state: ShopData, vehicleId: string, exceptOrderId = "") {
  return state.orders.some((order) => order.vehicleId === vehicleId && order.id !== exceptOrderId)
    || state.appointments.some((row) => row.vehicleId === vehicleId);
}

type VinClaimResult =
  | { ok: false; error: string; warning: string | null; needsTransfer?: boolean; state?: undefined; vehicleId?: undefined; customerId?: undefined }
  | { ok: false; error: null; warning: string; needsTransfer: true; state?: undefined; vehicleId?: undefined; customerId?: undefined }
  | { ok: true; error: null; warning: string | null; needsTransfer?: false; state: ShopData; vehicleId: string; customerId: string };

/** One VIN rule for the editor, a new customer, and an appointment. Writes nothing when the caller does not confirm a transfer. */
function applyVinClaim(state: ShopData, input: {
  vin: string;
  customerId: string;
  confirm?: boolean;
  reason?: string;
  orderId?: string;
  year?: number;
  make?: string;
  model?: string;
}): VinClaimResult {
  const who = namedActor(state);
  if (!who) return { ok: false, error: "Choose who is working.", warning: null };
  if (!rosterEditor(state)) return { ok: false, error: "Only an advisor or service manager can change the VIN.", warning: null };
  const vinError = vinEntryError(input.vin);
  const nextVin = normalizeVin(input.vin);
  if (vinError || !isFullVin(nextVin)) return { ok: false, error: vinError ?? "VIN has to be 17 characters.", warning: null };
  const typed = state.customers.find((row) => row.id === input.customerId);
  if (!typed) return { ok: false, error: "That customer is not on this store.", warning: null };
  const ownerVehicle = state.vehicles.find((row) => currentVehicle(row) && sameVin(row.vin, nextVin));
  const warning = vinCheckWarning(nextVin);
  if (ownerVehicle && ownerVehicle.customerId !== typed.id) {
    const owner = state.customers.find((row) => row.id === ownerVehicle.customerId);
    const openOnVehicle = state.orders.some((order) => order.vehicleId === ownerVehicle.id && order.status !== "closed");
    if (openOnVehicle) return { ok: false, error: "This vehicle has an open repair order. Close it before transferring the VIN.", warning: null };
    const question = `This VIN is on file for ${owner?.name || "another customer"}. Transfer the vehicle to ${typed.name}?`;
    if (input.confirm !== true) return { ok: false, error: null, warning: question, needsTransfer: true };
    const reason = transferReason(input.reason);
    if ("error" in reason) return { ok: false, error: reason.error, warning: question, needsTransfer: true };
    const at = now().toISOString();
    const vehicleId = ownerVehicle.id;
    const previousCustomerId = ownerVehicle.customerId;
    const moved = transferOwnership(ownerVehicle, typed.id, at, who, reason.text, earliestVisitStart(state.orders, vehicleId, at));
    let vehicles = state.vehicles.map((row) => (row.id === vehicleId ? moved : row));
    const source = state.orders.find((row) => row.id === input.orderId);
    const fromVehicle = state.vehicles.find((row) => row.id === source?.vehicleId);
    if (fromVehicle && fromVehicle.id !== vehicleId && !normalizeVin(fromVehicle.vin) && !vehicleInUse(state, fromVehicle.id, input.orderId ?? "")) {
      vehicles = vehicles.filter((row) => row.id !== fromVehicle.id);
    }
    let orders = state.orders;
    if (roWritesEnabled()) {
      orders = state.orders.map((order) => {
        if (order.id === input.orderId) return order;
        if (order.vehicleId !== vehicleId || order.customerId !== previousCustomerId) return order;
        if (order.status === "closed" || order.authorizationLocked) return order;
        return appendHistory(order, entry(who, {
          kind: "note",
          field: "vin",
          before: previousCustomerId,
          after: typed.id,
          text: `This vehicle was transferred to ${typed.name} on ${formatVisitDate(today())}.`,
        }));
      });
    }
    if (roWritesEnabled() && input.orderId) {
      orders = mapOrder(orders, input.orderId, (live) => {
        if (lockedOrder(live)) return live;
        return appendHistory({ ...live, vehicleId, customerId: typed.id }, entry(who, {
          kind: "note",
          field: "vin",
          before: `${vehicleId} ${previousCustomerId}`,
          after: `${vehicleId} ${typed.id}`,
          text: `Transferred VIN ${nextVin} from ${owner?.name || "the previous owner"} to ${typed.name} by ${who.name}. Vehicle ${vehicleId} to ${vehicleId}. Customer ${previousCustomerId} to ${typed.id}.`,
        }));
      });
    }
    return {
      ok: true,
      error: null,
      warning,
      state: {
        ...state,
        vehicles,
        orders,
        ownershipLog: [...(state.ownershipLog ?? []), ownershipRow(who, vehicleId, previousCustomerId, typed.id, nextVin, reason.text)],
      },
      vehicleId,
      customerId: typed.id,
    };
  }
  let vehicles = state.vehicles;
  let vehicleId = ownerVehicle?.id ?? "";
  let orders = state.orders;
  if (!ownerVehicle) {
    const source = state.orders.find((row) => row.id === input.orderId);
    const held = source ? state.vehicles.find((row) => row.id === source.vehicleId) : undefined;
    if (held && closedRecordUses(state.orders, "vehicleId", held.id)) {
      vehicleId = uid("v");
      vehicles = [{ ...held, id: vehicleId, customerId: typed.id, vin: nextVin, transferredTo: undefined, ownership: [firstOwnership(typed.id, now().toISOString(), who)] }, ...vehicles];
    } else if (held && currentVehicle(held)) {
      vehicleId = held.id;
      vehicles = vehicles.map((row) => (row.id === held.id ? { ...row, vin: nextVin } : row));
    } else {
      vehicleId = uid("v");
      vehicles = [{ id: vehicleId, customerId: typed.id, year: input.year || 0, make: input.make || "Ford", model: input.model || "", vin: nextVin, ownership: [firstOwnership(typed.id, now().toISOString(), who)] }, ...vehicles];
    }
  }
  if (roWritesEnabled() && input.orderId) {
    const source = orders.find((row) => row.id === input.orderId);
    const previousId = source?.vehicleId ?? "";
    orders = mapOrder(orders, input.orderId, (live) => {
      if (lockedOrder(live)) return live;
      if (live.vehicleId === vehicleId && sameVin(state.vehicles.find((row) => row.id === vehicleId)?.vin ?? nextVin, nextVin)) return live;
      const beforeVin = state.vehicles.find((row) => row.id === live.vehicleId)?.vin ?? "";
      return appendHistory({ ...live, vehicleId }, entry(who, {
        kind: "note",
        field: "vin",
        before: beforeVin,
        after: nextVin,
        text: `VIN changed from ${beforeVin || "blank"} to ${nextVin} by ${who.name}`,
      }));
    });
    if (previousId && previousId !== vehicleId && !normalizeVin(state.vehicles.find((row) => row.id === previousId)?.vin ?? "") && !vehicleInUse({ ...state, orders }, previousId, input.orderId)) {
      vehicles = vehicles.filter((row) => row.id !== previousId);
    }
  }
  return { ok: true, error: null, warning, state: { ...state, vehicles, orders }, vehicleId, customerId: typed.id };
}

function namedActor(state: ShopData): { id: string; name: string } | null {
  const who = matchedStaff(state);
  if (!who?.id || !who.name.trim()) return null;
  return who;
}

function advisorRows(saved: Partial<ShopData>): Advisor[] {
  if (!Array.isArray(saved.advisors)) return [];
  return saved.advisors.filter((advisor) => advisor && typeof advisor === "object").map((advisor, index) => {
    const row = dropStaffPassword(advisor);
    return {
      ...row,
      number: row.number || ADVISOR_NUMBERS[row.id] || String(index + 1),
      role: row.role === "service-manager" ? "service-manager" as const : "advisor" as const,
      base: typeof row.base === "number" ? row.base : 4200,
      laborPercent: typeof row.laborPercent === "number" ? row.laborPercent : 5,
      partsPercent: typeof row.partsPercent === "number" ? row.partsPercent : 2,
    };
  });
}

function liftServiceManagers(advisors: Advisor[], existing: ServiceManager[] | undefined): { advisors: Advisor[]; serviceManagers: ServiceManager[] } {
  const managers = Array.isArray(existing) ? existing.filter((row) => row && row.id).map((row) => ({
    id: row.id,
    number: row.number || "",
    name: row.name || "",
    base: typeof row.base === "number" ? row.base : 0,
    laborPercent: typeof row.laborPercent === "number" ? row.laborPercent : 0,
    partsPercent: typeof row.partsPercent === "number" ? row.partsPercent : 0,
    active: row.active !== false,
  })) : [];
  const nextAdvisors = advisors.map((advisor) => {
    if (advisor.role === "service-manager" && !managers.some((row) => row.id === advisor.id)) {
      managers.push({
        id: advisor.id,
        number: advisor.number,
        name: advisor.name,
        base: advisor.base,
        laborPercent: advisor.laborPercent,
        partsPercent: advisor.partsPercent,
        active: true,
      });
    }
    return { ...advisor, role: "advisor" as const };
  });
  return { advisors: nextAdvisors, serviceManagers: managers };
}

function managerSummary(row: Pick<ServiceManager, "number" | "name" | "base" | "laborPercent" | "partsPercent" | "active">) {
  return `${row.number} ${row.name} base ${row.base} labor ${row.laborPercent} parts ${row.partsPercent} ${row.active === false ? "inactive" : "active"}`;
}

function activeServiceManagers(state: ShopData) {
  return (state.serviceManagers ?? []).filter((row) => row.active !== false);
}

function roleChangeAllowed(state: ShopData, from: string, to: string): boolean {
  if (from === to) return true;
  if (to === "service-manager") return false;
  if (!namedActor(state)) return false;
  if (activeServiceManagers(state).length === 0) return false;
  return deskActor(state) === "service-manager";
}

function roleChangeRow(who: { id: string; name: string } | null, advisorId: string, before: string, after: string, advisorName = ""): RoleChange {
  return { at: now().toISOString(), who: who?.name ?? "", whoId: who?.id ?? "", advisorId, before, after, ...(advisorName ? { advisorName } : {}) };
}

function requestAction(
  who: { id: string; name: string },
  requestId: string,
  action: RequestAction["action"],
  at: string,
  customerName = "",
  visit = "",
): RequestAction {
  return { at, who: who.name, whoId: who.id, requestId, action, customerName, visit };
}

function settingsChange(who: { id: string; name: string }, field: string, before: string, after: string): SettingsChange {
  return { at: now().toISOString(), who: who.name, whoId: who.id, field, before, after };
}

function serviceManager(state: ShopData): { id: string; name: string } | null {
  if (deskActor(state) !== "service-manager") return null;
  const manager = activeServiceManagers(state).find((row) => row.id === state.workingAsId);
  if (!manager) return null;
  return { id: manager.id, name: manager.name };
}

function serviceManagerEditError(state: ShopData, creating: boolean): string | null {
  if (!namedActor(state)) return "Choose who is working.";
  const actor = deskActor(state);
  if (actor === "technician" || actor === "customer") return "Only an advisor can add the first service manager.";
  if (activeServiceManagers(state).length === 0) {
    if (!creating) return "Add a service manager on this screen first.";
    if (actor !== "advisor") return "Only an advisor can add the first service manager.";
    return null;
  }
  if (actor !== "service-manager") return "Only a service manager can change service manager settings.";
  return null;
}

function normalizePayments(value: unknown): RoPayment[] {
  if (!Array.isArray(value)) return [];
  const rows: RoPayment[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const row = item as Partial<RoPayment>;
    const amount = typeof row.amount === "number" && Number.isFinite(row.amount) ? row.amount : 0;
    rows.push({
      id: typeof row.id === "string" && row.id ? row.id : `pay-${rows.length + 1}`,
      amount,
      takenAt: typeof row.takenAt === "string" ? row.takenAt : "",
    });
  }
  return rows;
}

function normalizeHistory(value: unknown): RoHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  const rows: RoHistoryEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const entry = item as RoHistoryEntry;
    if (typeof entry.text !== "string") continue;
    const rawKind = typeof entry.kind === "string" ? entry.kind.trim() : "";
    const kind = (rawKind || "note") as RoHistoryEntry["kind"];
    const row: RoHistoryEntry = {
      at: cleanRecordedWhen(entry.at) ?? "",
      who: cleanRecordedName(entry.who),
      whoId: typeof entry.whoId === "string" ? entry.whoId : "",
      kind,
      text: entry.text,
    };
    if (typeof entry.field === "string") row.field = entry.field;
    if (typeof entry.before === "string") row.before = entry.before;
    if (typeof entry.after === "string") row.after = entry.after;
    if (typeof entry.reason === "string") row.reason = entry.reason;
    if (entry.blocksNoWork === true) row.blocksNoWork = true;
    rows.push(row);
  }
  return rows;
}

function normalizeLaterAuth(value: unknown): DatedAuthorization[] {
  if (!Array.isArray(value)) return [];
  const rows: DatedAuthorization[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const row = item as Partial<DatedAuthorization>;
    rows.push({
      id: typeof row.id === "string" && row.id ? row.id : `auth-${rows.length + 1}`,
      at: typeof row.at === "string" ? row.at : "",
      who: cleanRecordedName(row.who),
      whoId: typeof row.whoId === "string" ? row.whoId : "",
      reason: typeof row.reason === "string" ? row.reason : "",
      address: typeof row.address === "string" ? row.address : "",
      initials: typeof row.initials === "string" ? row.initials : "",
      estimate: typeof row.estimate === "number" && Number.isFinite(row.estimate) ? row.estimate : 0,
      plate: typeof row.plate === "string" ? row.plate : "",
    });
  }
  return rows;
}

function normalizeSnapshot(value: unknown): CloseSnapshot | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Partial<CloseSnapshot>;
  return {
    customerName: typeof row.customerName === "string" ? row.customerName : "",
    phone: typeof row.phone === "string" ? row.phone : "",
    address: typeof row.address === "string" ? row.address : "",
    plate: typeof row.plate === "string" ? row.plate : "",
    vin: typeof row.vin === "string" ? row.vin : "",
    year: typeof row.year === "number" && Number.isFinite(row.year) ? row.year : 0,
    make: typeof row.make === "string" ? row.make : "",
    model: typeof row.model === "string" ? row.model : "",
    ...(typeof row.storeName === "string"
      ? {
          storeName: row.storeName,
          storeAddress: typeof row.storeAddress === "string" ? row.storeAddress : "",
          storeCity: typeof row.storeCity === "string" ? row.storeCity : "",
          storePhone: typeof row.storePhone === "string" ? row.storePhone : "",
        }
      : {}),
  };
}

function normalizeCloseFields(prior: RepairOrder, inClosedHistory = false) {
  const closeSnapshot = normalizeSnapshot(prior.closeSnapshot);
  return {
    ...migrateOrderRecord(prior, inClosedHistory),
    payments: normalizePayments(prior.payments),
    droppedFeesNote: typeof prior.droppedFeesNote === "string" ? prior.droppedFeesNote : "",
    history: normalizeHistory(prior.history),
    laterAuthorizations: normalizeLaterAuth(prior.laterAuthorizations),
    ...(closeSnapshot ? { closeSnapshot } : {}),
  };
}

function nextOrderNumber(state: { orders: { number: number }[]; closedHistory?: { number: number }[] }) {
  const fromOrders = state.orders.reduce((max, order) => Math.max(max, order.number), 241000);
  const fromHistory = (state.closedHistory ?? []).reduce((max, row) => Math.max(max, row.number), 241000);
  return Math.max(fromOrders, fromHistory) + 1;
}

function mapOrder(orders: RepairOrder[], orderId: string, edit: (order: RepairOrder) => RepairOrder) {
  return orders.map((order) => (order.id === orderId ? edit(order) : order));
}

function normalizeFees(value: unknown, keepShopFlat = false): FeeLine[] {
  if (Array.isArray(value)) {
    return value
      .filter((row) => row && typeof row === "object")
      .map((row, index) => {
        const fee = row as Partial<FeeLine>;
        const id = typeof fee.id === "string" && fee.id ? fee.id : `fee-${index + 1}`;
        const name = typeof fee.name === "string" && fee.name.trim() ? fee.name : "Fee";
        const shop = id === "shop" || /^misc shop fee$/i.test(name);
        if (shop && fee.basis !== "percent" && !keepShopFlat) {
          return { id, name: name === "Fee" ? "Misc Shop Fee" : name, amount: 8, basis: "percent" as const, cap: 35 };
        }
        const percent = fee.basis === "percent";
        return {
          id,
          name: asText(name, NAME_MAX) ?? "Fee",
          amount: inRange(fee.amount, 0, percent ? 100 : MONEY_MAX) ? fee.amount : 0,
          basis: percent ? "percent" as const : "flat" as const,
          cap: inRange(fee.cap, 0, MONEY_MAX) ? fee.cap : 0,
        };
      });
  }
  if (value && typeof value === "object") {
    const legacy = value as { shop?: number; hazmat?: number; disposal?: number };
    if ("shop" in legacy || "hazmat" in legacy || "disposal" in legacy) {
      return [
        { id: "shop", name: "Misc Shop Fee", amount: 8, basis: "percent", cap: 35 },
        { id: "hazmat", name: "Hazmat Fee", amount: inRange(legacy.hazmat, 0, MONEY_MAX) ? legacy.hazmat : 0, basis: "flat", cap: 0 },
        { id: "disposal", name: "Disposal Fee", amount: inRange(legacy.disposal, 0, MONEY_MAX) ? legacy.disposal : 0, basis: "flat", cap: 0 },
      ];
    }
  }
  return DEFAULT_FEES.map((line) => ({ ...line }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Drop `password` and `adminPassword` anywhere in a saved blob. Nulls stay null. */
export function stripPasswordKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stripPasswordKeys(item));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "password" || key === "adminPassword") continue;
    out[key] = stripPasswordKeys(child);
  }
  return out;
}

function containsPasswordKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => containsPasswordKey(item));
  if (!isRecord(value)) return false;
  for (const [key, child] of Object.entries(value)) {
    if (key === "password" || key === "adminPassword" || containsPasswordKey(child)) return true;
  }
  return false;
}

function dropStaffPassword<T>(row: T): T {
  if (!isRecord(row)) return row;
  const { password: _password, ...rest } = row as T & { password?: string };
  return rest as T;
}

function withoutSavedPasswords(saved: Partial<ShopData>): Partial<ShopData> {
  return stripPasswordKeys(saved) as Partial<ShopData>;
}

function rewriteWithoutPasswords(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!containsPasswordKey(parsed)) return raw;
    return JSON.stringify(stripPasswordKeys(parsed));
  } catch {
    return raw;
  }
}

/** Every read and write drops leftover passwords. Persist version 29 re-runs migrate on older blobs. */
function passwordStrippingStorage(backing: ShopStorage): ShopStorage {
  return {
    getItem(key) {
      const raw = backing.getItem(key);
      if (key !== SHOP_STORAGE_KEY || raw == null) return raw;
      const cleaned = rewriteWithoutPasswords(raw);
      if (cleaned !== raw) {
        try {
          backing.setItem(key, cleaned);
        } catch {
          /* storage unavailable */
        }
      }
      return cleaned;
    },
    setItem(key, value) {
      backing.setItem(key, key === SHOP_STORAGE_KEY ? rewriteWithoutPasswords(value) : value);
    },
    removeItem(key) {
      backing.removeItem(key);
    },
  };
}

const dataKeys: (keyof ShopData)[] = [
  "dataset",
  "settings",
  "advisors",
  "serviceManagers",
  "techs",
  "customers",
  "vehicles",
  "parts",
  "laborOps",
  "payTypes",
  "orders",
  "closedHistory",
  "timeLogs",
  "appointments",
  "expenses",
  "budgets",
  "overhead",
  "campaigns",
  "workingAsId",
  "overrides",
  "onlineRequests",
  "onlineChallenges",
  "notices",
  "roleLog",
  "ownershipLog",
  "settingsLog",
  "requestLog",
];

/** Persisted-shop load path. Staff passwords and the old admin password are removed on every branch, including a saved blob with no repair-order list. */
export function migrateSavedShop(persisted: unknown): ShopState {
  if (!persisted || typeof persisted !== "object") return persisted as ShopState;
  const saved = withoutSavedPasswords(persisted as Partial<ShopData>);
  if (!Array.isArray(saved.orders)) {
    const lifted = Array.isArray(saved.advisors)
      ? liftServiceManagers(advisorRows(saved), Array.isArray(saved.serviceManagers) ? saved.serviceManagers : undefined)
      : { serviceManagers: Array.isArray(saved.serviceManagers) ? saved.serviceManagers : [] };
    return finishMigrate({
      ...saved,
      ...lifted,
      dataset: saved.dataset === "sample" ? "sample" : "shop",
      customers: withCustomerFields(saved.customers) ?? saved.customers,
      settings: withScheduling(saved.settings) ?? saved.settings,
    } as ShopState);
  }
  const techList = Array.isArray(saved.techs) ? saved.techs.filter((tech) => tech && typeof tech === "object") : [];
  const vehicleList = Array.isArray(saved.vehicles) ? saved.vehicles.filter((vehicle) => vehicle && typeof vehicle === "object") : [];
  const historyIds = new Set(
    (Array.isArray(saved.closedHistory) ? saved.closedHistory : [])
      .filter((row) => row && typeof row === "object")
      .map((row) => (row as ClosedRecord).orderId)
      .filter((id) => typeof id === "string" && id),
  );
  const shelf: PartSku[] = Array.isArray(saved.parts) ? saved.parts.map((part) => ({ ...part })) : [];
  const transports = (withScheduling(saved.settings) ?? saved.settings)?.scheduling?.transportOptions ?? normalizeScheduling(undefined).transportOptions;
  return finishMigrate({
    ...saved,
    parts: shelf,
    vehicles: vehicleList.map((vehicle) => {
      const make = typeof vehicle.make === "string" && vehicle.make.trim() ? vehicle.make.trim() : "Ford";
      const raw = typeof vehicle.vin === "string" ? vehicle.vin : "";
      const held = (saved.orders ?? []).some((order) => order && order.vehicleId === vehicle.id && (order.status === "closed" || (order.status as string) === "invoiced" || order.authorizationLocked));
      return { ...vehicle, make, vin: held ? raw : normalizeVin(raw) };
    }),
    orders: saved.orders.filter((order) => order && typeof order === "object").map((order) => {
      const prior = order as RepairOrder & { cause?: string; correction?: string; jobs?: JobLine[] };
      const labor = Array.isArray(prior.labor) ? prior.labor : [];
      const parts = Array.isArray(prior.parts) ? prior.parts.filter((line) => line && typeof line === "object") : [];
      const jobs = Array.isArray(prior.jobs) && prior.jobs.length > 0
        ? prior.jobs
        : [jobLine(`${prior.id}-a`, "A", prior.concern ?? "", prior.cause ?? "", prior.correction ?? "")];
      if (prior.status === "closed") return prior;
      const wa = normalizeWa(prior.wa);
      const stamped = wa;
      const keepFees = (prior.status as string) === "invoiced" || Boolean(prior.authorizationLocked) || historyIds.has(prior.id);
      const built: RepairOrder = {
        ...prior,
        jobs,
        concern: concernFromJobs(jobs) || prior.concern,
        bay: prior.bay ?? bayFromStatus(prior.status),
        mileageOut: prior.mileageOut ?? null,
        ...(keepFees ? (Array.isArray(prior.fees) ? { fees: prior.fees } : {}) : { fees: normalizeFees(Array.isArray(prior.fees) ? prior.fees : saved.settings?.fees) }),
        taxRate: typeof prior.taxRate === "number" ? prior.taxRate : (typeof saved.settings?.taxRate === "number" ? saved.settings.taxRate : DEFAULT_TAX_RATE),
        inspection: prior.inspection ?? demoSheet(prior.id),
        labor,
        parts: parts.map((line) => ({ ...line, condition: line.condition ?? "new" })),
        wa: stamped,
        ...(() => {
          if ((prior.status as string) === "invoiced" && !historyIds.has(prior.id) && prior.stockApplied) {
            const restored = applyPartStock(shelf, { ...prior, parts } as RepairOrder, 1, typeof prior.invoicedOn === "string" ? prior.invoicedOn : "");
            shelf.splice(0, shelf.length, ...restored);
          }
          return normalizeCloseFields(prior, historyIds.has(prior.id));
        })(),
        stockApplied: (prior.status as string) === "invoiced" && !historyIds.has(prior.id) ? false : Boolean(prior.stockApplied),
        authorizationLocked: (prior.status as string) === "invoiced" && historyIds.has(prior.id) ? true : Boolean(prior.authorizationLocked),
      };
      const previouslyClosed = Boolean(prior.authorizationLocked) || historyIds.has(prior.id);
      if (previouslyClosed) {
        if (built.status !== "closed" && !built.stockApplied && built.parts.some((line) => line.partId && line.qty)) {
          const nextShelf = applyPartStock(shelf, built, -1, typeof prior.invoicedOn === "string" ? prior.invoicedOn : "");
          shelf.splice(0, shelf.length, ...nextShelf);
          built.stockApplied = true;
        }
        built.status = "closed";
        built.authorizationLocked = true;
      }
      if (built.status === "closed" && !built.closeSnapshot) {
        const customer = (Array.isArray(saved.customers) ? saved.customers : []).find((row) => row.id === prior.customerId);
        const vehicle = vehicleList.find((row) => row.id === prior.vehicleId);
        built.closeSnapshot = identitySnapshot(built, customer, vehicle);
      }
      if (built.status !== "closed" && !built.authorizationLocked && !(typeof prior.openedAt === "string" && prior.openedAt.trim())) {
        built.openedAt = new Date(openedInstant(prior)).toISOString();
      }
      return linkLaborAndParts(built);
    }),
    laborOps: Array.isArray(saved.laborOps) && saved.laborOps.length > 0 ? saved.laborOps : laborCatalog(),
    payTypes: Array.isArray(saved.payTypes) && saved.payTypes.length > 0 ? saved.payTypes : defaultPayTypes(saved.settings),
    campaigns: Array.isArray(saved.campaigns) ? saved.campaigns : [],
    dataset: saved.dataset === "sample" ? "sample" : "shop",
    appointments: Array.isArray(saved.appointments)
      ? saved.appointments.filter((row) => row && typeof row === "object").map((row) => {
          const vehicle = vehicleList.find((item) => item.id === row.vehicleId);
          const rawLines = Array.isArray(row.lines) ? row.lines.filter((line) => line && typeof line === "object") : [];
          const lines = rawLines.length > 0
            ? rawLines.map((line, index) => ({
                id: line.id || `${row.id}-l${index}`,
                code: lineLetter(index),
                concern: line.concern ?? "",
                laborOpId: typeof line.laborOpId === "string" ? line.laborOpId : undefined,
                hours: typeof line.hours === "number" && Number.isFinite(line.hours) ? roundLaborHours(line.hours) : undefined,
              }))
            : [{ id: `${row.id}-a`, code: "A", concern: row.concern ?? "" }];
          const fallback: Record<string, string> = { a1: "luis", a2: "chris", a3: "priya", a4: "sam", a5: "elena", a6: "marcus", a7: "andre", a8: "marcus", a9: "luis", a10: "chris" };
          const known = techList.some((tech) => tech && tech.id === row.techId) ? row.techId : "";
          const priorLane = row.lane;
          return {
            ...row,
            date: row.date ?? today(),
            time: snapHalfHour(row.time ?? "07:00"),
            minutes: typeof row.minutes === "number" && row.minutes >= 30 ? row.minutes : priorLane === "loaner" ? 180 : priorLane === "drop" ? 120 : priorLane === "waiter" ? 90 : 60,
            lane: normalizeLane(priorLane, transports),
            lines,
            concern: concernFromLines(lines) || row.concern,
            vin: row.vin || vehicle?.vin || "",
            laborOpIds: Array.isArray(row.laborOpIds) ? row.laborOpIds : [],
            lengthOverrideMinutes: typeof row.lengthOverrideMinutes === "number" && Number.isFinite(row.lengthOverrideMinutes) ? row.lengthOverrideMinutes : undefined,
            techId: known || fallback[row.id] || techList[0]?.id || "",
            cancelHistory: normalizeCancelHistory(row.cancelHistory),
          };
        })
      : saved.appointments,
    customers: withCustomerFields(saved.customers) ?? saved.customers,
    settings: withScheduling(saved.settings) ?? saved.settings,
    timeLogs: Array.isArray(saved.timeLogs)
      ? saved.timeLogs.map((row) => {
          if (!row || row.endedAt) return row;
          const order = (Array.isArray(saved.orders) ? saved.orders : []).find((item) => item && item.id === row.orderId);
          const closed = order && order.status === "closed";
          if (!closed) return row;
          const closeAt = typeof order.closedAt === "string" && order.closedAt.trim() ? order.closedAt : "";
          if (!closeAt || Date.parse(closeAt) < Date.parse(row.startedAt)) {
            return { ...row, needsReview: true, note: row.note || "No usable close time, so the punch stays open for service manager review." };
          }
          return { ...row, endedAt: closeAt, needsReview: true, note: row.note || "Ended at the repair order's close time for service manager review." };
        })
      : [],
    closedHistory: Array.isArray(saved.closedHistory) ? saved.closedHistory.map((row) => migrateHistoryRow(row)) : [],
    roleLog: Array.isArray(saved.roleLog) ? saved.roleLog : [],
    ownershipLog: Array.isArray(saved.ownershipLog) ? saved.ownershipLog : [],
    settingsLog: Array.isArray(saved.settingsLog) ? saved.settingsLog : [],
    requestLog: Array.isArray(saved.requestLog) ? saved.requestLog : [],
    ...liftServiceManagers(advisorRows(saved), Array.isArray(saved.serviceManagers) ? saved.serviceManagers : undefined),
    techs: Array.isArray(saved.techs)
      ? saved.techs.filter((tech) => tech && typeof tech === "object").map((tech, index) => {
          const row = dropStaffPassword(tech);
          return {
            ...row,
            number: row.number || TECH_NUMBERS[row.id] || String(index + 1),
            board: row.board || ({ luis: "express", sam: "express", marcus: "main", elena: "main", andre: "main", chris: "main", priya: "internal", dana: "none" } satisfies Record<string, TechBoard>)[tech.id] || "main",
          };
        })
      : saved.techs,
  } as ShopState);
}

function finishMigrate(shop: ShopState): ShopState {
  if (!Array.isArray(shop.vehicles) || !Array.isArray(shop.orders)) return shop;
  const merged = mergeVinDuplicates(shop.vehicles, shop.orders);
  if (merged.vehicles === shop.vehicles && merged.orders === shop.orders && merged.ownershipLog.length === 0) return shop;
  return {
    ...shop,
    vehicles: merged.vehicles,
    orders: merged.orders,
    ownershipLog: [...(shop.ownershipLog ?? []), ...merged.ownershipLog],
  };
}

/** Rehydrate path. Strips passwords even when the blob is already version 28. */
export function mergeSavedShop(persisted: unknown, current: ShopState): ShopState {
  if (!persisted || typeof persisted !== "object") return current;
  const record = persisted as Partial<ShopData> & { activeStoreId?: StoreId; stores?: Partial<Record<StoreId, Partial<ShopData>>> };
  if (record.stores && typeof record.stores === "object") {
    const stores = {
      "grand-coulee": mergeShopSlice(record.stores["grand-coulee"], current.stores["grand-coulee"]),
      pullman: mergeShopSlice(record.stores.pullman, current.stores.pullman),
    } satisfies Record<StoreId, ShopData>;
    const activeStoreId: StoreId = record.activeStoreId === "pullman" ? "pullman" : "grand-coulee";
    return { ...current, ...stores[activeStoreId], activeStoreId, stores };
  }
  const saved = migrateSavedShop(persisted);
  if (!saved || typeof saved !== "object") return current;
  const data: Partial<ShopData> = {};
  for (const key of dataKeys) {
    if (key in saved) data[key] = saved[key] as never;
  }
  const merged = { ...current, ...data };
  const activeStoreId = current.activeStoreId ?? "grand-coulee";
  const stores = {
    ...(current.stores ?? {}),
    [activeStoreId]: pickShop(merged),
  } as Record<StoreId, ShopData>;
  return { ...merged, activeStoreId, stores };
}

function mergeShopSlice(saved: Partial<ShopData> | undefined, fallback: ShopData): ShopData {
  if (!saved || typeof saved !== "object") return fallback;
  const migrated = migrateSavedShop(saved);
  const data: Partial<ShopData> = {};
  for (const key of dataKeys) {
    if (key in migrated && migrated[key] !== undefined) data[key] = migrated[key] as never;
  }
  return { ...fallback, ...data };
}

export interface ShopStoreOptions {
  /** Explicit demo flag. Defaults to `VITE_DEMO_MODE`. A development server is not demo mode. */
  demoMode?: boolean;
  /** Backing store. Demo mode never writes through it. */
  storage?: ShopStorage;
}

/** Bumped so advisor service-manager roles become service manager records. Role log rows stay. */
export const SHOP_PERSIST_VERSION = 38;

function sliceHasActiveManager(row: Partial<ShopData> | undefined): boolean {
  if (!row) return false;
  if ((row.serviceManagers ?? []).some((manager) => manager && manager.id && manager.active !== false)) return true;
  return (row.advisors ?? []).some((advisor) => advisor.role === "service-manager");
}

function adoptPersistedManagers(
  backing: ShopStorage,
  get: () => ShopState,
  set: (partial: Partial<ShopState>) => void,
): boolean {
  const saved = persistedManagers(backing.getItem(SHOP_STORAGE_KEY), get().activeStoreId);
  if (!saved || !sliceHasActiveManager(saved)) return false;
  const lifted = liftServiceManagers(saved.advisors ?? get().advisors, saved.serviceManagers);
  const roleLog = [...(saved.roleLog ?? [])];
  for (const row of get().roleLog ?? []) {
    if (!roleLog.some((item) => item.at === row.at && item.advisorId === row.advisorId && item.before === row.before && item.after === row.after)) roleLog.push(row);
  }
  set({ serviceManagers: lifted.serviceManagers, roleLog });
  return true;
}

function persistedManagers(raw: string | null, storeId: StoreId) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { state?: ShopData & { activeStoreId?: StoreId; stores?: Partial<Record<StoreId, ShopData>> } };
    const saved = parsed.state;
    if (!saved) return null;
    const own = saved.stores?.[storeId];
    if (own) return sliceHasActiveManager(own) ? own : null;
    if (saved.stores && saved.activeStoreId && saved.activeStoreId !== storeId) return null;
    return sliceHasActiveManager(saved) ? saved : null;
  } catch {
    return null;
  }
}

export function repairOrderWriterError(state: ShopData): string | null {
  if (!namedActor(state)) return "Choose who is working.";
  if (deskActor(state) !== "advisor" && deskActor(state) !== "service-manager") {
    return "Only an advisor or service manager can write a repair order.";
  }
  return null;
}

export function vehicleWriterError(state: ShopData): string | null {
  if (!namedActor(state)) return "Choose who is working.";
  if (deskActor(state) !== "advisor" && deskActor(state) !== "service-manager") {
    return "Only an advisor or service manager can add a vehicle.";
  }
  return null;
}

function clockMinutes(value: string) {
  const [hour, minute] = value.split(":").map(Number);
  return (hour || 0) * 60 + (minute || 0);
}

/** True when the visit's clock overlaps another visit for the same advisor that day. */
export function sameAdvisorOverlap(
  appointments: { id: string; date: string; time: string; minutes: number; advisorId: string; status: string }[],
  candidate: { id?: string; date: string; time: string; minutes: number; advisorId: string },
) {
  const start = clockMinutes(candidate.time);
  const end = start + candidate.minutes;
  return appointments.some((row) => {
    if (row.id === candidate.id || row.date !== candidate.date || row.advisorId !== candidate.advisorId || row.status === "cancelled") return false;
    const other = clockMinutes(row.time);
    return other < end && other + row.minutes > start;
  });
}

export function createShopStore(options: ShopStoreOptions = {}) {
  const demoMode = options.demoMode ?? isDemoMode();
  const backing = options.storage ?? browserLocalStorage();
  const desk = createDesk(demoMode);
  const active = desk.stores[desk.activeStoreId];
  return create<ShopState>()(
    persist(
      (rawSet, get) => {
        const set: typeof rawSet = (partial, replace) => {
          rawSet((state) => {
            const patch = typeof partial === "function" ? partial(state) : partial;
            if (patch === state) return state;
            const next = (replace ? { ...patch } : { ...state, ...patch }) as ShopState;
            const activeStoreId = next.activeStoreId === "pullman" || next.activeStoreId === "grand-coulee" ? next.activeStoreId : state.activeStoreId;
            const userStoreId = next.userStoreId === "pullman" || next.userStoreId === "grand-coulee" ? next.userStoreId : state.userStoreId;
            return {
              ...next,
              activeStoreId,
              userStoreId,
              stores: { ...(next.stores ?? state.stores), [activeStoreId]: pickShop(next) },
            };
          });
        };
        const typedCloseReason = (value: string | undefined): string | null => realCloseReason(cleanFreeText(value ?? ""));
        const logReasonOverride = (
          reason: OverrideReason,
          appointmentId: string,
          fallback: { customerId: string; date: string; time: string; techId: string; advisorId: string },
          note?: string,
        ): string | null => {
          const saved = get();
          const actor = namedActor(saved);
          if (!actor) return null;
          const row = saved.appointments.find((item) => item.id === appointmentId);
          const overrideId = uid("ov");
          const record: OverrideRecord = {
            id: overrideId,
            at: now().toISOString(),
            who: actor.name,
            whoId: actor.id,
            storeId: saved.activeStoreId,
            appointmentId,
            customerName: saved.customers.find((customer) => customer.id === (row?.customerId ?? fallback.customerId))?.name ?? "Customer",
            date: row?.date ?? fallback.date,
            time: row?.time ?? fallback.time,
            techName: saved.techs.find((tech) => tech.id === (row?.techId ?? fallback.techId))?.name ?? "No technician",
            advisorName: saved.advisors.find((advisor) => advisor.id === (row?.advisorId ?? fallback.advisorId))?.name ?? "No advisor",
            reason,
            ...(note ? { note } : {}),
          };
          const sentence = `Approved an override for ${record.customerName} at ${visitLabel(record.date, record.time)} with ${record.techName}. ${overrideReasonLabel(reason)}${note ? ` Reason: ${note}.` : ""}`;
          set((current) => ({
            overrides: [...(current.overrides ?? []), record],
            settingsLog: [...(current.settingsLog ?? []), settingsChange(actor, "Capacity override", "", sentence)],
          }));
          return overrideId;
        };
        const logOverride = (
          result: CapacityResult,
          appointmentId: string,
          fallback: { customerId: string; date: string; time: string; techId: string; advisorId: string },
        ): string | null => {
          const reason = overrideReason(result);
          if (!reason) return null;
          return logReasonOverride(reason, appointmentId, fallback);
        };
        return {
        ...active,
        activeStoreId: desk.activeStoreId,
        userStoreId: desk.activeStoreId,
        stores: desk.stores,
      focusOrderId: null,
      switchStore: (id, options) => {
        if (id !== "grand-coulee" && id !== "pullman") return;
        const current = get().activeStoreId;
        if (current === id) return;
        if (!options?.keepWorker && typeof localStorage !== "undefined") {
          clearCopiedVisits(localStorage);
          if (typeof sessionStorage !== "undefined") {
            clearTabWorker(sessionStorage);
            const owner = typeof window !== "undefined" ? window.name : "";
            writeTabWorker(sessionStorage, "", { storeId: id, owner });
          }
        }
        set((state) => {
          if (state.activeStoreId === id) return state;
          const next = state.stores[id];
          if (!next) return state;
          return {
            ...next,
            roleLog: next.roleLog ?? [],
            ownershipLog: next.ownershipLog ?? [],
            settingsLog: next.settingsLog ?? [],
            requestLog: next.requestLog ?? [],
            activeStoreId: id,
            userStoreId: id,
            stores: state.stores,
            focusOrderId: null,
            workingAsId: state.workingAsId,
          };
        });
      },
      setFocus: (id) => set({ focusOrderId: id }),
      updateSettings: (patch) =>
        set((state) => {
          const who = namedActor(state);
          if (!who || rosterEditorError(state)) return state;
          const locked = sectionLockEnabled();
          const settings = { ...state.settings };
          const changes: SettingsChange[] = [];
          const stamp = now().toISOString();
          const note = (field: string, before: string, after: string) => {
            if (before === after) return;
            changes.push({ at: stamp, who: who.name, whoId: who.id, field, before, after });
          };
          if (typeof patch.storeName === "string") {
            const storeName = asText(cleanFreeText(patch.storeName), NAME_MAX);
            if (storeName) {
              note("Store name", settings.storeName, storeName);
              settings.storeName = storeName;
            }
          }
          if (typeof patch.city === "string") {
            const city = asText(cleanFreeText(patch.city), TEXT_MAX);
            if (city !== null) {
              note("City", settings.city, city);
              settings.city = city;
            }
          }
          if (typeof patch.phone === "string") {
            const phone = cleanFreeText(patch.phone).trim().slice(0, 20);
            note("Shop phone", settings.phone, phone);
            settings.phone = phone;
          }
          if (typeof patch.address === "string") {
            const address = asText(cleanFreeText(patch.address), TEXT_MAX);
            if (address !== null) {
              note("Street address", settings.address, address);
              settings.address = address;
            }
          }
          if (!locked && inRange(patch.cpRate, 0, MONEY_MAX)) {
            note("Customer labor rate", String(settings.cpRate), String(patch.cpRate));
            settings.cpRate = patch.cpRate;
          }
          if (!locked && inRange(patch.warrantyRate, 0, MONEY_MAX)) {
            note("Warranty labor rate", String(settings.warrantyRate), String(patch.warrantyRate));
            settings.warrantyRate = patch.warrantyRate;
          }
          if (!locked && inRange(patch.internalRate, 0, MONEY_MAX)) {
            note("Internal labor rate", String(settings.internalRate), String(patch.internalRate));
            settings.internalRate = patch.internalRate;
          }
          if (inRange(patch.targetAbsorption, 0, 100)) {
            note("Absorption target", String(settings.targetAbsorption), String(patch.targetAbsorption));
            settings.targetAbsorption = patch.targetAbsorption;
          }
          if (inRange(patch.targetElr, 0, MONEY_MAX)) {
            note("Target effective labor rate", String(settings.targetElr), String(patch.targetElr));
            settings.targetElr = patch.targetElr;
          }
          if (inRange(patch.policyGuide, 0, MONEY_MAX)) {
            note("Policy guide", String(settings.policyGuide), String(patch.policyGuide));
            settings.policyGuide = patch.policyGuide;
          }
          let fees = settings.fees;
          let taxRate = settings.taxRate;
          if (!locked && Array.isArray(patch.fees)) {
            fees = normalizeFees(patch.fees);
            note("Fees", settings.fees.map((row) => `${row.name} ${row.amount}`).join(", "), fees.map((row) => `${row.name} ${row.amount}`).join(", "));
            settings.fees = fees;
          }
          if (!locked && inRange(patch.taxRate, 0, 20)) {
            note("Tax rate", String(settings.taxRate), String(patch.taxRate));
            taxRate = patch.taxRate;
            settings.taxRate = taxRate;
          }
          const roleLog = [...(state.roleLog ?? [])];
          if (!locked && settings.cpRate !== state.settings.cpRate) {
            roleLog.push(roleChangeRow(who, "cp", String(state.settings.cpRate), String(settings.cpRate), "Customer"));
          }
          const settingsLog = [...(state.settingsLog ?? []), ...changes];
          if (locked || !roWritesEnabled()) return { settings, roleLog, settingsLog, orders: state.orders };
          return {
            settings,
            roleLog,
            settingsLog,
            orders: state.orders.map((order) => {
              if (lockedOrder(order)) return order;
              let next = order;
              if (patch.taxRate !== undefined && taxRate !== order.taxRate) {
                const beforeTax = orderMoney(order).tax;
                next = { ...next, taxRate };
                const afterTax = orderMoney(next).tax;
                if (beforeTax !== afterTax) {
                  next = appendHistory(next, entry(who, {
                    kind: "fee-changed",
                    field: "taxRate",
                    before: String(order.taxRate),
                    after: String(taxRate),
                    text: `Sales tax ${order.taxRate}% → ${taxRate}%`,
                  }));
                }
              }
              if (Array.isArray(patch.fees)) return applyFeeChange(next, fees, who, "Updated shop fees");
              return next;
            }),
          };
        }),
      updateDayHours: (weekday, patch) =>
        set((state) => {
          const who = namedActor(state);
          if (!who || deskActor(state) !== "service-manager") return state;
          const next = patchDayHours(state.settings.scheduling, weekday, patch);
          const beforeRow = state.settings.scheduling.hours.find((row) => row.weekday === weekday);
          const afterRow = next.hours.find((row) => row.weekday === weekday);
          const before = describeHours(beforeRow);
          const after = describeHours(afterRow);
          if (before === after) return state;
          return {
            settings: { ...state.settings, scheduling: next },
            settingsLog: [...(state.settingsLog ?? []), settingsChange(who, `Hours ${HOUR_DAYS[weekday] ?? weekday}`, before, after)],
          };
        }),
      addClosedDate: (iso) => {
        let added = false;
        set((state) => {
          const who = namedActor(state);
          if (!who || deskActor(state) !== "service-manager") return state;
          const next = addClosedDate(state.settings.scheduling, iso);
          if (next === state.settings.scheduling) return state;
          added = true;
          return {
            settings: { ...state.settings, scheduling: next },
            settingsLog: [...(state.settingsLog ?? []), settingsChange(who, "Closed date", "", closedDateLabel(iso))],
          };
        });
        return added;
      },
      removeClosedDate: (iso) =>
        set((state) => {
          const who = namedActor(state);
          if (!who || deskActor(state) !== "service-manager") return state;
          const next = removeClosedDate(state.settings.scheduling, iso);
          if (next === state.settings.scheduling) return state;
          return {
            settings: { ...state.settings, scheduling: next },
            settingsLog: [...(state.settingsLog ?? []), settingsChange(who, "Closed date", closedDateLabel(iso), "removed")],
          };
        }),
      updateBookingWindow: (patch) =>
        set((state) => {
          const who = namedActor(state);
          if (!who || rosterEditorError(state)) return state;
          const next = patchBookingWindow(state.settings.scheduling, patch);
          const before = describeWindow(state.settings.scheduling.bookingWindow);
          const after = describeWindow(next.bookingWindow);
          if (before === after) return state;
          return {
            settings: { ...state.settings, scheduling: next },
            settingsLog: [...(state.settingsLog ?? []), settingsChange(who, "Booking window", before, after)],
          };
        }),
      addOnlineService: (input) => {
        if (!inRange(input.laborHours, 0.01, HOURS_MAX)) return false;
        let added = false;
        set((state) => {
          const who = namedActor(state);
          if (!who || rosterEditorError(state)) return state;
          const next = addOnlineService(state.settings.scheduling, input, uid("svc"));
          if (!next) return state;
          added = true;
          const saved = next.onlineMenu[next.onlineMenu.length - 1];
          return {
            settings: { ...state.settings, scheduling: next },
            settingsLog: [...(state.settingsLog ?? []), settingsChange(who, "Online service", "", `${saved?.name ?? ""} ${saved?.laborHours ?? input.laborHours}`)],
          };
        });
        return added;
      },
      updateOnlineService: (id, patch) => {
        let updated = false;
        set((state) => {
          const who = namedActor(state);
          if (!who || rosterEditorError(state)) return state;
          const current = state.settings.scheduling.onlineMenu.find((row) => row.id === id);
          const next = updateOnlineService(state.settings.scheduling, id, patch);
          if (!next || !current) return state;
          updated = true;
          const saved = next.onlineMenu.find((row) => row.id === id);
          return {
            settings: { ...state.settings, scheduling: next },
            settingsLog: [...(state.settingsLog ?? []), settingsChange(who, "Online service", `${current.name} ${current.laborHours}`, `${saved?.name ?? current.name} ${saved?.laborHours ?? current.laborHours}`)],
          };
        });
        return updated;
      },
      removeOnlineService: (id) =>
        set((state) => {
          const who = namedActor(state);
          if (!who || rosterEditorError(state)) return state;
          const current = state.settings.scheduling.onlineMenu.find((row) => row.id === id);
          const next = removeOnlineService(state.settings.scheduling, id);
          if (next === state.settings.scheduling) return state;
          return {
            settings: { ...state.settings, scheduling: next },
            settingsLog: [...(state.settingsLog ?? []), settingsChange(who, "Online service", current ? `${current.name} ${current.laborHours}` : id, "removed")],
          };
        }),
      addTransportOption: (name) => {
        let added = false;
        set((state) => {
          const who = namedActor(state);
          if (!who || rosterEditorError(state)) return state;
          const next = addTransportOption(state.settings.scheduling, name, uid("ride"));
          if (!next) return state;
          added = true;
          const saved = next.transportOptions[next.transportOptions.length - 1];
          return {
            settings: { ...state.settings, scheduling: next },
            settingsLog: [...(state.settingsLog ?? []), settingsChange(who, "Transport", "", saved?.name ?? "")],
          };
        });
        return added;
      },
      renameTransportOption: (id, name) => {
        let renamed = false;
        set((state) => {
          const who = namedActor(state);
          if (!who || rosterEditorError(state)) return state;
          const current = state.settings.scheduling.transportOptions.find((row) => row.id === id);
          const next = renameTransportOption(state.settings.scheduling, id, name);
          if (!next) return state;
          renamed = true;
          const saved = next.transportOptions.find((row) => row.id === id);
          return {
            settings: { ...state.settings, scheduling: next },
            settingsLog: [...(state.settingsLog ?? []), settingsChange(who, "Transport", current?.name ?? id, saved?.name ?? "")],
          };
        });
        return renamed;
      },
      removeTransportOption: (id) => {
        let removed = false;
        set((state) => {
          const who = namedActor(state);
          if (!who || rosterEditorError(state)) return state;
          const current = state.settings.scheduling.transportOptions.find((row) => row.id === id);
          const next = removeTransportOption(state.settings.scheduling, id);
          if (!next) return state;
          removed = true;
          return {
            settings: { ...state.settings, scheduling: next },
            settingsLog: [...(state.settingsLog ?? []), settingsChange(who, "Transport", current?.name ?? id, "removed")],
          };
        });
        return removed;
      },
      addTech: (input) => {
        if (sectionLockEnabled()) return false;
        const name = input.name.trim();
        const number = input.number.trim();
        if (!name || !number || !inRange(input.flagRate, 0, MONEY_MAX) || !inRange(input.hourlyRate, 0, MONEY_MAX)) return false;
        let added = false;
        set((state) => {
          if (rosterEditorError(state)) return state;
          if (state.techs.some((tech) => tech.number === number)) return state;
          added = true;
          const tech: Tech = {
            id: uid("tech"),
            number,
            name,
            skill: input.skill,
            board: input.board,
            payStyle: input.payStyle,
            flagRate: money2(input.flagRate),
            hourlyRate: money2(input.hourlyRate),
            availableHoursMonth: 118,
            clockedHoursMonth: 0,
            clockedToday: 0,
          };
          const who = namedActor(state);
          return {
            roleLog: [...(state.roleLog ?? []), roleChangeRow(who, tech.id, "none", `${number} ${name}`, name)],
            techs: [...state.techs, tech].sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true })),
          };
        });
        return added;
      },
      updateTech: (id, patch) => {
        if (sectionLockEnabled()) return false;
        let updated = false;
        set((state) => {
          const current = state.techs.find((tech) => tech.id === id);
          if (!current) return state;
          const number = patch.number === undefined ? current.number : patch.number.trim();
          const name = patch.name === undefined ? current.name : patch.name.trim();
          if (!number || !name) return state;
          if (!rosterEditor(state) || !namedActor(state)) return state;
          if (state.techs.some((tech) => tech.id !== id && tech.number === number)) return state;
          updated = true;
          const who = namedActor(state);
          const nextFlag = patch.flagRate === undefined || !inRange(patch.flagRate, 0, MONEY_MAX) ? current.flagRate : money2(patch.flagRate);
          const nextHourly = patch.hourlyRate === undefined || !inRange(patch.hourlyRate, 0, MONEY_MAX) ? current.hourlyRate : money2(patch.hourlyRate);
          const changed = number !== current.number || name !== current.name || nextFlag !== current.flagRate || nextHourly !== current.hourlyRate || (patch.payStyle !== undefined && patch.payStyle !== current.payStyle) || (patch.skill !== undefined && patch.skill !== current.skill) || (patch.board !== undefined && patch.board !== current.board);
          const before = name !== current.name && nextFlag === current.flagRate && nextHourly === current.hourlyRate && number === current.number ? current.name : `${current.number} ${current.name} flag ${current.flagRate} hourly ${current.hourlyRate}`;
          const after = name !== current.name && nextFlag === current.flagRate && nextHourly === current.hourlyRate && number === current.number ? name : `${number} ${name} flag ${nextFlag} hourly ${nextHourly}`;
          return {
            roleLog: changed ? [...(state.roleLog ?? []), roleChangeRow(who, id, before, after, current.name)] : state.roleLog,
            techs: state.techs.map((tech) =>
              tech.id === id
                ? {
                    ...dropStaffPassword(tech),
                    number,
                    name,
                    skill: patch.skill === undefined ? tech.skill : patch.skill,
                    payStyle: patch.payStyle === undefined ? tech.payStyle : patch.payStyle,
                    board: patch.board === undefined ? tech.board : patch.board,
                    flagRate: patch.flagRate === undefined || !inRange(patch.flagRate, 0, MONEY_MAX) ? tech.flagRate : money2(patch.flagRate),
                    hourlyRate: patch.hourlyRate === undefined || !inRange(patch.hourlyRate, 0, MONEY_MAX) ? tech.hourlyRate : money2(patch.hourlyRate),
                  }
                : tech,
            ),
          };
        });
        return updated;
      },
      removeTech: (id) => {
        if (sectionLockEnabled()) return "role";
        let result: "ok" | "used" | "appointments" | "role" = "ok";
        set((state) => {
          if (rosterEditorError(state)) {
            result = "role";
            return state;
          }
          if (state.orders.some((order) => order.labor.some((line) => line.techId === id) || order.inspection?.techId === id)) {
            result = "used";
            return state;
          }
          if (state.appointments.some((row) => row.techId === id && row.status !== "cancelled")) {
            result = "appointments";
            return state;
          }
          const tech = state.techs.find((row) => row.id === id);
          const who = namedActor(state);
          return {
            roleLog: tech ? [...(state.roleLog ?? []), roleChangeRow(who, id, `${tech.number} ${tech.name}`, "removed", tech.name)] : state.roleLog,
            techs: state.techs.filter((row) => row.id !== id),
          };
        });
        return result;
      },
      addAdvisor: (input) => {
        if (sectionLockEnabled()) return false;
        const name = input.name.trim();
        const number = input.number.trim();
        if (!name || !number || !inRange(input.base, 0, MONEY_MAX) || !inRange(input.laborPercent, 0, 100) || !inRange(input.partsPercent, 0, 100)) return false;
        let added = false;
        if (input.role === "service-manager") return false;
        set((state) => {
          if (state.advisors.some((advisor) => advisor.number === number)) return state;
          const bootstrap = state.advisors.length === 0 && activeServiceManagers(state).length === 0;
          if (!bootstrap && rosterEditorError(state)) return state;
          if (!bootstrap && !roleChangeAllowed(state, "advisor", "advisor")) return state;
          added = true;
          const advisor: Advisor = {
            id: uid("adv"),
            number,
            name,
            base: money2(input.base),
            laborPercent: input.laborPercent,
            partsPercent: input.partsPercent,
            role: "advisor",
          };
          const who = namedActor(state) ?? { id: advisor.id, name: advisor.name };
          return {
            roleLog: [...(state.roleLog ?? []), roleChangeRow(who, advisor.id, "none", `${number} ${name}`, name)],
            advisors: [...state.advisors, advisor].sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true })),
          };
        });
        return added;
      },
      updateAdvisor: (id, patch) => {
        if (sectionLockEnabled()) return false;
        let updated = false;
        set((state) => {
          const current = state.advisors.find((advisor) => advisor.id === id);
          if (!current) return state;
          const number = patch.number === undefined ? current.number : patch.number.trim();
          const name = patch.name === undefined ? current.name : patch.name.trim();
          if (!number || !name) return state;
          if (state.advisors.some((advisor) => advisor.id !== id && advisor.number === number)) return state;
          const nextRole = patch.role === "service-manager" || patch.role === "advisor" ? patch.role : (current.role ?? "advisor");
          const managers = state.advisors.filter((advisor) => advisor.role === "service-manager");
          if (!rosterEditor(state) || !namedActor(state)) return state;
          if (current.role === "service-manager" && nextRole !== "service-manager" && managers.length <= 1) return state;
          if (!roleChangeAllowed(state, current.role ?? "advisor", nextRole)) return state;
          updated = true;
          const who = namedActor(state);
          const before = `${current.number} ${current.name} base ${current.base} labor ${current.laborPercent} parts ${current.partsPercent} ${current.role ?? "advisor"}`;
          const nextBase = patch.base === undefined || !inRange(patch.base, 0, MONEY_MAX) ? current.base : money2(patch.base);
          const nextLabor = patch.laborPercent === undefined || !inRange(patch.laborPercent, 0, 100) ? current.laborPercent : patch.laborPercent;
          const nextParts = patch.partsPercent === undefined || !inRange(patch.partsPercent, 0, 100) ? current.partsPercent : patch.partsPercent;
          const after = `${number} ${name} base ${nextBase} labor ${nextLabor} parts ${nextParts} ${nextRole}`;
          const roleRows = [...(state.roleLog ?? [])];
          if ((current.role ?? "advisor") !== nextRole) roleRows.push(roleChangeRow(who, id, current.role ?? "advisor", nextRole, current.name));
          if (number !== current.number || name !== current.name || nextBase !== current.base || nextLabor !== current.laborPercent || nextParts !== current.partsPercent) {
            roleRows.push(roleChangeRow(who, id, before, after, current.name));
          }
          const roleLog = roleRows;
          return {
            roleLog,
            advisors: state.advisors.map((advisor) =>
              advisor.id === id
                ? {
                    ...dropStaffPassword(advisor),
                    number,
                    name,
                    role: nextRole,
                    base: patch.base === undefined || !inRange(patch.base, 0, MONEY_MAX) ? advisor.base : money2(patch.base),
                    laborPercent: patch.laborPercent === undefined || !inRange(patch.laborPercent, 0, 100) ? advisor.laborPercent : patch.laborPercent,
                    partsPercent: patch.partsPercent === undefined || !inRange(patch.partsPercent, 0, 100) ? advisor.partsPercent : patch.partsPercent,
                  }
                : advisor,
            ),
          };
        });
        return updated;
      },
      appointFirstServiceManager: (advisorId) => {
        if (sectionLockEnabled()) return { ok: false, error: "This section is coming later." };
        const adopted = adoptPersistedManagers(backing, get, set);
        if (adopted) return { ok: false, error: "This store already has a service manager." };
        let error: string | null = null;
        set((shop) => {
          const who = namedActor(shop);
          if (!who) {
            error = "Choose who is working before setting a service manager.";
            return shop;
          }
          if (activeServiceManagers(shop).length > 0 || shop.advisors.some((advisor) => advisor.role === "service-manager")) {
            error = "This store already has a service manager.";
            return shop;
          }
          if (deskActor(shop) !== "advisor") {
            error = "Only an advisor can choose the first service manager.";
            return shop;
          }
          const advisor = shop.advisors.find((row) => row.id === advisorId);
          if (!advisor) {
            error = "That advisor is not on this store.";
            return shop;
          }
          error = null;
          const manager: ServiceManager = {
            id: advisor.id,
            number: advisor.number,
            name: advisor.name,
            base: advisor.base,
            laborPercent: advisor.laborPercent,
            partsPercent: advisor.partsPercent,
            active: true,
          };
          return {
            serviceManagers: [...(shop.serviceManagers ?? []).filter((row) => row.id !== advisor.id), manager],
            roleLog: [...(shop.roleLog ?? []), roleChangeRow(who, advisorId, advisor.role ?? "advisor", "service-manager", advisor.name)],
          };
        });
        return error ? { ok: false, error } : { ok: true, error: null };
      },
      addServiceManager: (input) => {
        if (sectionLockEnabled()) return { ok: false, error: "This section is coming later." };
        const name = input.name.trim();
        const number = input.number.trim();
        if (!name || !number || !inRange(input.base, 0, MONEY_MAX) || !inRange(input.laborPercent, 0, 100) || !inRange(input.partsPercent, 0, 100)) {
          return { ok: false, error: "Need a number, a name, and a pay plan." };
        }
        if (activeServiceManagers(get()).length === 0 && adoptPersistedManagers(backing, get, set)) {
          return { ok: false, error: "This store already has a service manager." };
        }
        let error: string | null = null;
        set((shop) => {
          const gate = serviceManagerEditError(shop, true);
          if (gate) {
            error = gate;
            return shop;
          }
          if ((shop.serviceManagers ?? []).some((row) => row.number === number)) {
            error = "That service manager number is already on the drive.";
            return shop;
          }
          const who = namedActor(shop);
          error = null;
          const manager: ServiceManager = {
            id: uid("sm"),
            number,
            name,
            base: money2(input.base),
            laborPercent: input.laborPercent,
            partsPercent: input.partsPercent,
            active: true,
          };
          return {
            serviceManagers: [...(shop.serviceManagers ?? []), manager].sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true })),
            roleLog: [
              ...(shop.roleLog ?? []),
              roleChangeRow(who, manager.id, "none", "service-manager", manager.name),
              roleChangeRow(who, manager.id, "none", managerSummary(manager), manager.name),
            ],
          };
        });
        return error ? { ok: false, error } : { ok: true, error: null };
      },
      updateServiceManager: (id, patch) => {
        if (sectionLockEnabled()) return { ok: false, error: "This section is coming later." };
        let error: string | null = null;
        set((shop) => {
          const current = (shop.serviceManagers ?? []).find((row) => row.id === id);
          if (!current) {
            error = "That service manager is not on this store.";
            return shop;
          }
          const gate = serviceManagerEditError(shop, false);
          if (gate) {
            error = gate;
            return shop;
          }
          const number = patch.number === undefined ? current.number : patch.number.trim();
          const name = patch.name === undefined ? current.name : patch.name.trim();
          if (!number || !name) {
            error = "A service manager needs a number and a name.";
            return shop;
          }
          if ((shop.serviceManagers ?? []).some((row) => row.id !== id && row.number === number)) {
            error = "That service manager number is already on the drive.";
            return shop;
          }
          const nextActive = patch.active === undefined ? current.active !== false : patch.active !== false;
          const activeCount = activeServiceManagers(shop).length;
          if (current.active !== false && !nextActive && activeCount <= 1) {
            error = `${shop.settings.storeName} needs at least one service manager.`;
            return shop;
          }
          const next: ServiceManager = {
            ...current,
            number,
            name,
            base: patch.base === undefined || !inRange(patch.base, 0, MONEY_MAX) ? current.base : money2(patch.base),
            laborPercent: patch.laborPercent === undefined || !inRange(patch.laborPercent, 0, 100) ? current.laborPercent : patch.laborPercent,
            partsPercent: patch.partsPercent === undefined || !inRange(patch.partsPercent, 0, 100) ? current.partsPercent : patch.partsPercent,
            active: nextActive,
          };
          const before = managerSummary(current);
          const after = managerSummary(next);
          error = null;
          if (before === after) return { serviceManagers: shop.serviceManagers };
          const who = namedActor(shop);
          return {
            serviceManagers: (shop.serviceManagers ?? []).map((row) => (row.id === id ? next : row)),
            roleLog: [...(shop.roleLog ?? []), roleChangeRow(who, id, before, after, current.name)],
          };
        });
        return error ? { ok: false, error } : { ok: true, error: null };
      },
      removeServiceManager: (id) => {
        if (sectionLockEnabled()) return { ok: false, error: "This section is coming later." };
        let error: string | null = null;
        set((shop) => {
          const current = (shop.serviceManagers ?? []).find((row) => row.id === id);
          if (!current) {
            error = "That service manager is not on this store.";
            return shop;
          }
          const gate = serviceManagerEditError(shop, false);
          if (gate) {
            error = gate;
            return shop;
          }
          if (current.active !== false && activeServiceManagers(shop).length <= 1) {
            error = `${shop.settings.storeName} needs at least one service manager.`;
            return shop;
          }
          const who = namedActor(shop);
          error = null;
          return {
            serviceManagers: (shop.serviceManagers ?? []).filter((row) => row.id !== id),
            roleLog: [...(shop.roleLog ?? []), roleChangeRow(who, id, `service-manager ${managerSummary(current)}`, "removed", current.name)],
          };
        });
        return error ? { ok: false, error } : { ok: true, error: null };
      },
      removeAdvisor: (id) => {
        if (sectionLockEnabled()) return "role";
        let result: "ok" | "used" | "role" | "last" = "ok";
        set((state) => {
          const who = namedActor(state);
          if (deskActor(state) !== "service-manager" || !who) {
            result = "role";
            return state;
          }
          const target = state.advisors.find((advisor) => advisor.id === id);
          const managers = state.advisors.filter((advisor) => advisor.role === "service-manager");
          if (target?.role === "service-manager" && managers.length <= 1) {
            result = "last";
            return state;
          }
          const used = state.orders.some((order) => order.advisorId === id) || state.appointments.some((row) => row.advisorId === id);
          if (used) {
            result = "used";
            return state;
          }
          return {
            advisors: state.advisors.filter((advisor) => advisor.id !== id),
            roleLog: [...(state.roleLog ?? []), roleChangeRow(who, id, target?.role ?? "advisor", "removed", target?.name ?? "")],
          };
        });
        return result;
      },
      updateOrder: (orderId, patch) =>
        !roWritesEnabled() ? undefined : set((state) => ({
          orders: mapOrder(state.orders, orderId, (order) => {
            if (lockedOrder(order)) return order;
            const status = patch.status && OPEN_STATUS_PATCH.has(patch.status) && order.status !== "booked" ? patch.status : order.status;
            let mileage = order.mileage;
            const outOverride = (order.history ?? []).some((row) => row.kind === "mileage-override" && row.field === "mileageOut");
            if (patch.mileage !== undefined && Number.isFinite(patch.mileage) && patch.mileage > 0 && patch.mileage <= 999999) {
              const aboveOut = order.mileageOut != null && patch.mileage > order.mileageOut;
              const blocked = mileageFloorMessage(patch.mileage, lastVisitFor(state, order));
              if (!aboveOut && !outOverride && (!blocked || mileageOverrideAllows(order, patch.mileage))) mileage = patch.mileage;
            }
            let mileageOut = order.mileageOut;
            if (patch.mileageOut !== undefined) {
              if (patch.mileageOut === null) mileageOut = null;
              else if (inRange(patch.mileageOut, 0, 999999) && patch.mileageOut >= mileage) {
                const tooFar = mileageOutGapMessage(mileage, patch.mileageOut);
                if (!tooFar || mileageOverrideAllows(order, patch.mileageOut, "mileageOut")) mileageOut = patch.mileageOut;
              }
            }
            const who = matchedStaff(state);
            let next: RepairOrder = {
              ...order,
              concern: typeof patch.concern === "string" ? (asText(patch.concern, REASON_MAX) ?? order.concern) : order.concern,
              mileage,
              mileageOut,
              promiseTime: patch.promiseTime !== undefined ? patch.promiseTime : order.promiseTime,
              advisorId: patch.advisorId !== undefined && state.advisors.some((row) => row.id === patch.advisorId) ? patch.advisorId : order.advisorId,
              bay: patch.bay !== undefined ? patch.bay : order.bay,
              status,
            };
            if (mileage !== order.mileage) {
              next = appendHistory(next, entry(who, {
                kind: "note",
                field: "mileage",
                before: String(order.mileage),
                after: String(mileage),
                text: `Mileage in changed from ${order.mileage.toLocaleString("en-US")} to ${mileage.toLocaleString("en-US")} by ${who?.name || "the desk"}`,
              }));
            }
            if (mileageOut !== order.mileageOut) {
              next = appendHistory(next, entry(who, {
                kind: "note",
                field: "mileageOut",
                before: order.mileageOut == null ? "" : String(order.mileageOut),
                after: mileageOut == null ? "" : String(mileageOut),
                text: `Mileage out changed from ${order.mileageOut ?? "blank"} to ${mileageOut ?? "blank"} by ${who?.name || "the desk"}`,
              }));
            }
            return next;
          }),
        })),
      updateJob: (orderId, jobId, patch) =>
        !roWritesEnabled() ? undefined : set((state) => {
          const who = matchedStaff(state);
          return {
            orders: mapOrder(state.orders, orderId, (order) => {
              if (lockedOrder(order)) return order;
              const current = order.jobs ?? [];
              const previous = current.find((job) => job.id === jobId);
              const jobs = current.map((job) => {
                if (job.id !== jobId) return job;
                return {
                  ...job,
                  concern: typeof patch.concern === "string" ? (asText(patch.concern, REASON_MAX) ?? job.concern) : job.concern,
                  cause: typeof patch.cause === "string" ? (asText(patch.cause, REASON_MAX) ?? job.cause) : job.cause,
                  correction: typeof patch.correction === "string" ? (asText(patch.correction, REASON_MAX) ?? job.correction) : job.correction,
                };
              });
              let next = { ...order, jobs, concern: concernFromJobs(jobs) };
              if (previous) {
                const cleared: string[] = [];
                if (previous.cause.trim() && patch.cause !== undefined && !patch.cause.trim()) cleared.push("cause");
                if (previous.correction.trim() && patch.correction !== undefined && !patch.correction.trim()) cleared.push("correction");
                if (cleared.length > 0) {
                  next = appendHistory(next, entry(who, {
                    kind: "diagnosis-cleared",
                    field: `line ${previous.code}`,
                    before: cleared.map((name) => `${name}: ${name === "cause" ? previous.cause : previous.correction}`).join("; "),
                    after: "",
                    blocksNoWork: true,
                    text: `Cleared ${cleared.join(" and ")} on line ${previous.code}`,
                  }));
                }
              }
              return next;
            }),
          };
        }),
      addJob: (orderId) =>
        !roWritesEnabled() ? undefined : set((state) => ({
          orders: mapOrder(state.orders, orderId, (order) => {
            if (lockedOrder(order)) return order;
            const current = order.jobs ?? [];
            const jobs = [...current, jobLine(uid("jb"), nextLineCode(current))];
            return { ...order, jobs, concern: concernFromJobs(jobs) };
          }),
        })),
      removeJob: (orderId, jobId) =>
        !roWritesEnabled() ? undefined : set((state) => {
          const who = matchedStaff(state);
          return {
            orders: mapOrder(state.orders, orderId, (order) => {
              const current = order.jobs ?? [];
              if (lockedOrder(order) || current.length < 2) return order;
              const removed = current.find((job) => job.id === jobId);
              if (!removed) return order;
              const jobs = current.filter((job) => job.id !== jobId);
              const started = diagnosisOnRecord(order) || Boolean(removed.cause.trim() || removed.correction.trim());
              return appendHistory(
                { ...order, jobs, concern: concernFromJobs(jobs) },
                entry(who, {
                  kind: "job-removed",
                  field: `line ${removed.code}`,
                  before: [removed.concern, removed.cause, removed.correction].filter((line) => line.trim()).join(" / "),
                  after: "",
                  blocksNoWork: started,
                  text: `Removed line ${removed.code}`,
                }),
              );
            }),
          };
        }),
      updateWa: (orderId, patch) =>
        sectionLockEnabled() || !roWritesEnabled() ? undefined : set((state) => ({
          orders: mapOrder(state.orders, orderId, (order) => {
            if (lockedOrder(order) || order.authorizationLocked) return order;
            const wa = normalizeWa(order.wa);
            const next = { ...wa };
            if (patch.choice === "" || patch.choice === "written" || patch.choice === "cap" || patch.choice === "waive" || patch.choice === "dropoff") next.choice = patch.choice;
            if (typeof patch.initials === "string") next.initials = asText(patch.initials, NAME_MAX) ?? wa.initials;
            if (typeof patch.date === "string") next.date = asText(patch.date, 20) ?? wa.date;
            if (typeof patch.time === "string") next.time = asText(patch.time, 8) ?? wa.time;
            if (typeof patch.address === "string") next.address = asText(patch.address, TEXT_MAX) ?? wa.address;
            if (typeof patch.plate === "string") next.plate = asText(patch.plate, 16) ?? wa.plate;
            if (patch.estimate !== undefined && inRange(patch.estimate, 0, MONEY_MAX)) next.estimate = patch.estimate;
            if (patch.cap !== undefined && inRange(patch.cap, 0, MONEY_MAX)) next.cap = patch.cap;
            if (typeof patch.returnParts === "boolean") next.returnParts = patch.returnParts;
            return { ...order, wa: { ...next, extras: wa.extras } };
          }),
        })),
      addExtraAuth: (orderId, input) =>
        !roWritesEnabled() ? undefined : set((state) => ({
          orders: mapOrder(state.orders, orderId, (order) => {
            if (lockedOrder(order)) return order;
            if (typeof input.date !== "string" || typeof input.time !== "string" || typeof input.employee !== "string" || typeof input.person !== "string") return order;
            if (!input.date || !input.time || !input.employee.trim() || !input.person.trim() || !inRange(input.amount, 0.01, MONEY_MAX)) return order;
            const wa = normalizeWa(order.wa);
            const extra: ExtraAuth = {
              id: uid("wa"),
              date: input.date,
              time: input.time,
              employee: input.employee.trim().slice(0, NAME_MAX),
              person: input.person.trim().slice(0, NAME_MAX),
              phone: typeof input.phone === "string" ? input.phone.trim().slice(0, TEXT_MAX) : "",
              work: typeof input.work === "string" ? input.work.trim().slice(0, REASON_MAX) : "",
              amount: money2(input.amount),
            };
            return { ...order, wa: { ...wa, extras: [...wa.extras, extra] } };
          }),
        })),
      invoiceOrder: () => {
        // Month close counts Closed repair orders in the reports. It never writes a status.
      },
      closeOrder: (orderId) => {
        if (!roWritesEnabled()) return { ok: false, error: RO_WRITE_REFUSAL };
        const state = get();
        const order = state.orders.find((row) => row.id === orderId);
        if (!order) return { ok: false, error: "That repair order is not on this store." };
        if (order.authorizationLocked && order.status !== "closed") return { ok: false, error: "This repair order is closed and can't be changed." };
        const who = closingAdvisor(state);
        if (!who) return { ok: false, error: "Only an advisor or service manager can close a repair order." };
        const customer = state.customers.find((row) => row.id === order.customerId);
        const vehicle = state.vehicles.find((row) => row.id === order.vehicleId);
        const result = closeRepairOrder(
          order,
          state.parts,
          {
            customer,
            vehicle,
            techs: state.techs,
            advisors: state.advisors,
            logs: state.timeLogs,
            lastVisit: lastVisitFor(state, order),
          },
          who,
          now().toISOString(),
          today(),
        );
        if ("error" in result) return { ok: false, error: result.error };
        const stamped = freezeLastVisit(withSnapshot({ ...result.order, authorizationLocked: true }, customer, vehicle, state.settings), state);
        set((current) => ({
          parts: result.parts,
          closedHistory: appendClosedVersion(current.closedHistory, stamped, customer, vehicle),
          orders: mapOrder(current.orders, orderId, () => stamped),
        }));
        return { ok: true, error: null };
      },
      bookOrder: (orderId) =>
        !roWritesEnabled() ? undefined : set((state) => {
          const order = state.orders.find((row) => row.id === orderId);
          if (!order || lockedOrder(order)) return state;
          const next = bookRepairOrder(order);
          if (!next) return state;
          return { orders: mapOrder(state.orders, orderId, () => next) };
        }),
      unbookOrder: (orderId) =>
        !roWritesEnabled() ? undefined : set((state) => {
          const order = state.orders.find((row) => row.id === orderId);
          if (!order || lockedOrder(order)) return state;
          const next = unbookRepairOrder(order);
          if (!next) return state;
          return { orders: mapOrder(state.orders, orderId, () => next) };
        }),
      closeOrderWithNoWork: (orderId, note) => {
        if (!roWritesEnabled()) return { ok: false, error: RO_WRITE_REFUSAL };
        const state = get();
        const order = state.orders.find((row) => row.id === orderId);
        if (!order) return { ok: false, error: "That repair order is not on this store." };
        if (order.authorizationLocked && order.status !== "closed") return { ok: false, error: "This repair order is closed and can't be changed." };
        const who = closingAdvisor(state);
        if (!who) return { ok: false, error: "Only an advisor or service manager can close a repair order." };
        const customer = state.customers.find((row) => row.id === order.customerId);
        const vehicle = state.vehicles.find((row) => row.id === order.vehicleId);
        const error = noWorkCloseError(order, state.timeLogs, note, {
          customer,
          vehicle,
          lastVisit: lastVisitFor(state, order),
          techs: state.techs,
        });
        if (error) return { ok: false, error };
        const next = freezeLastVisit(withSnapshot({ ...closeRepairOrderWithNoWork(order, note, who, now().toISOString(), today()), authorizationLocked: true }, customer, vehicle, state.settings), state);
        set((current) => ({
          closedHistory: appendClosedVersion(current.closedHistory, next, customer, vehicle),
          orders: mapOrder(current.orders, orderId, () => next),
        }));
        return { ok: true, error: null };
      },
      recordMileageOverride: (orderId, mileage, reason) => {
        if (!roWritesEnabled()) return { ok: false, error: RO_WRITE_REFUSAL };
        const state = get();
        const order = state.orders.find((row) => row.id === orderId);
        if (!order) return { ok: false, error: "That repair order is not on this store." };
        if (lockedOrder(order)) return { ok: false, error: "This repair order is closed and can't be changed." };
        const who = serviceManager(state);
        if (!who) return { ok: false, error: "Only a service manager can record a mileage exception." };
        if (!inRange(mileage, 1, 999999)) {
          return { ok: false, error: mileage > 999999 ? "Mileage in can't be over 999,999." : "Mileage in has to be greater than zero." };
        }
        if (order.mileageOut != null && mileage > order.mileageOut) {
          return { ok: false, error: "Mileage in can't be higher than mileage out." };
        }
        const last = lastVisitFor(state, order);
        const below = mileageFloorMessage(mileage, last);
        const prepared = preparedReason(reason);
        if (below && "error" in prepared) return { ok: false, error: prepared.error };
        const reasonText = "text" in prepared ? prepared.text : "";
        const row = below && last
          ? entry(who, {
              kind: "mileage-override",
              field: "mileage",
              before: String(order.mileage),
              after: String(mileage),
              reason: reasonText,
              text: mileageInOverrideText(mileage, last, reasonText),
            })
          : entry(who, {
              kind: "note",
              field: "mileage",
              before: String(order.mileage),
              after: String(mileage),
              text: `Mileage in changed from ${order.mileage.toLocaleString("en-US")} to ${mileage.toLocaleString("en-US")} by ${who.name}`,
            });
        set((shop) => ({
          orders: mapOrder(shop.orders, orderId, (live) => {
            if (lockedOrder(live)) return live;
            return appendHistory({ ...live, mileage }, row);
          }),
        }));
        return { ok: true, error: null };
      },
      recordMileageOutOverride: (orderId, mileageOut, reason) => {
        if (!roWritesEnabled()) return { ok: false, error: RO_WRITE_REFUSAL };
        const state = get();
        const order = state.orders.find((row) => row.id === orderId);
        if (!order) return { ok: false, error: "That repair order is not on this store." };
        if (lockedOrder(order)) return { ok: false, error: "This repair order is closed and can't be changed." };
        const who = serviceManager(state);
        if (!who) return { ok: false, error: "Only a service manager can record a mileage exception." };
        const prepared = preparedReason(reason);
        if ("error" in prepared) return { ok: false, error: prepared.error };
        if (!inRange(mileageOut, 0, 999999)) return { ok: false, error: "Mileage out can't be over 999,999." };
        if (mileageOut < order.mileage) return { ok: false, error: "Mileage out can't be lower than mileage in." };
        const gap = mileageOutGapMessage(order.mileage, mileageOut);
        const row = gap
          ? entry(who, {
              kind: "mileage-override",
              field: "mileageOut",
              before: String(order.mileageOut ?? ""),
              after: String(mileageOut),
              reason: prepared.text,
              text: mileageOutOverrideText(mileageOut, order.mileage, prepared.text),
            })
          : entry(who, {
              kind: "note",
              field: "mileageOut",
              before: String(order.mileageOut ?? ""),
              after: String(mileageOut),
              text: `Mileage out changed from ${order.mileageOut ?? "blank"} to ${mileageOut.toLocaleString("en-US")} by ${who.name}`,
            });
        set((shop) => ({
          orders: mapOrder(shop.orders, orderId, (live) => {
            if (lockedOrder(live)) return live;
            return appendHistory({ ...live, mileageOut }, row);
          }),
        }));
        return { ok: true, error: null };
      },
      updateOpenContact: (orderId, patch) =>
        !roWritesEnabled() ? undefined : set((state) => {
          const order = state.orders.find((row) => row.id === orderId);
          if (!order || lockedOrder(order)) return state;
          const who = namedActor(state);
          if (!rosterEditor(state) || !who) return state;
          let customers = state.customers;
          const vehicles = state.vehicles;
          let next = order;
          if (typeof patch.phone === "string") {
            const customer = customers.find((row) => row.id === order.customerId);
            const after = patch.phone.trim();
            if (after.length <= TEXT_MAX && phoneDigits(after).length === 10) {
              const before = customer?.phone ?? "";
              if (customer && before !== after) {
                customers = customers.map((row) => (row.id === customer.id ? { ...row, phone: after, formerRecord: undefined } : row));
                next = appendHistory(next, entry(who, {
                  kind: "note",
                  field: "phone",
                  before,
                  after,
                  text: `Customer phone changed from ${before || "blank"} to ${after} by ${who.name}.`,
                }));
              }
            }
          }
          if (typeof patch.address === "string") {
            const after = patch.address.trim();
            if (after.length <= TEXT_MAX) {
              const wa = normalizeWa(next.wa);
              const before = wa.address;
              if (before !== after) {
                next = appendHistory({ ...next, wa: { ...wa, address: after } }, entry(who, { kind: "note", field: "address", before, after, text: `Customer address changed from ${before || "blank"} to ${after || "blank"} by ${who?.name || "the desk"}` }));
              }
            }
          }
          return { customers, vehicles, orders: mapOrder(state.orders, orderId, () => next) };
        }),
      addLabor: (orderId, line) =>
        sectionLockEnabled() || !roWritesEnabled() ? undefined : set((state) => ({
          orders: mapOrder(state.orders, orderId, (order) => {
            if (lockedOrder(order)) return order;
            const jobId = jobForLine(order, line.jobId);
            if (!jobId) return order;
            if (!inRange(line.hours, 0, HOURS_MAX)) return order;
            if (!inRange(line.rate, 0, MONEY_MAX)) return order;
            if (line.techId && !state.techs.some((tech) => tech.id === line.techId)) return order;
            const description = asText(line.description, REASON_MAX);
            if (description === null || typeof line.opcode !== "string") return order;
            return { ...order, labor: [...order.labor, { ...line, description, opcode: line.opcode.slice(0, 16), id: uid("lb"), jobId }] };
          }),
        })),
      updateLabor: (orderId, lineId, patch) =>
        !roWritesEnabled() ? undefined : set((state) => ({
          orders: mapOrder(state.orders, orderId, (order) => {
            if (lockedOrder(order)) return order;
            const nextOrder: RepairOrder = {
              ...order,
              labor: order.labor.map((line) => {
                if (line.id !== lineId) return line;
                const next = { ...line };
                if (typeof patch.opcode === "string") next.opcode = patch.opcode;
                if (typeof patch.description === "string") {
                  const description = asText(patch.description, REASON_MAX);
                  if (description === null) return line;
                  next.description = description;
                }
                if (typeof patch.payType === "string") next.payType = patch.payType;
                if (typeof patch.techId === "string" && (patch.techId === "" || state.techs.some((tech) => tech.id === patch.techId))) next.techId = patch.techId;
                if (typeof patch.jobId === "string" && order.jobs.some((job) => job.id === patch.jobId)) next.jobId = patch.jobId;
                if (patch.hours !== undefined) {
                  if (!inRange(patch.hours, 0, HOURS_MAX)) return line;
                  next.hours = patch.hours;
                }
                if (patch.rate !== undefined) {
                  if (!inRange(patch.rate, 0, MONEY_MAX)) return line;
                  next.rate = patch.rate;
                }
                return next;
              }),
            };
            return settleAssignment(nextOrder);
          }),
        })),
      removeLabor: (orderId, lineId) =>
        !roWritesEnabled() ? undefined : set((state) => {
          const who = matchedStaff(state);
          return {
            orders: mapOrder(state.orders, orderId, (order) => {
              if (lockedOrder(order)) return order;
              const line = order.labor.find((row) => row.id === lineId);
              if (!line) return order;
              const entry: RoHistoryEntry = {
                at: now().toISOString(),
                who: who?.name ?? "",
                whoId: who?.id ?? "",
                kind: "labor-removed",
                field: line.opcode || "labor",
                before: `${line.opcode} ${line.hours}h`,
                after: "",
                blocksNoWork: diagnosisOnRecord(order),
                text: `Removed labor line ${line.opcode || "labor"}${line.description ? ` — ${line.description}` : ""}`,
              };
              return { ...order, labor: order.labor.filter((row) => row.id !== lineId), history: [...(order.history ?? []), entry] };
            }),
          };
        }),
      clockIn: (techId, orderId) => {
        if (!roWritesEnabled()) return { ok: false, error: RO_WRITE_REFUSAL };
        const state = get();
        const order = state.orders.find((row) => row.id === orderId);
        if (!order || lockedOrder(order) || isSealed(order.status)) return { ok: false, error: null };
        if (!order.labor.some((line) => line.techId === techId)) return { ok: false, error: null };
        const held = state.timeLogs.find((row) => {
          if (row.techId !== techId || row.endedAt !== null || row.orderId === orderId) return false;
          const punched = state.orders.find((item) => item.id === row.orderId);
          return Boolean(row.needsReview || (punched && lockedOrder(punched)));
        });
        if (held) return { ok: false, error: "A punch is still open for service manager review. Resolve it before clocking in on another repair order." };
        const already = state.timeLogs.find((row) => row.techId === techId && row.endedAt === null && row.orderId === orderId);
        if (already) return { ok: true, error: null };
        const stamp = localStamp();
        set((shop) => ({
          timeLogs: [
            ...shop.timeLogs.map((row) => {
              if (row.techId !== techId || row.endedAt !== null) return row;
              const punched = shop.orders.find((item) => item.id === row.orderId);
              if (punched && lockedOrder(punched)) return row;
              return { ...row, endedAt: stamp };
            }),
            { id: uid("clk"), techId, orderId, startedAt: stamp, endedAt: null },
          ],
        }));
        return { ok: true, error: null };
      },
      clockOut: (techId) => {
        if (!roWritesEnabled()) return { ok: false, error: RO_WRITE_REFUSAL };
        const state = get();
        const open = state.timeLogs.filter((row) => row.techId === techId && row.endedAt === null);
        if (open.length === 0) return { ok: true, error: null };
        const actor = namedActor(state);
        const onClosed = open.some((row) => {
          const order = state.orders.find((item) => item.id === row.orderId);
          return Boolean(order && lockedOrder(order));
        });
        if (onClosed && !actor) return { ok: false, error: "Clock out needs a name. Choose who is working." };
        const stamp = localStamp();
        set((shop) => ({
          timeLogs: shop.timeLogs.map((row) => {
            if (row.techId !== techId || row.endedAt !== null) return row;
            const order = shop.orders.find((item) => item.id === row.orderId);
            if (order && lockedOrder(order)) {
              const closeAt = typeof order.closedAt === "string" && order.closedAt.trim() ? order.closedAt : "";
              if (!closeAt) {
                return { ...row, needsReview: true, clockedOutAt: stamp, note: "No close time is on this repair order, so the punch stays open for service manager review." };
              }
              if (Date.parse(closeAt) < Date.parse(row.startedAt)) {
                return { ...row, needsReview: true, clockedOutAt: stamp, note: "The close time is before this punch started, so it stays open for service manager review." };
              }
              return {
                ...row,
                endedAt: closeAt,
                clockedOutAt: closeAt,
                needsReview: true,
                note: `${actor?.name ?? "A technician"} closed the punch at the repair order's close time for service manager review.`,
              };
            }
            return { ...row, endedAt: stamp };
          }),
        }));
        return { ok: true, error: null };
      },
      resolveFlaggedPunch: (logId, endedAtInput) => {
        if (!roWritesEnabled()) return { ok: false, error: RO_WRITE_REFUSAL };
        const state = get();
        const who = serviceManager(state);
        if (!who) return { ok: false, error: "Only a service manager can resolve a punch." };
        const punch = state.timeLogs.find((row) => row.id === logId);
        if (!punch || !punch.needsReview) return { ok: false, error: "That punch is not waiting for review." };
        const endMs = Date.parse(endedAtInput);
        if (!Number.isFinite(endMs)) return { ok: false, error: "Enter the end time." };
        const startMs = Date.parse(punch.startedAt);
        const order = state.orders.find((row) => row.id === punch.orderId);
        const closeAt = typeof order?.closedAt === "string" && order.closedAt.trim() ? order.closedAt : "";
        const caps = [Date.parse(punch.clockedOutAt ?? ""), Date.parse(closeAt)].filter((value) => Number.isFinite(value) && value >= startMs);
        if (!Number.isFinite(startMs) || caps.length === 0) {
          return { ok: false, error: "This punch has no clock-out or close time to end it." };
        }
        const latest = Math.min(...caps);
        if (endMs < startMs || endMs > latest) {
          return { ok: false, error: "The end time has to be between when the punch started and the clock-out or close time." };
        }
        const endedAt = new Date(endMs).toISOString();
        const kept = punch.note?.trim() ? `${punch.note.trim()} ` : "";
        const resolved = `${who.name} resolved the punch. Ended ${displayRecordedWhen(endedAt)}.`;
        set((shop) => ({
          timeLogs: shop.timeLogs.map((row) => (
            row.id === logId && row.needsReview
              ? { ...row, endedAt, needsReview: false, note: `${kept}${resolved}`.trim(), resolvedBy: who.name, resolvedById: who.id, resolvedAt: now().toISOString() }
              : row
          )),
        }));
        return { ok: true, error: null };
      },
      addPartLine: (orderId, line) =>
        sectionLockEnabled() || !roWritesEnabled() ? undefined : set((state) => ({
          orders: mapOrder(state.orders, orderId, (order) => {
            if (lockedOrder(order)) return order;
            const jobId = jobForLine(order, line.jobId);
            if (!jobId) return order;
            if (!inRange(line.qty, 0, QTY_MAX)) return order;
            if (!inRange(line.price, 0, MONEY_MAX)) return order;
            if (!inRange(line.cost, 0, MONEY_MAX)) return order;
            return { ...order, parts: [...order.parts, { ...line, condition: line.condition ?? "new", id: uid("pt"), jobId }] };
          }),
        })),
      updatePartLine: (orderId, lineId, patch) =>
        !roWritesEnabled() ? undefined : set((state) => ({
          orders: mapOrder(state.orders, orderId, (order) => {
            if (lockedOrder(order)) return order;
            const nextOrder: RepairOrder = {
              ...order,
              parts: order.parts.map((line) => {
                if (line.id !== lineId) return line;
                const next = { ...line };
                if (typeof patch.partId === "string" || patch.partId === null) next.partId = patch.partId;
                if (typeof patch.number === "string") next.number = patch.number;
                if (typeof patch.description === "string") {
                  const description = asText(patch.description, REASON_MAX);
                  if (description === null) return line;
                  next.description = description;
                }
                if (typeof patch.payType === "string") next.payType = patch.payType;
                if (patch.condition === "new" || patch.condition === "used" || patch.condition === "rebuilt") next.condition = patch.condition;
                if (typeof patch.jobId === "string" && order.jobs.some((job) => job.id === patch.jobId)) next.jobId = patch.jobId;
                if (patch.qty !== undefined) {
                  if (!inRange(patch.qty, 1, QTY_MAX)) return line;
                  next.qty = patch.qty;
                }
                if (patch.cost !== undefined) {
                  if (!inRange(patch.cost, 0, MONEY_MAX)) return line;
                  next.cost = patch.cost;
                }
                if (patch.price !== undefined) {
                  if (!inRange(patch.price, 0, MONEY_MAX)) return line;
                  next.price = patch.price;
                }
                return next;
              }),
            };
            return settleAssignment(nextOrder);
          }),
        })),
      removePartLine: (orderId, lineId) =>
        !roWritesEnabled() ? undefined : set((state) => {
          const who = matchedStaff(state);
          return {
            orders: mapOrder(state.orders, orderId, (order) => {
              if (lockedOrder(order)) return order;
              const line = order.parts.find((row) => row.id === lineId);
              if (!line) return order;
              const entry: RoHistoryEntry = {
                at: now().toISOString(),
                who: who?.name ?? "",
                whoId: who?.id ?? "",
                kind: "part-removed",
                field: line.number || "part",
                before: `${line.number} ${line.qty}`,
                after: "",
                blocksNoWork: diagnosisOnRecord(order),
                text: `Removed part line ${line.number || line.description || "part"}${line.description ? ` — ${line.description}` : ""}`,
              };
              return { ...order, parts: order.parts.filter((row) => row.id !== lineId), history: [...(order.history ?? []), entry] };
            }),
          };
        }),
      addLaborOp: (op) =>
        set((state) => {
          if (sectionLockEnabled()) return state;
          const opcode = op.opcode.trim().toUpperCase();
          const description = op.description.trim();
          if (!inRange(op.hours, 0.01, HOURS_MAX)) return state;
          const hours = money2(op.hours);
          if (!opcode || !description || hours <= 0) return state;
          if (state.laborOps.some((row) => row.opcode.toUpperCase() === opcode)) return state;
          const next: LaborOp = { id: uid("op"), opcode, description, hours, payType: op.payType };
          return { laborOps: [...state.laborOps, next].sort((a, b) => a.opcode.localeCompare(b.opcode)) };
        }),
      updateLaborOp: (id, patch) =>
        set((state) => {
          if (sectionLockEnabled()) return state;
          return {
          laborOps: state.laborOps.map((op) => {
            if (op.id !== id) return op;
            const next = { ...op };
            if (patch.opcode !== undefined) {
              const opcode = patch.opcode.toUpperCase();
              const trimmed = opcode.trim();
              if (trimmed && state.laborOps.some((row) => row.id !== id && row.opcode.toUpperCase() === trimmed)) return op;
              next.opcode = opcode;
            }
            if (typeof patch.description === "string") next.description = patch.description;
            if (patch.hours !== undefined && inRange(patch.hours, 0, HOURS_MAX)) next.hours = money2(patch.hours);
            if (typeof patch.payType === "string") next.payType = patch.payType;
            return next;
          }),
        };
        }),
      removeLaborOp: (id) => set((state) => (sectionLockEnabled() ? state : { laborOps: state.laborOps.filter((op) => op.id !== id) })),
      addPayType: (input) => {
        if (sectionLockEnabled()) return false;
        const name = typeof input.name === "string" ? input.name.trim() : "";
        if (!name || !inRange(input.rate, 0, MONEY_MAX)) return false;
        let added = false;
        set((state) => {
          if (rosterEditorError(state)) return state;
          const row = { id: uid("pt"), name, rate: money2(input.rate), kind: input.kind };
          added = true;
          const who = namedActor(state);
          return {
            roleLog: [...(state.roleLog ?? []), roleChangeRow(who, row.id, "none", `${row.name} ${row.rate}`, row.name)],
            payTypes: [...state.payTypes, row],
          };
        });
        return added;
      },
      updatePayType: (id, patch) =>
        set((state) => {
          if (sectionLockEnabled()) return state;
          if (rosterEditorError(state)) return state;
          const who = namedActor(state);
          if (!who) return state;
          const roleLog = [...(state.roleLog ?? [])];
          const payTypes = state.payTypes.map((row) => {
            if (row.id !== id) return row;
            const next = { ...row };
            if (typeof patch.name === "string") next.name = patch.name;
            if (patch.rate !== undefined && inRange(patch.rate, 0, MONEY_MAX)) next.rate = money2(patch.rate);
            if (patch.kind === "customer" || patch.kind === "warranty" || patch.kind === "internal") next.kind = patch.kind;
            if (next.name !== row.name || next.rate !== row.rate || next.kind !== row.kind) {
              roleLog.push(roleChangeRow(who, row.id, `${row.name} ${row.rate}`, `${next.name} ${next.rate}`, row.name));
            }
            return next;
          });
          const settings = { ...state.settings };
          for (const row of payTypes) {
            if (row.id === "cp") settings.cpRate = row.rate;
            if (row.id === "warranty") settings.warrantyRate = row.rate;
            if (row.id === "internal") settings.internalRate = row.rate;
          }
          return { payTypes, settings, roleLog };
        }),
      removePayType: (id) => {
        if (sectionLockEnabled()) return "locked";
        const state = useShop.getState();
        if (state.payTypes.length <= 1) return "last";
        const used =
          state.laborOps.some((op) => op.payType === id) ||
          state.orders.some((order) => order.labor.some((line) => line.payType === id) || order.parts.some((line) => line.payType === id));
        if (used) return "used";
        set({ payTypes: state.payTypes.filter((row) => row.id !== id) });
        return "ok";
      },
      addFee: (input) => {
        if (sectionLockEnabled()) return false;
        const name = asText(input.name, NAME_MAX);
        if (!name || !inRange(input.amount, 0, MONEY_MAX) || !rosterEditor(get()) || !namedActor(get())) return false;
        set((state) => {
          const fee = { id: uid("fee"), name, amount: money2(input.amount), basis: "flat" as const, cap: 0 };
          const fees = [...state.settings.fees, fee];
          const who = namedActor(state);
          return {
            roleLog: [...(state.roleLog ?? []), roleChangeRow(who, fee.id, "none", `${fee.name} ${fee.amount}`, fee.name)],
            settings: { ...state.settings, fees },
            orders: roWritesEnabled() ? state.orders.map((order) => applyFeeChange(order, fees, who, "Added a shop fee")) : state.orders,
          };
        });
        return true;
      },
      updateFee: (id, patch) =>
        set((state) => {
          if (sectionLockEnabled()) return state;
          if (!rosterEditor(state) || !namedActor(state)) return state;
          const current = state.settings.fees.find((line) => line.id === id);
          const fees = state.settings.fees.map((line) => {
            if (line.id !== id) return line;
            return {
              ...line,
              name: patch.name === undefined ? line.name : (typeof patch.name === "string" ? patch.name.slice(0, TEXT_MAX) : line.name),
              amount: patch.amount === undefined || !inRange(patch.amount, 0, line.basis === "percent" ? 100 : MONEY_MAX) ? line.amount : money2(patch.amount),
              cap: patch.cap === undefined || !inRange(patch.cap, 0, MONEY_MAX) ? line.cap : money2(patch.cap),
            };
          });
          const next = fees.find((line) => line.id === id);
          const who = namedActor(state);
          const roleLog = current && next && (current.name !== next.name || current.amount !== next.amount || current.cap !== next.cap)
            ? [...(state.roleLog ?? []), roleChangeRow(who, id, `${current.name} ${current.amount}`, `${next.name} ${next.amount}`, current.name)]
            : state.roleLog;
          return { roleLog, settings: { ...state.settings, fees }, orders: roWritesEnabled() ? state.orders.map((order) => applyFeeChange(order, fees, who, "Updated a shop fee")) : state.orders };
        }),
      removeFee: (id) =>
        set((state) => {
          if (sectionLockEnabled()) return state;
          if (!rosterEditor(state) || !namedActor(state)) return state;
          const current = state.settings.fees.find((line) => line.id === id);
          const fees = state.settings.fees.filter((line) => line.id !== id);
          const who = namedActor(state);
          return {
            roleLog: current ? [...(state.roleLog ?? []), roleChangeRow(who, id, `${current.name} ${current.amount}`, "removed", current.name)] : state.roleLog,
            settings: { ...state.settings, fees },
            orders: roWritesEnabled() ? state.orders.map((order) => applyFeeChange(order, fees, who, "Removed a shop fee")) : state.orders,
          };
        }),
      attachInspection: (orderId) =>
        !roWritesEnabled() ? undefined : set((state) => ({
          orders: mapOrder(state.orders, orderId, (order) =>
            order.inspection || lockedOrder(order)
              ? order
              : { ...order, inspection: blankSheet(order.labor[0]?.techId || state.techs[0]?.id || "") },
          ),
        })),
      setInspectionTech: (orderId, techId) =>
        !roWritesEnabled() ? undefined : set((state) => ({
          orders: mapOrder(state.orders, orderId, (order) =>
            !order.inspection || lockedOrder(order) ? order : { ...order, inspection: { ...order.inspection, techId } },
          ),
        })),
      setInspectionPoint: (orderId, pointId, patch) =>
        !roWritesEnabled() ? undefined : set((state) => {
          const who = matchedStaff(state);
          return {
            orders: mapOrder(state.orders, orderId, (order) => {
              if (!order.inspection || lockedOrder(order)) return order;
              const previous = order.inspection.items.find((item) => item.id === pointId);
              const items = order.inspection.items.map((item) => (item.id === pointId ? { ...item, ...patch } : item));
              let next: RepairOrder = { ...order, inspection: { ...order.inspection, items } };
              const had = previous && (previous.status !== null || previous.reading.trim() !== "" || previous.note.trim() !== "");
              const nowItem = items.find((item) => item.id === pointId);
              const has = nowItem && (nowItem.status !== null || nowItem.reading.trim() !== "" || nowItem.note.trim() !== "");
              if (had && !has && previous) {
                next = appendHistory(next, entry(who, {
                  kind: "diagnosis-cleared",
                  field: previous.label,
                  before: [previous.status, previous.reading, previous.note].filter(Boolean).join(" "),
                  after: "",
                  blocksNoWork: true,
                  text: `Cleared multi-point result ${previous.label}`,
                }));
              }
              return next;
            }),
          };
        }),
      createOrder: (input) => {
        if (sectionLockEnabled() || !roCreationEnabled()) return "";
        const state = get();
        if (repairOrderWriterError(state)) return "";
        const vehicle = state.vehicles.find((row) => row.id === input.vehicleId);
        if (!vehicle || vehicle.customerId !== input.customerId || vehicle.transferredTo) return "";
        const openedAt = now().toISOString();
        const lastVisit = lastVisitMileage(shopsFrom(state), vehicle, { openedAt, storeId: state.activeStoreId });
        if (!inRange(input.mileage, 1, 999999)) return "";
        const below = mileageFloorMessage(input.mileage, lastVisit);
        const manager = serviceManager(state);
        const prepared = preparedReason(input.mileageReason ?? "");
        if (below && (!manager || "error" in prepared)) return "";
        let mileageOut: number | null = null;
        if (input.mileageOut != null) {
          if (!inRange(input.mileageOut, 0, 999999) || input.mileageOut < input.mileage || mileageOutGapMessage(input.mileage, input.mileageOut)) return "";
          mileageOut = input.mileageOut;
        }
        const id = uid("ro");
        const who = namedActor(state);
        const openedLine = entry(who, {
          kind: "note",
          field: "opened",
          before: "",
          after: who?.name ?? "",
          text: `Repair order opened by ${who?.name ?? "the desk"}.`,
        });
        const reasonText = "text" in prepared ? prepared.text : "";
        const override = below && manager && lastVisit
          ? entry(manager, {
              kind: "mileage-override",
              field: "mileage",
              before: "",
              after: String(input.mileage),
              reason: reasonText,
              text: mileageInOverrideText(input.mileage, lastVisit, reasonText),
            })
          : null;
        set((state) => {
          const number = nextOrderNumber(state);
          const written = input.lines.map((line) => line.concern.trim()).filter(Boolean);
          const jobs = (written.length > 0 ? written : [""]).map((concern, index) => jobLine(uid("jb"), lineLetter(index), concern));
          const labor = (input.labor ?? []).flatMap((line) => {
            const jobId = line.jobId && jobs.some((job) => job.id === line.jobId) ? line.jobId : (jobs[0]?.id ?? "");
            if (!jobId || !inRange(line.hours, 0, HOURS_MAX) || !inRange(line.rate, 0, MONEY_MAX)) return [];
            return [{ ...line, id: uid("lb"), jobId }];
          });
          const order: RepairOrder = {
            id,
            number,
            openedOn: today(),
            openedAt,
            promiseTime: input.promiseTime,
            status: "open",
            bay: "dispatch",
            advisorId: input.advisorId,
            customerId: input.customerId,
            vehicleId: input.vehicleId,
            concern: concernFromJobs(jobs),
            jobs,
            wa: blankWa(),
            mileage: input.mileage,
            mileageOut,
            fees: state.settings.fees.map((line) => ({ ...line })),
            taxRate: state.settings.taxRate,
            labor,
            parts: [],
            invoicedOn: null,
            stockApplied: false,
            inspection: blankSheet(state.techs[0]?.id ?? ""),
            closeType: null,
            closeNote: "",
            closedBy: "",
            closedById: "",
            closedAt: null,
            droppedFeesNote: "",
            history: override ? [openedLine, override] : [openedLine],
            payments: [],
          };
          return { orders: [order, ...state.orders], focusOrderId: id };
        });
        return id;
      },
      createCustomer: (input) => {
        const name = asText(cleanFreeText(input.name), NAME_MAX);
        const model = asText(cleanFreeText(input.model), NAME_MAX);
        if (!name || !model || typeof input.phone !== "string") return { customerId: "", vehicleId: "", error: "Add the customer name and model.", warning: null };
        const phone = storedPhone(input.phone);
        if (input.phone.trim() && !phone) return { customerId: "", vehicleId: "", error: "Enter a phone number.", warning: null };
        if ((input.mobile ?? "").trim() && !phoneKey(input.mobile ?? "")) return { customerId: "", vehicleId: "", error: "Enter a phone number.", warning: null };
        const email = dedupeKey(input.email ?? "").trim().toLowerCase();
        if (email.length > 120) return { customerId: "", vehicleId: "", error: "Keep the email to 120 characters.", warning: null };
        if (input.vin != null && typeof input.vin !== "string") return { customerId: "", vehicleId: "", error: "Enter a 17-character VIN.", warning: null };
        const vinText = typeof input.vin === "string" ? normalizeVin(input.vin) : "";
        const vinError = vinScheduleError(vinText);
        if (vinError) return { customerId: "", vehicleId: "", error: vinError, warning: null };
        const state = get();
        const existing = vinText ? state.vehicles.find((row) => currentVehicle(row) && sameVin(row.vin, vinText)) : undefined;
        if (existing) {
          const owner = state.customers.find((row) => row.id === existing.customerId);
          return {
            customerId: "",
            vehicleId: "",
            error: null,
            warning: `This VIN is on file for ${owner?.name || "another customer"}. Transfer the vehicle to ${name}?`,
            needsTransfer: true,
          };
        }
        const writer = vehicleWriterError(state);
        if (writer) return { customerId: "", vehicleId: "", error: writer, warning: null };
        const vin = demoMode ? (vinText || demoVin()) : vinText;
        const customerId = uid("c");
        const vehicleId = uid("v");
        set((shop) => ({
          customers: [{
            id: customerId,
            name,
            phone,
            mobile: input.mobile?.trim() ? storedPhone(input.mobile) : "",
            email,
            noShows: 0,
          }, ...shop.customers],
          vehicles: [
            {
              id: vehicleId,
              customerId,
              year: input.year,
              make: input.make === undefined ? "Ford" : (cleanFreeText(input.make).trim().slice(0, 40) || "Ford"),
              model,
              vin,
              ownership: [firstOwnership(customerId, now().toISOString(), namedActor(shop))],
            },
            ...shop.vehicles,
          ],
        }));
        return { customerId, vehicleId, error: null, warning: vinText ? vinCheckWarning(vinText) : null };
      },
      openWalkIn: (input) => {
        if (!roCreationEnabled()) return { ok: false, orderId: "", error: RO_CREATE_REFUSAL, warning: null };
        const name = asText(input.name, NAME_MAX);
        const model = asText(input.model, NAME_MAX);
        if (!name || !model || typeof input.phone !== "string") return { ok: false, orderId: "", error: "Add the customer name and model.", warning: null };
        const phone = input.phone.trim();
        if (phone && phoneDigits(phone).length !== 10) return { ok: false, orderId: "", error: "Enter a 10-digit phone number.", warning: null };
        const concerns = input.lines.map((line) => line.concern.trim()).filter(Boolean);
        if (concerns.length === 0) return { ok: false, orderId: "", error: "Add a concern.", warning: null };
        if (!inRange(input.mileage, 1, 999999)) return { ok: false, orderId: "", error: input.mileage > 999999 ? "Mileage in can't be over 999,999." : "Mileage in has to be greater than zero.", warning: null };
        const vinText = typeof input.vin === "string" ? normalizeVin(input.vin) : "";
        if (vinText) {
          const vinError = vinScheduleError(vinText);
          if (vinError) return { ok: false, orderId: "", error: vinError, warning: null };
        }
        const state = get();
        const writer = repairOrderWriterError(state);
        if (writer) return { ok: false, orderId: "", error: writer, warning: null };
        const ownerVehicle = vinText ? state.vehicles.find((row) => currentVehicle(row) && sameVin(row.vin, vinText)) : undefined;
        const same = ownerVehicle ? state.customers.find((row) => row.id === ownerVehicle.customerId && row.name === name && row.phone === phone) : undefined;
        if (ownerVehicle && !same) {
          if (!namedActor(state)) return { ok: false, orderId: "", error: "Choose who is working.", warning: null };
          if (!rosterEditor(state)) return { ok: false, orderId: "", error: "Only an advisor or service manager can change the VIN.", warning: null };
          const owner = state.customers.find((row) => row.id === ownerVehicle.customerId);
          if (input.confirmTransfer !== true) {
            return { ok: false, orderId: "", error: null, warning: `This VIN is on file for ${owner?.name || "another customer"}. Transfer the vehicle to ${name}?`, needsTransfer: true };
          }
        }
        const customerId = same?.id ?? uid("c");
        let draft: ShopData = same ? state : {
          ...state,
          customers: [{ id: customerId, name, phone, mobile: input.mobile?.trim() ?? "", email: input.email?.trim() ?? "", noShows: 0 }, ...state.customers],
        };
        let vehicleId = same && ownerVehicle ? ownerVehicle.id : "";
        let transferNote: RoHistoryEntry | null = null;
        if (ownerVehicle && !same) {
          const claim = applyVinClaim(draft, { vin: vinText, customerId, confirm: input.confirmTransfer === true, reason: input.transferReason, year: input.year, make: input.make, model });
          if (!claim.ok || !claim.state) return { ok: false, orderId: "", error: claim.error, warning: claim.warning, needsTransfer: claim.needsTransfer };
          draft = claim.state;
          vehicleId = claim.vehicleId;
          const owner = state.customers.find((row) => row.id === ownerVehicle.customerId);
          const who = namedActor(state);
          transferNote = entry(who, {
            kind: "note",
            field: "vin",
            before: `${ownerVehicle.id} ${ownerVehicle.customerId}`,
            after: `${vehicleId} ${customerId}`,
            text: `Transferred VIN ${vinText} from ${owner?.name || "the previous owner"} to ${name} by ${who?.name ?? ""}. Vehicle ${ownerVehicle.id} to ${vehicleId}. Customer ${ownerVehicle.customerId} to ${customerId}.`,
          });
        } else if (!vehicleId) {
          vehicleId = uid("v");
          const vin = demoMode ? (vinText || demoVin()) : vinText;
          draft = { ...draft, vehicles: [{ id: vehicleId, customerId, year: input.year, make: input.make === undefined ? "Ford" : input.make.trim(), model, vin, ownership: [firstOwnership(customerId, now().toISOString(), namedActor(draft))] }, ...draft.vehicles] };
        }
        const vehicle = draft.vehicles.find((row) => row.id === vehicleId);
        const openedAt = now().toISOString();
        const lastVisit = lastVisitMileage(shopsFrom(draft), vehicle, { openedAt, storeId: state.activeStoreId });
        const below = mileageFloorMessage(input.mileage, lastVisit);
        const manager = serviceManager(draft);
        const prepared = preparedReason(input.mileageReason ?? "");
        if (below && (!manager || "error" in prepared)) return { ok: false, orderId: "", error: below, warning: null };
        if (input.mileageOut != null && (!inRange(input.mileageOut, 0, 999999) || input.mileageOut < input.mileage || mileageOutGapMessage(input.mileage, input.mileageOut))) {
          return { ok: false, orderId: "", error: "Mileage out can't be lower than mileage in.", warning: null };
        }
        const jobs = concerns.map((concern, index) => jobLine(uid("jb"), lineLetter(index), concern));
        const plannedConcern = concernFromJobs(jobs);
        const duplicate = draft.orders.find((order) => order.status !== "closed" && !order.authorizationLocked && order.customerId === customerId && order.vehicleId === vehicleId && order.mileage === input.mileage && (order.concern || "") === plannedConcern);
        if (duplicate) return { ok: true, orderId: duplicate.id, error: null, warning: vinText ? vinCheckWarning(vinText) : null };
        const id = uid("ro");
        const who = namedActor(state);
        const openedLine = entry(who, { kind: "note", field: "opened", before: "", after: who?.name ?? "", text: `Repair order opened by ${who?.name ?? "the desk"}.` });
        const reasonText = "text" in prepared ? prepared.text : "";
        const override = below && manager && lastVisit
          ? entry(manager, { kind: "mileage-override", field: "mileage", before: "", after: String(input.mileage), reason: reasonText, text: mileageInOverrideText(input.mileage, lastVisit, reasonText) })
          : null;
        const order: RepairOrder = {
          id,
          number: nextOrderNumber(draft),
          openedOn: today(),
          openedAt,
          promiseTime: input.promiseTime,
          status: "open",
          bay: "dispatch",
          advisorId: input.advisorId,
          customerId,
          vehicleId,
          concern: concernFromJobs(jobs),
          jobs,
          wa: blankWa(),
          mileage: input.mileage,
          mileageOut: input.mileageOut ?? null,
          fees: draft.settings.fees.map((line) => ({ ...line })),
          taxRate: draft.settings.taxRate,
          labor: [],
          parts: [],
          invoicedOn: null,
          stockApplied: false,
          inspection: blankSheet(draft.techs[0]?.id ?? ""),
          closeType: null,
          closeNote: "",
          closedBy: "",
          closedById: "",
          closedAt: null,
          droppedFeesNote: "",
          history: [openedLine, transferNote, override].filter((row): row is RoHistoryEntry => Boolean(row)),
          payments: [],
        };
        set({ ...draft, orders: [order, ...draft.orders], focusOrderId: id });
        return { ok: true, orderId: id, error: null, warning: vinText ? vinCheckWarning(vinText) : null };
      },
      updateOpenVin: (orderId, vin, confirmTransfer, transferReasonText) => {
        if (!roWritesEnabled()) return { ok: false, error: RO_WRITE_REFUSAL, warning: null };
        const state = get();
        const order = state.orders.find((row) => row.id === orderId);
        if (!order) return { ok: false, error: "That repair order is not on this store.", warning: null };
        if (lockedOrder(order)) return { ok: false, error: "This repair order is closed and can't be changed.", warning: null };
        const claim = applyVinClaim(state, { vin, customerId: order.customerId, confirm: confirmTransfer === true, reason: transferReasonText, orderId });
        if (!claim.ok) return { ok: false, error: claim.error, warning: claim.warning, needsTransfer: claim.needsTransfer };
        set(claim.state);
        const visit = { excludeOrderId: order.id, openedAt: order.openedAt, openedOn: order.openedOn, number: order.number, storeId: state.activeStoreId };
        const linked = claim.state.vehicles.find((row) => row.id === claim.vehicleId);
        const floor = mileageFloorMessage(order.mileage, lastVisitMileage(shopsFrom(claim.state), linked, visit));
        return { ok: true, error: null, warning: [claim.warning, floor].filter(Boolean).join(" ") || null };
      },
      moveWorkToJob: (orderId, kind, lineId, jobId) =>
        !roWritesEnabled() ? undefined : set((state) => {
          const who = matchedStaff(state);
          return {
            orders: mapOrder(state.orders, orderId, (order) => {
              if (lockedOrder(order)) return order;
              const actor = deskActor(state);
              if (actor !== "advisor" && actor !== "service-manager") return order;
              const target = order.jobs.find((job) => job.id === jobId && !job.needsAssignment);
              if (!target) return order;
              if (kind === "labor") {
                const line = order.labor.find((row) => row.id === lineId);
                if (!line || line.jobId === jobId) return order;
                const from = order.jobs.find((job) => job.id === line.jobId);
                const next = {
                  ...order,
                  labor: order.labor.map((row) => (row.id === lineId ? { ...row, jobId } : row)),
                };
                return settleAssignment(appendHistory(next, entry(who, {
                  kind: "note",
                  field: "jobId",
                  before: line.jobId ?? "",
                  after: jobId,
                  text: `Moved labor ${line.opcode || "labor"} from line ${from?.code ?? "unassigned"} to line ${target.code} by ${who?.name || "the desk"}`,
                })));
              }
              const line = order.parts.find((row) => row.id === lineId);
              if (!line || line.jobId === jobId) return order;
              const from = order.jobs.find((job) => job.id === line.jobId);
              const next = {
                ...order,
                parts: order.parts.map((row) => (row.id === lineId ? { ...row, jobId } : row)),
              };
              return settleAssignment(appendHistory(next, entry(who, {
                kind: "note",
                field: "jobId",
                before: line.jobId ?? "",
                after: jobId,
                text: `Moved part ${line.number || "part"} from line ${from?.code ?? "unassigned"} to line ${target.code} by ${who?.name || "the desk"}`,
              })));
            }),
          };
        }),
      setAppointmentStatus: (id, status) => {
        const state = get();
        const knownStatus = new Set(["scheduled", "arrived", "in_shop", "no_show", "cancelled"]);
        if (!knownStatus.has(status)) return { ok: false, error: "That status is not on this desk." };
        const current = state.appointments.find((row) => row.id === id);
        if (!current) return { ok: false, error: "That appointment is not on this store." };
        if (ownStoreError(state)) return { ok: false, error: ownStoreError(state) };
        if (current.status === status) return { ok: true, error: null };
        if (current.date < today() && !pastStatusAllowed(status)) return { ok: false, error: PAST_STATUS_ONLY };
        if (current.status === "cancelled" || status === "cancelled") return { ok: false, error: "This appointment is cancelled." };
        const who = namedActor(state);
        if (!who || !rosterEditor(state)) return { ok: false, error: rosterEditorError(state) ?? "Choose who is working." };
        const customerName = state.customers.find((row) => row.id === current.customerId)?.name ?? "Customer";
        const sentence = appointmentStatusSentence(current, status, customerName);
        const field = status === "no_show" ? "No-show" : status === "scheduled" ? "Put back" : status === "arrived" ? "Arrived" : "Appointment status";
        set((next) => ({
          appointments: next.appointments.map((row) => (row.id === id ? { ...row, status } : row)),
          customers: adjustNoShows(next.customers, noShowChanges(current.status, status, current.customerId, current.customerId)),
          settingsLog: [...(next.settingsLog ?? []), settingsChange(who, field, current.status, sentence)],
        }));
        return { ok: true, error: null };
      },
      moveAppointment: (id, patch, confirmOverride = false, closeReason) => {
        const state = get();
        if (foreignField(patch, MOVE_FIELDS)) return { ok: false, error: "That field is not on an appointment." };
        const moving = state.appointments.find((row) => row.id === id);
        if (patch.date && patch.date !== moving?.date) {
          const dateError = appointmentDateError(patch.date, state.settings.scheduling);
          if (dateError) return { ok: false, error: dateError };
        }
        const who = namedActor(state);
        if (!who || !rosterEditor(state)) return { ok: false, error: rosterEditorError(state) ?? "Choose who is working." };
        const current = state.appointments.find((row) => row.id === id);
        if (!current) return { ok: false, error: "That appointment is not on this store." };
        if (current.status === "cancelled") return { ok: false, error: CANCELLED_LOCKED };
        const techId = patch.techId || current.techId;
        const staffError = staffBlockMessage(
          state.techs.some((tech) => tech.id === techId),
          state.advisors.some((advisor) => advisor.id === current.advisorId),
        );
        if (staffError) return { ok: false, error: staffError };
        if (ownStoreError(state)) return { ok: false, error: ownStoreError(state) };
        if (current.date < today()) return { ok: false, error: PAST_ONLY };
        if (patch.minutes !== undefined && visitLengthError(patch.minutes)) return { ok: false, error: visitLengthError(patch.minutes) ?? "That length is not on this desk." };
        const minutes = patch.minutes === undefined ? current.minutes : patch.minutes;
        const time = patch.time === undefined ? current.time : patch.time;
        const date = patch.date && /^\d{4}-\d{2}-\d{2}$/.test(patch.date) ? patch.date : current.date;
        const scheduleChanged = date !== current.date || time !== current.time || minutes !== current.minutes;
        if (scheduleChanged) {
          const timeError = visitTimeError(state.settings.scheduling, date, time);
          if (timeError) return { ok: false, error: timeError };
        }
        const pastClose = scheduleChanged && visitRunsPastClose(state.settings.scheduling, date, time, minutes);
        if (pastClose && deskActor(state) !== "service-manager") return { ok: false, error: pastCloseMessage(state.settings.scheduling, date) };
        const closeNote = pastClose ? typedCloseReason(closeReason) : null;
        if (pastClose && !closeNote) return { ok: false, error: PAST_CLOSE_REASON, needsCloseReason: true };
        const rawLineBlock = minutesFromLineHours(current.lines);
        const lineBlock = rawLineBlock !== null ? snapBlockMinutes(rawLineBlock) : null;
        const useBlock = minutes !== current.minutes || typeof current.lengthOverrideMinutes === "number" || lineBlock !== null;
        const capacity = assessAppointment({
          scheduling: state.settings.scheduling,
          advisors: state.advisors,
          techs: state.techs,
          appointments: state.appointments,
          laborOps: state.laborOps,
          proposal: {
            date,
            time,
            minutes,
            advisorId: current.advisorId,
            techId,
            laborOpIds: current.laborOpIds ?? [],
            laborHours: useBlock ? minutes / 60 : undefined,
            ignoreId: id,
          },
        });
        if (capacity.blocked) return { ok: false, error: capacity.blocked };
        const stretched = minutes > current.minutes;
        const doubleBooked = stretched && sameAdvisorOverlap(state.appointments, { id, date, time, minutes, advisorId: current.advisorId });
        const advisorName = state.advisors.find((row) => row.id === current.advisorId)?.name ?? "This advisor";
        const doubleWarning = `${advisorName} already has a visit in that stretch. Keeping both double-books the advisor.`;
        const techName = state.techs.find((row) => row.id === techId)?.name ?? "";
        if (capacity.warning && confirmOverride !== true) {
          return { ok: false, error: null, warning: advisorBookingNote(capacity, techName ? { techName, date } : undefined), needsOverride: true };
        }
        if (doubleBooked && confirmOverride !== true) {
          return { ok: false, error: null, warning: doubleWarning, needsOverride: true, needsDoubleBook: true };
        }
        const techNameOf = (tech: string) => state.techs.find((row) => row.id === tech)?.name ?? "No technician";
        const customerName = state.customers.find((row) => row.id === current.customerId)?.name ?? "Customer";
        const moved = current.date !== date || current.time !== time || current.techId !== techId;
        const resized = current.minutes !== minutes;
        const moveSentence = `Moved ${customerName} from ${visitLabel(current.date, current.time)} with ${techNameOf(current.techId)} to ${visitLabel(date, time)} with ${techNameOf(techId)}`;
        const lengthSentence = `Length: ${lengthLabel(current.minutes)} → ${lengthLabel(minutes)} for ${customerName}`;
        const logged = [
          ...(moved ? [settingsChange(who, "Move appointment", "", moveSentence)] : []),
          ...(resized ? [settingsChange(who, "Length", "", lengthSentence)] : []),
        ];
        set((next) => ({
          appointments: next.appointments.map((row) => {
            if (row.id !== id || row.status === "cancelled") return row;
            const dragged = minutes !== row.minutes;
            const matchesLines = lineBlock !== null && minutes === lineBlock;
            return {
              ...row,
              minutes,
              time,
              date,
              techId,
              lengthOverrideMinutes: dragged ? (matchesLines ? null : minutes) : row.lengthOverrideMinutes,
            };
          }),
          settingsLog: logged.length === 0 ? next.settingsLog : [...(next.settingsLog ?? []), ...logged],
        }));
        const movedRow = { ...current, date, time, techId };
        const capacityOverride = capacity.warning ? logOverride(capacity, id, movedRow) : null;
        const closeOverride = pastClose && closeNote ? logReasonOverride("past-close", id, movedRow, closeNote) : null;
        const doubleOverride = doubleBooked ? logReasonOverride("double-book", id, movedRow, doubleWarning) : null;
        return { ok: true, error: null, overrideId: doubleOverride ?? closeOverride ?? capacityOverride };
      },
      updateAppointment: (id, patch, closeReason, confirmDoubleBook = false, confirmOverride = false) => {
        const state = get();
        const current = state.appointments.find((row) => row.id === id);
        if (!current) return { ok: false, error: "That appointment is not on this store." };
        if (current.status === "cancelled") return { ok: false, error: CANCELLED_LOCKED };
        if (foreignField(patch, UPDATE_FIELDS)) return { ok: false, error: "That field is not on an appointment." };
        if (patch.status === "cancelled") return { ok: false, error: "Cancel an appointment from the cancel button." };
        if (patch.customerId !== undefined && !String(patch.customerId).trim()) return { ok: false, error: "Choose a customer." };
        if (patch.customerId && !state.customers.some((row) => row.id === patch.customerId)) {
          return { ok: false, error: "That customer is not on this store." };
        }
        if (patch.vehicleId !== undefined && !state.vehicles.some((row) => row.id === patch.vehicleId)) {
          return { ok: false, error: "That vehicle is not on this store." };
        }
        if (patch.lane !== undefined && !state.settings.scheduling.transportOptions.some((row) => row.id === patch.lane)) {
          return { ok: false, error: "That lane is not on this store." };
        }
        if (Array.isArray(patch.laborOpIds)) {
          const linesOwnOps = Array.isArray(patch.lines) && minutesFromLineHours(patch.lines) !== null;
          if (!linesOwnOps && new Set(patch.laborOpIds).size !== patch.laborOpIds.length) return { ok: false, error: "That labor operation is listed twice." };
          if (patch.laborOpIds.some((opId) => !state.laborOps.some((op) => op.id === opId))) {
            return { ok: false, error: "That labor operation is not on this store." };
          }
        }
        const pastError = pastFieldChangeError(current, patch);
        if (pastError) return { ok: false, error: pastError };
        if (patch.minutes !== undefined && visitLengthError(patch.minutes)) return { ok: false, error: visitLengthError(patch.minutes) ?? "That length is not on this desk." };
        if (Array.isArray(patch.lines)) {
          const concerns = patch.lines.map((line) => cleanFreeText(line.concern).trim()).filter(Boolean);
          if (concerns.length === 0) return { ok: false, error: "Add a concern." };
          const stored = storedLaborLines(patch.lines, state.laborOps);
          if (!stored.ok) return { ok: false, error: stored.error };
          patch = { ...patch, lines: stored.lines };
        }
        if (patch.date && patch.date !== current.date) {
          const dateError = appointmentDateError(patch.date, state.settings.scheduling);
          if (dateError) return { ok: false, error: dateError };
        }
        if (patch.advisorId === "") return { ok: false, error: "Choose an advisor." };
        const staffError = staffBlockMessage(
          state.techs.some((tech) => tech.id === (patch.techId || current.techId)),
          state.advisors.some((advisor) => advisor.id === (patch.advisorId || current.advisorId)),
        );
        if (staffError) return { ok: false, error: staffError };
        const editKeys = ["time", "date", "techId", "advisorId", "customerId", "concern", "lines", "vin", "minutes", "vehicleId", "lane", "laborOpIds", "lengthOverrideMinutes"] as const;
        const editsSomething = editKeys.some((key) => patch[key] !== undefined);
        const statusChange = Boolean(patch.status && patch.status !== current.status);
        if ((editsSomething || statusChange) && (!namedActor(state) || !rosterEditor(state))) {
          return { ok: false, error: rosterEditorError(state) ?? "Choose who is working." };
        }
        if (current.status === "no_show" && patch.customerId && patch.customerId !== current.customerId) {
          return { ok: false, error: "A no-show stays with the customer who missed the visit." };
        }
        const knownStatus = new Set(["scheduled", "arrived", "in_shop", "no_show"]);
        if (patch.status && !knownStatus.has(patch.status)) return { ok: false, error: "That status is not on this desk." };
        if (current.date < today() && patch.status && patch.status !== current.status && !pastStatusAllowed(patch.status)) {
          return { ok: false, error: PAST_STATUS_ONLY };
        }
        if (ownStoreError(state)) return { ok: false, error: ownStoreError(state) };
        if (patch.lengthOverrideMinutes != null) {
          const rawOverride = patch.lengthOverrideMinutes as unknown;
          if (typeof rawOverride !== "number" || visitLengthError(rawOverride)) {
            return { ok: false, error: "That length override is not on this desk." };
          }
        }
        if (Array.isArray(patch.lines) && patch.lines.some((line) => line.laborOpId && !cleanFreeText(line.concern).trim())) {
          return { ok: false, error: "Add a concern for this labor op." };
        }
        const lineConcerns = Array.isArray(patch.lines) && patch.lines.some((line) => concernBody(line.concern));
        const concernError = appointmentConcernError(patch.lines, patch.concern, lineConcerns);
        if (concernError) return { ok: false, error: concernError };
        const rawLineMinutes = Array.isArray(patch.lines) ? minutesFromLineHours(linesThatSetLength(patch.lines)) : null;
        const explicitOverride = typeof patch.lengthOverrideMinutes === "number" ? patch.lengthOverrideMinutes : null;
        const typedMinutes = typeof patch.minutes === "number" ? patch.minutes : null;
        const minutesOnly = typedMinutes !== null && explicitOverride === null && rawLineMinutes == null;
        const editedBlock = minutesOnly && typedMinutes !== null
          ? { minutes: typedMinutes, override: explicitOverride }
          : Array.isArray(patch.lines) || patch.lengthOverrideMinutes !== undefined
            ? blockAfterLineEdit(current.minutes, rawLineMinutes, explicitOverride)
            : { minutes: typedMinutes ?? current.minutes, override: explicitOverride };
        if (rawLineMinutes !== null && typedMinutes !== null && explicitOverride === null && typedMinutes !== editedBlock.minutes) {
          return { ok: false, error: "That length is not on this desk." };
        }
        const effectiveDate = patch.date && /^\d{4}-\d{2}-\d{2}$/.test(patch.date) ? patch.date : current.date;
        const effectiveTime = patch.time !== undefined ? patch.time : current.time;
        const effectiveMinutes = editedBlock.minutes;
        const keptOverride = editedBlock.override;
        const touchesLength = Array.isArray(patch.lines) || typeof patch.minutes === "number" || patch.lengthOverrideMinutes !== undefined;
        if (touchesLength && visitLengthError(effectiveMinutes)) {
          return { ok: false, error: visitLengthError(effectiveMinutes) ?? "That length is not on this desk." };
        }
        const scheduleChanged = effectiveDate !== current.date || effectiveTime !== current.time || effectiveMinutes !== current.minutes;
        if (scheduleChanged && current.date >= today()) {
          const timeError = visitTimeError(state.settings.scheduling, effectiveDate, effectiveTime);
          if (timeError) return { ok: false, error: timeError };
        }
        const pastClose = scheduleChanged && current.date >= today() && visitRunsPastClose(state.settings.scheduling, effectiveDate, effectiveTime, effectiveMinutes);
        if (pastClose && deskActor(state) !== "service-manager") {
          return { ok: false, error: pastCloseMessage(state.settings.scheduling, effectiveDate) };
        }
        const closeNote = pastClose ? typedCloseReason(closeReason) : null;
        if (pastClose && !closeNote) {
          return { ok: false, error: PAST_CLOSE_REASON, needsCloseReason: true };
        }
        const judged = assessAppointment({
          scheduling: state.settings.scheduling,
          advisors: state.advisors,
          techs: state.techs,
          appointments: state.appointments,
          laborOps: state.laborOps,
          proposal: {
            date: effectiveDate,
            time: effectiveTime,
            minutes: effectiveMinutes,
            advisorId: patch.advisorId || current.advisorId,
            techId: patch.techId || current.techId,
            laborOpIds: Array.isArray(patch.laborOpIds) ? patch.laborOpIds : current.laborOpIds ?? [],
            laborHours: minutesOnly || typeof explicitOverride === "number" || rawLineMinutes !== null
              ? (minutesOnly && Array.isArray(patch.laborOpIds)
                ? Math.max(effectiveMinutes / 60, patch.laborOpIds.reduce((sum, id) => sum + (state.laborOps.find((op) => op.id === id)?.hours ?? 0), 0))
                : effectiveMinutes / 60)
              : undefined,
            ignoreId: id,
          },
        });
        if (judged.blocked) return { ok: false, error: judged.blocked };
        const nextCustomerId = patch.customerId || current.customerId;
        const nextVehicleId = patch.vehicleId || current.vehicleId;
        if ((patch.customerId && patch.customerId !== current.customerId) || (patch.vehicleId && patch.vehicleId !== current.vehicleId)) {
          const vehicle = state.vehicles.find((row) => row.id === nextVehicleId);
          if (!vehicle || vehicle.customerId !== nextCustomerId) {
            return { ok: false, error: "That vehicle belongs to another customer." };
          }
        }
        if (patch.vin != null && typeof patch.vin !== "string") return { ok: false, error: "Enter a 17-character VIN." };
        const nextVin = patch.vin === undefined ? current.vin : patch.vin;
        const vinError = typeof nextVin === "string" && nextVin.trim() ? vinScheduleError(nextVin) : null;
        if (vinError) return { ok: false, error: vinError };
        if (typeof nextVin === "string" && nextVin.trim() && !sameVin(nextVin, current.vin)) {
          const owner = state.vehicles.find((row) => currentVehicle(row) && sameVin(row.vin, nextVin));
          const customerId = patch.customerId || current.customerId;
          if (owner && owner.customerId !== customerId) {
            return { ok: false, error: "That VIN belongs to another customer. Transfer it from the booking desk." };
          }
        }
        const lengthened = effectiveMinutes > current.minutes;
        const clockMoved = effectiveDate !== current.date || effectiveTime !== current.time;
        const advisorMoved = patch.advisorId !== undefined && patch.advisorId !== current.advisorId;
        const nextAdvisorId = patch.advisorId || current.advisorId;
        const overlappedBefore = sameAdvisorOverlap(state.appointments, current);
        const overlapsNow = sameAdvisorOverlap(state.appointments, {
          id: current.id,
          date: effectiveDate,
          time: effectiveTime,
          minutes: effectiveMinutes,
          advisorId: nextAdvisorId,
        });
        const doubleBooked = !overlappedBefore && overlapsNow && (lengthened || clockMoved || advisorMoved);
        const advisorName = state.advisors.find((row) => row.id === nextAdvisorId)?.name ?? "This advisor";
        const doubleWarning = `${advisorName} already has a visit in that stretch. Keeping both double-books the advisor.`;
        if (doubleBooked && confirmDoubleBook !== true) {
          return { ok: false, error: null, warning: doubleWarning, needsDoubleBook: true };
        }
        const techName = state.techs.find((tech) => tech.id === (patch.techId || current.techId))?.name ?? "";
        if ((lengthened || clockMoved) && overrideReason(judged) === "tech-hours" && confirmOverride !== true) {
          return { ok: false, error: null, warning: advisorBookingNote(judged, techName ? { techName, date: effectiveDate } : undefined), needsOverride: true };
        }
        const who = namedActor(state);
        set((state) => {
          const current = state.appointments.find((row) => row.id === id);
          const requested = patch.status ?? current?.status ?? "scheduled";
          const nextStatus = !current || current.status === "cancelled" || requested === "cancelled" ? (current?.status ?? "scheduled") : requested;
          return {
          appointments: state.appointments
            .map((row) => {
              if (row.id !== id) return row;
              const minutes = effectiveMinutes;
              const time = patch.time && /^\d{2}:(00|30)$/.test(patch.time) ? patch.time : row.time;
              const date = patch.date && /^\d{4}-\d{2}-\d{2}$/.test(patch.date) ? patch.date : row.date;
              const concernOnly = typeof patch.concern === "string" && !(Array.isArray(patch.lines) && patch.lines.length > 0)
                ? concernBody(patch.concern)
                : null;
              const editedLines = Array.isArray(patch.lines)
                ? patch.lines.map((line, index) => ({
                    id: line.id || uid("al"),
                    code: lineLetter(index),
                    concern: concernBody(line.concern),
                    laborOpId: line.laborOpId,
                    hours: typeof line.hours === "number" && Number.isFinite(line.hours) ? roundLaborHours(line.hours) : line.hours,
                  })).filter((line) => line.concern)
                : [];
              const currentConcerns = row.lines.map((line) => line.concern).filter(Boolean);
              const sameLines = Array.isArray(patch.lines) && editedLines.length === currentConcerns.length && editedLines.every((line, index) => {
                const current = row.lines.filter((item) => item.concern)[index];
                return line.concern === currentConcerns[index] && line.laborOpId === current?.laborOpId && line.hours === current?.hours;
              });
              const sameConcern = concernOnly !== null && (
                concernOnly === row.concern
                || concernOnly === row.lines[0]?.concern
                || concernOnly === concernFromLines(row.lines)
              );
              const lines = Array.isArray(patch.lines)
                ? (sameLines ? row.lines : editedLines)
                : concernOnly && !sameConcern
                  ? [{ id: row.lines[0]?.id || uid("al"), code: row.lines[0]?.code || "A", concern: concernOnly }]
                  : row.lines;
              const kept = lines.map((line, index) => ({ ...line, code: lineLetter(index) }));
              const vehicleId = patch.vehicleId || row.vehicleId;
              const vehicleChanged = Boolean((patch.customerId && patch.customerId !== row.customerId) || (patch.vehicleId && patch.vehicleId !== row.vehicleId));
              const nextVin = patch.vin !== undefined
                ? patch.vin
                : vehicleChanged
                  ? (state.vehicles.find((item) => item.id === vehicleId)?.vin ?? "")
                  : row.vin;
              const vin = normalizeVin(nextVin);
              const laborOpIds = Array.isArray(patch.laborOpIds) ? patch.laborOpIds : row.laborOpIds ?? [];
              const lane = patch.lane === undefined ? row.lane : patch.lane;
              const status = patch.status ?? row.status;
              return {
                ...row,
                minutes,
                lengthOverrideMinutes: typeof keptOverride === "number" ? keptOverride : null,
                time,
                date,
                lines: kept,
                concern: Array.isArray(patch.lines) ? concernFromLines(kept) : (concernFromLines(kept) || row.concern),
                vin,
                laborOpIds,
                vehicleId,
                lane,
                status,
                techId: patch.techId || row.techId,
                advisorId: patch.advisorId || row.advisorId,
                customerId: patch.customerId || row.customerId,
                cancelHistory: row.cancelHistory,
                id: row.id,
                orderId: row.orderId,
              };
            })
            .sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time)),
          customers: current
            ? adjustNoShows(state.customers, noShowChanges(current.status, nextStatus, current.customerId, current.customerId))
            : state.customers,
          settingsLog: current && who
            ? [...(state.settingsLog ?? []), ...appointmentEditRows(who, current, patch, nextStatus, state)]
            : state.settingsLog,
          };
        });
        const closeOverride = pastClose && closeNote ? logReasonOverride("past-close", id, {
          customerId: current.customerId,
          date: patch.date || current.date,
          time: patch.time || current.time,
          techId: patch.techId || current.techId,
          advisorId: patch.advisorId || current.advisorId,
        }, closeNote) : null;
        const capacityOverride = judged.warning ? logOverride(judged, id, {
          customerId: current.customerId,
          date: effectiveDate,
          time: effectiveTime,
          techId: patch.techId || current.techId,
          advisorId: patch.advisorId || current.advisorId,
        }) : null;
        const doubleOverride = doubleBooked ? logReasonOverride("double-book", id, {
          customerId: current.customerId,
          date: effectiveDate,
          time: effectiveTime,
          techId: patch.techId || current.techId,
          advisorId: nextAdvisorId,
        }, doubleWarning) : null;
        return { ok: true, error: null, overrideId: doubleOverride ?? closeOverride ?? capacityOverride };
      },
      addAppointment: (input, id, closeReason, audited) => {
        const state = get();
        if (foreignField(input, ADD_FIELDS)) return "";
        if (!input.customerId || !state.customers.some((row) => row.id === input.customerId)) return "";
        const owned = state.vehicles.find((row) => row.id === input.vehicleId);
        if (!owned || owned.customerId !== input.customerId) return "";
        if (appointmentDateError(input.date || "", state.settings.scheduling)) return "";
        if (ownStoreError(state)) return "";
        if (staffBlockMessage(
          state.techs.some((tech) => tech.id === input.techId),
          state.advisors.some((advisor) => advisor.id === input.advisorId),
        )) return "";
        if (input.lengthOverrideMinutes != null && visitLengthError(input.lengthOverrideMinutes)) return "";
        const prepared = storedLaborLines(input.lines ?? [], state.laborOps);
        if (!prepared.ok) return "";
        if (prepared.lines.some((line) => line.laborOpId && !cleanFreeText(line.concern).trim())) return "Add a concern for this labor op.";
        const addConcernError = appointmentConcernError(prepared.lines, input.concern, prepared.lines.some((line) => concernBody(line.concern)));
        if (addConcernError) return addConcernError;
        input = { ...input, lines: prepared.lines };
        const finalMinutes = blockMinutes(input) ?? 60;
        if (visitTimeError(state.settings.scheduling, input.date || "", input.time || "")) return "";
        if (visitLengthError(finalMinutes)) return "";
        const fromLines = minutesFromLineHours(input.lines ?? []);
        const hasOverride = typeof input.lengthOverrideMinutes === "number" && Number.isFinite(input.lengthOverrideMinutes);
        const judged = assessAppointment({
          scheduling: state.settings.scheduling,
          advisors: state.advisors,
          techs: state.techs,
          appointments: state.appointments,
          laborOps: state.laborOps,
          proposal: {
            date: input.date || today(),
            time: input.time,
            minutes: finalMinutes,
            advisorId: input.advisorId,
            techId: input.techId,
            laborOpIds: input.laborOpIds ?? [],
            laborHours: hasOverride || fromLines !== null ? finalMinutes / 60 : undefined,
          },
        });
        const pastClose = visitRunsPastClose(state.settings.scheduling, input.date || "", input.time || "", finalMinutes);
        if (pastClose && deskActor(state) !== "service-manager") return pastCloseMessage(state.settings.scheduling, input.date || "");
        if (audited !== AUDITED_ADD && (judged.blocked || judged.warning)) return "";
        const closeNote = pastClose ? typedCloseReason(closeReason) : null;
        if (pastClose && !closeNote) return "";
        if (input.lane === "" || (input.lane !== undefined && !state.settings.scheduling.transportOptions.some((row) => row.id === input.lane))) return "";
        const lineSized = minutesFromLineHours(input.lines ?? []);
        if (Array.isArray(input.laborOpIds)) {
          if (lineSized === null && new Set(input.laborOpIds).size !== input.laborOpIds.length) return "";
          if (input.laborOpIds.some((opId) => !state.laborOps.some((op) => op.id === opId))) return "";
        }
        const appointmentId = id ?? uid("ap");
        const who = namedActor(state);
        if (!who || !rosterEditor(state)) return "";
        if (input.vin != null && typeof input.vin !== "string") return "";
        const typedVin = normalizeVin(typeof input.vin === "string" ? input.vin : "");
        const takenByOther = Boolean(typedVin) && state.vehicles.some((row) => sameVin(row.vin, typedVin) && row.customerId !== input.customerId);
        const vin = takenByOther ? normalizeVin(owned.vin) : typedVin;
        if (vin && vinScheduleError(vin)) return "";
        set((state) => {
          const raw = input.lines?.length ? input.lines : [{ id: "", code: "A", concern: input.concern }];
          const lines = raw
            .map((line, index) => ({
              id: line.id || uid("al"),
              code: lineLetter(index),
              concern: concernBody(line.concern),
              laborOpId: line.laborOpId,
              hours: line.hours,
            }))
            .filter((line) => line.concern)
            .map((line, index) => ({ ...line, code: lineLetter(index) }));
          const kept = lines.length > 0 ? lines : [{ id: uid("al"), code: "A", concern: concernBody(input.concern) }];
          let vehicleId = input.vehicleId;
          let vehicles = state.vehicles;
          const selected = state.vehicles.find((row) => row.id === input.vehicleId);
          if (selected && isFullVin(vin) && !sameVin(selected.vin, vin) && !state.vehicles.some((row) => sameVin(row.vin, vin)) && !vehicleWriterError(state)) {
            vehicleId = uid("v");
            vehicles = [{
              id: vehicleId,
              customerId: selected.customerId,
              year: selected.year,
              make: selected.make,
              model: selected.model,
              vin,
              ownership: [firstOwnership(selected.customerId, now().toISOString(), namedActor(state))],
            }, ...state.vehicles];
          }
          const row: Appointment = {
            ...input,
            vehicleId,
            date: input.date || today(),
            time: input.time,
            minutes: finalMinutes,
            lengthOverrideMinutes: typeof input.lengthOverrideMinutes === "number" ? input.lengthOverrideMinutes : null,
            lines: kept,
            concern: concernFromLines(kept),
            vin,
            laborOpIds: input.laborOpIds ?? [],
            lane: normalizeLane(input.lane, state.settings.scheduling.transportOptions),
            id: appointmentId,
            status: "scheduled",
            orderId: null,
          };
          return {
            vehicles,
            appointments: [...state.appointments, row].sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time)),
            settingsLog: [...(state.settingsLog ?? []), settingsChange(who, "Appointment", "", `Booked ${visitLabel(row.date, row.time)} for ${state.customers.find((customer) => customer.id === row.customerId)?.name ?? "Customer"} with ${state.advisors.find((advisor) => advisor.id === row.advisorId)?.name ?? "Advisor"}`)],
          };
        });
        if (pastClose && closeNote) {
          logReasonOverride("past-close", appointmentId, {
            customerId: input.customerId,
            date: input.date || today(),
            time: input.time,
            techId: input.techId,
            advisorId: input.advisorId,
          }, closeNote);
        }
        return appointmentId;
      },
      saveAdvisorAppointment: (input, existingId, confirmTransfer, transferReasonText, closeReason, confirmDoubleBook = false, confirmOverride = false) => {
        const state = get();
        if (ownStoreError(state)) return { ok: false, appointmentId: "", overrideId: null, error: ownStoreError(state) };
        if (!namedActor(state) || !rosterEditor(state)) {
          return { ok: false, appointmentId: "", overrideId: null, error: rosterEditorError(state) ?? "Choose who is working." };
        }
        if (existingId && !state.appointments.some((row) => row.id === existingId)) {
          return { ok: false, appointmentId: existingId, overrideId: null, error: "That appointment is not on this store." };
        }
        const existing = existingId ? state.appointments.find((row) => row.id === existingId) : undefined;
        if (existing && existing.status === "cancelled") {
          return { ok: false, appointmentId: existing.id, overrideId: null, error: CANCELLED_LOCKED };
        }
        const staffError = staffBlockMessage(
          state.techs.some((tech) => tech.id === input.techId),
          state.advisors.some((advisor) => advisor.id === input.advisorId),
        );
        if (staffError) return { ok: false, appointmentId: "", overrideId: null, error: staffError };
        const vehicleError = vehicleBookingError(state, input.customerId, input.vehicleId);
        if (vehicleError) return { ok: false, appointmentId: "", overrideId: null, error: vehicleError };
        const concernError = bookingConcernError(input.lines, input.concern);
        if (concernError) return { ok: false, appointmentId: "", overrideId: null, error: concernError };
        if (Array.isArray(input.lines) && input.lines.length > 0 && !input.lines.some((line) => line.concern.trim())) {
          return { ok: false, appointmentId: "", overrideId: null, error: "Add a concern." };
        }
        const storedLines = storedLaborLines(input.lines ?? [], state.laborOps);
        if (!storedLines.ok) return { ok: false, appointmentId: "", overrideId: null, error: storedLines.error };
        const rawSized = minutesFromLineHours(storedLines.lines.filter((line) => line.laborOpId));
        const sized = rawSized !== null ? snapBlockMinutes(rawSized) : null;
        if (input.lengthOverrideMinutes != null) {
          const rawOverride = input.lengthOverrideMinutes as unknown;
          if (typeof rawOverride !== "number" || visitLengthError(rawOverride)) {
            return { ok: false, appointmentId: "", overrideId: null, error: "That length override is not on this desk." };
          }
        }
        const override = typeof input.lengthOverrideMinutes === "number" ? input.lengthOverrideMinutes : null;
        const heldMinutes = existing && override == null && sized !== null ? Math.max(sized, existing.minutes) : (override ?? sized ?? input.minutes);
        input = {
          ...input,
          lines: storedLines.lines,
          minutes: heldMinutes,
          lengthOverrideMinutes: override,
          laborOpIds: sized !== null
            ? storedLines.lines.map((line) => line.laborOpId).filter((id): id is string => Boolean(id))
            : input.laborOpIds,
        };
        if (visitLengthError(input.minutes)) {
          return { ok: false, appointmentId: "", overrideId: null, error: visitLengthError(input.minutes) ?? "That length is not on this desk." };
        }
        if (existing) {
          const pastError = pastFieldChangeError(existing, input);
          if (pastError) return { ok: false, appointmentId: existing.id, overrideId: null, error: pastError };
          if (foreignField(input, UPDATE_FIELDS)) return { ok: false, appointmentId: existing.id, overrideId: null, error: "That field is not on an appointment." };
          if (input.status === "cancelled") return { ok: false, appointmentId: existing.id, overrideId: null, error: "Cancel an appointment from the cancel button." };
          if (input.status && !["scheduled", "arrived", "in_shop", "no_show"].includes(input.status)) {
            return { ok: false, appointmentId: existing.id, overrideId: null, error: "That status is not on this desk." };
          }
          if (existing.date < today() && input.status && input.status !== existing.status && !pastStatusAllowed(input.status)) {
            return { ok: false, appointmentId: existing.id, overrideId: null, error: PAST_STATUS_ONLY };
          }
          if (existing.status === "no_show" && input.customerId !== existing.customerId) {
            return { ok: false, appointmentId: existing.id, overrideId: null, error: "A no-show stays with the customer who missed the visit." };
          }
        }
        const pastStatusOnly = Boolean(existing && existing.date < today());
        const dateChanged = !existing || existing.date !== input.date;
        if (!pastStatusOnly && (!existing || dateChanged)) {
          const dateError = appointmentDateError(input.date || "", state.settings.scheduling);
          if (dateError) return { ok: false, appointmentId: "", overrideId: null, error: dateError };
        }
        const clockChanged = !existing || existing.date !== input.date || existing.time !== input.time || existing.minutes !== input.minutes;
        if (!pastStatusOnly && clockChanged) {
          const timeError = visitTimeError(state.settings.scheduling, input.date || existing?.date || "", input.time || "");
          if (timeError) return { ok: false, appointmentId: "", overrideId: null, error: timeError };
        }
        if (input.lane === "" || (input.lane !== undefined && !state.settings.scheduling.transportOptions.some((row) => row.id === input.lane))) {
          return { ok: false, appointmentId: "", overrideId: null, error: "That lane is not on this store." };
        }
        if (Array.isArray(input.laborOpIds)) {
          if (sized === null && new Set(input.laborOpIds).size !== input.laborOpIds.length) {
            return { ok: false, appointmentId: "", overrideId: null, error: "That labor operation is listed twice." };
          }
          if (input.laborOpIds.some((opId) => !state.laborOps.some((op) => op.id === opId))) {
            return { ok: false, appointmentId: "", overrideId: null, error: "That labor operation is not on this store." };
          }
        }
        const appointmentId = existingId ?? uid("ap");
        const result = pastStatusOnly ? null : assessAppointment({
          scheduling: state.settings.scheduling,
          advisors: state.advisors,
          techs: state.techs,
          appointments: state.appointments,
          laborOps: state.laborOps,
          proposal: {
            date: input.date,
            time: input.time,
            minutes: input.minutes,
            advisorId: input.advisorId,
            techId: input.techId,
            laborOpIds: input.laborOpIds ?? [],
            laborHours: override !== null || sized !== null ? (override ?? sized ?? input.minutes) / 60 : undefined,
            ignoreId: existingId,
          },
        });
        if (result?.blocked) return { ok: false, appointmentId: "", overrideId: null, error: result.blocked };
        const lengthened = Boolean(existing && input.minutes > existing.minutes);
        const clockMoved = Boolean(existing && (existing.date !== input.date || existing.time !== input.time));
        const advisorMoved = Boolean(existing && input.advisorId !== existing.advisorId);
        const overlappedBefore = existing ? sameAdvisorOverlap(state.appointments, existing) : false;
        const overlapsNow = existing ? sameAdvisorOverlap(state.appointments, {
          id: existing.id,
          date: input.date,
          time: input.time,
          minutes: input.minutes,
          advisorId: input.advisorId,
        }) : false;
        const doubleBooked = !overlappedBefore && overlapsNow && (lengthened || clockMoved || advisorMoved);
        const advisorName = state.advisors.find((row) => row.id === input.advisorId)?.name ?? "This advisor";
        const doubleWarning = `${advisorName} already has a visit in that stretch. Keeping both double-books the advisor.`;
        if (doubleBooked && confirmDoubleBook !== true) {
          return { ok: false, appointmentId: existing?.id ?? "", overrideId: null, error: null, warning: doubleWarning, needsDoubleBook: true };
        }
        if (Array.isArray(input.lines) && input.lines.some((line) => line.laborOpId && !cleanFreeText(line.concern).trim())) {
          return { ok: false, appointmentId: existing?.id ?? "", overrideId: null, error: "Add a concern for this labor op." };
        }
        const pastClose = !pastStatusOnly && clockChanged && visitRunsPastClose(state.settings.scheduling, input.date, input.time, input.minutes);
        if (pastClose && deskActor(state) !== "service-manager") {
          return { ok: false, appointmentId: "", overrideId: null, error: pastCloseMessage(state.settings.scheduling, input.date || existing?.date || "") };
        }
        const closeNote = pastClose ? typedCloseReason(closeReason) : null;
        if (pastClose && !closeNote) {
          return { ok: false, appointmentId: "", overrideId: null, error: PAST_CLOSE_REASON, needsCloseReason: true };
        }
        const vinText = normalizeVin(input.vin || "");
        let vehicleId = input.vehicleId;
        let claimState: ShopData | null = null;
        if (!pastStatusOnly && vinText) {
          const vinError = vinScheduleError(vinText);
          if (vinError) return { ok: false, appointmentId: "", overrideId: null, error: vinError };
          const selected = state.vehicles.find((row) => row.id === input.vehicleId);
          if (!selected || !sameVin(selected.vin, vinText) || !currentVehicle(selected)) {
            const claim = applyVinClaim(state, { vin: vinText, customerId: input.customerId, confirm: confirmTransfer === true, reason: transferReasonText, year: selected?.year, make: selected?.make, model: selected?.model });
            if (!claim.ok) return { ok: false, appointmentId: "", overrideId: null, error: claim.error, warning: claim.warning, needsTransfer: claim.needsTransfer };
            claimState = claim.state;
            vehicleId = claim.vehicleId;
          }
        }
        const snapshot = {
          vehicles: state.vehicles,
          orders: state.orders,
          ownershipLog: state.ownershipLog ?? [],
          appointments: state.appointments,
          customers: state.customers,
          settingsLog: state.settingsLog ?? [],
        };
        let editedOverride: string | null = null;
        try {
          if (claimState) set(claimState);
          appointmentCommitProbe?.();
          if (existingId) {
            const edited = get().updateAppointment(existingId, { ...input, vin: vinText, vehicleId }, closeNote ?? undefined, confirmDoubleBook === true, confirmOverride === true);
            if (!edited.ok) {
              if (edited.needsDoubleBook || edited.needsOverride) {
                set(snapshot);
                return {
                  ok: false,
                  appointmentId: existingId,
                  overrideId: null,
                  error: null,
                  warning: edited.warning ?? null,
                  needsDoubleBook: edited.needsDoubleBook,
                  needsOverride: edited.needsOverride,
                };
              }
              throw new Error(edited.error ?? "That appointment could not be saved.");
            }
            editedOverride = edited.overrideId ?? null;
          } else {
            const added = get().addAppointment({
              date: input.date,
              time: input.time,
              minutes: input.minutes,
              lengthOverrideMinutes: input.lengthOverrideMinutes,
              customerId: input.customerId,
              vehicleId,
              advisorId: input.advisorId,
              concern: input.concern,
              lines: input.lines,
              vin: vinText || input.vin,
              laborOpIds: input.laborOpIds,
              techId: input.techId,
              lane: input.lane,
            }, appointmentId, closeNote ?? undefined, AUDITED_ADD);
            if (!added || !get().appointments.some((row) => row.id === added)) throw new Error(added && !added.startsWith("ap-") ? added : "That appointment could not be saved.");
          }
        } catch (error) {
          set(snapshot);
          const message = error instanceof Error && error.message && !error.message.startsWith("probe:") ? error.message : "That appointment could not be saved.";
          return { ok: false, appointmentId: existingId ?? "", overrideId: null, error: message };
        }
        const overrideId = existingId ? editedOverride : (result ? logOverride(result, appointmentId, input) : null);
        const closeOverride = pastClose
          ? [...(get().overrides ?? [])].reverse().find((row) => row.appointmentId === appointmentId && row.reason === "past-close")?.id ?? null
          : null;
        const techName = state.techs.find((tech) => tech.id === input.techId)?.name ?? "";
        const note = result && !result.blocked ? advisorBookingNote(result, techName ? { techName, date: input.date } : undefined) : null;
        return { ok: true, appointmentId, overrideId: existingId ? editedOverride : (closeOverride ?? overrideId), error: null, warning: note };
      },
      saveNewCustomerAppointment: (input, confirmTransfer, transferReasonText, closeReason, confirmOverride = false) => {
        const state = get();
        const fail = (error: string, extra?: { needsTransfer?: boolean; warning?: string | null; needsCloseReason?: boolean; needsOverride?: boolean }) => ({
          ok: false as const, appointmentId: "", customerId: "", overrideId: null, error, warning: extra?.warning ?? null, needsTransfer: extra?.needsTransfer, needsCloseReason: extra?.needsCloseReason, needsOverride: extra?.needsOverride,
        });
        if (ownStoreError(state)) return fail(ownStoreError(state) ?? OWN_STORE);
        if (!namedActor(state) || !rosterEditor(state)) return fail(rosterEditorError(state) ?? "Choose who is working.");
        const name = asText(cleanFreeText(input.name), NAME_MAX);
        const make = asText(cleanFreeText(input.make), NAME_MAX);
        const model = asText(cleanFreeText(input.model), NAME_MAX);
        const plate = asText(cleanFreeText(input.plate ?? ""), 16);
        const phone = tenDigitPhone(input.phone ?? "");
        const email = dedupeKey(input.email ?? "").trim().toLowerCase();
        const year = Math.trunc(Number(input.year) || 0);
        const vinText = normalizeVin(typeof input.vin === "string" ? input.vin : "");
        if (Array.isArray(input.lines) && input.lines.some((line) => line.laborOpId && !cleanFreeText(line.concern).trim())) return fail("Add a concern for this labor op.");
        if (!phone) return fail("Enter a 10-digit phone number.");
        if (email.length > 120) return fail("Keep the email to 120 characters.");
        if (!name || !make || !model || !plate || year < 1980 || year > 2035) return fail("Add the name, phone, year, make, model, VIN, and plate.");
        const vinError = vinScheduleError(vinText);
        if (vinError) return fail(vinError);
        if (Array.isArray(input.lines) && !input.lines.some((line) => line.concern.trim()) && !input.concern?.trim()) return fail("Add a concern.");
        const preparedLines = storedLaborLines(input.lines ?? [], state.laborOps);
        if (!preparedLines.ok) return fail(preparedLines.error);
        if (preparedLines.lines.some((line) => line.laborOpId && !cleanFreeText(line.concern).trim())) return fail("Add a concern for this labor op.");
        const rawNew = minutesFromLineHours(preparedLines.lines);
        const newSized = rawNew !== null ? snapBlockMinutes(rawNew) : null;
        if (input.lengthOverrideMinutes != null) {
          const rawOverride = input.lengthOverrideMinutes as unknown;
          if (typeof rawOverride !== "number" || visitLengthError(rawOverride)) return fail("That length override is not on this desk.");
        }
        const newOverride = typeof input.lengthOverrideMinutes === "number" ? input.lengthOverrideMinutes : null;
        const minutes = newOverride ?? newSized ?? input.minutes;
        const laborOpIds = preparedLines.lines.some((line) => line.laborOpId)
          ? preparedLines.lines.map((line) => line.laborOpId).filter((id): id is string => Boolean(id))
          : input.laborOpIds ?? [];
        const dateError = appointmentDateError(input.date || "", state.settings.scheduling);
        if (dateError) return fail(dateError);
        const timeError = visitTimeError(state.settings.scheduling, input.date || "", input.time || "");
        if (timeError) return fail(timeError);
        const lengthError = visitLengthError(minutes);
        if (lengthError) return fail(lengthError);
        const pastClose = visitRunsPastClose(state.settings.scheduling, input.date, input.time, minutes);
        if (pastClose && deskActor(state) !== "service-manager") return fail(pastCloseMessage(state.settings.scheduling, input.date));
        const closeNote = pastClose ? typedCloseReason(closeReason) : null;
        if (pastClose && !closeNote) return fail(PAST_CLOSE_REASON, { needsCloseReason: true });
        const judged = assessAppointment({
          scheduling: state.settings.scheduling,
          advisors: state.advisors,
          techs: state.techs,
          appointments: state.appointments,
          laborOps: state.laborOps,
          proposal: {
            date: input.date,
            time: input.time,
            minutes,
            advisorId: input.advisorId,
            techId: input.techId,
            laborOpIds,
            laborHours: newOverride !== null || newSized !== null ? minutes / 60 : undefined,
          },
        });
        if (judged.blocked) return fail(judged.blocked);
        const staffError = staffBlockMessage(state.techs.some((tech) => tech.id === input.techId), state.advisors.some((advisor) => advisor.id === input.advisorId));
        if (staffError) return fail(staffError);
        if (!state.settings.scheduling.transportOptions.some((row) => row.id === input.lane)) return fail("That lane is not on this store.");
        const ownerVehicle = state.vehicles.find((row) => currentVehicle(row) && sameVin(row.vin, vinText));
        const newTechName = state.techs.find((row) => row.id === input.techId)?.name ?? "";
        const needsOverride = Boolean(judged.warning && confirmOverride !== true);
        const needsTransfer = Boolean(ownerVehicle && confirmTransfer !== true);
        if (needsOverride || needsTransfer) {
          const owner = ownerVehicle ? state.customers.find((row) => row.id === ownerVehicle.customerId) : undefined;
          return {
            ok: false,
            appointmentId: "",
            customerId: "",
            overrideId: null,
            error: null,
            warning: needsTransfer ? `This VIN is on file for ${owner?.name || "another customer"}. Transfer the vehicle to ${name}?` : advisorBookingNote(judged, newTechName ? { techName: newTechName, date: input.date } : undefined),
            needsTransfer,
            needsOverride,
          };
        }
        const customerId = uid("c");
        const who = namedActor(state);
        const customer = { id: customerId, name: name ?? "", phone, mobile: phone, email, noShows: 0 };
        let draft: ShopData = { ...state, customers: [customer, ...state.customers] };
        let vehicleId = uid("v");
        if (ownerVehicle) {
          const claim = applyVinClaim(draft, { vin: vinText, customerId, confirm: true, reason: transferReasonText, year, make: make ?? "", model: model ?? "" });
          if (!claim.ok) return fail(claim.error ?? "That VIN could not be transferred.", { needsTransfer: claim.needsTransfer, warning: claim.warning });
          draft = claim.state;
          vehicleId = claim.vehicleId;
        } else {
          draft = {
            ...draft,
            vehicles: [{
              id: vehicleId,
              customerId,
              year,
              make: make ?? "Ford",
              model: model ?? "",
              vin: vinText,
              plate: plate ?? "",
              ownership: [firstOwnership(customerId, now().toISOString(), who)],
            }, ...draft.vehicles],
          };
        }
        const snapshot = {
          customers: state.customers,
          vehicles: state.vehicles,
          orders: state.orders,
          ownershipLog: state.ownershipLog ?? [],
          appointments: state.appointments,
          settingsLog: state.settingsLog ?? [],
        };
        const appointmentId = uid("ap");
        try {
          set(draft);
          appointmentCommitProbe?.();
          const added = get().addAppointment({
            date: input.date,
            time: input.time,
            minutes,
            customerId,
            vehicleId,
            advisorId: input.advisorId,
            concern: input.concern,
            lines: preparedLines.lines.length ? preparedLines.lines : [{ id: uid("al"), code: "A", concern: input.concern }],
            vin: vinText,
            laborOpIds,
            lengthOverrideMinutes: newOverride,
            techId: input.techId,
            lane: input.lane,
          }, appointmentId, closeNote ?? undefined, AUDITED_ADD);
          if (!added || !get().appointments.some((row) => row.id === added)) throw new Error(added && !added.startsWith("ap-") ? added : "That appointment could not be saved.");
        } catch (error) {
          set(snapshot);
          const message = error instanceof Error && error.message && !error.message.startsWith("probe:") ? error.message : "That appointment could not be saved.";
          return fail(message);
        }
        const closeOverride = pastClose
          ? [...(get().overrides ?? [])].reverse().find((row) => row.appointmentId === appointmentId && row.reason === "past-close")?.id ?? null
          : null;
        const capacityOverride = judged.warning ? logOverride(judged, appointmentId, {
          customerId,
          date: input.date,
          time: input.time,
          techId: input.techId,
          advisorId: input.advisorId,
        }) : null;
        return { ok: true, appointmentId, customerId, overrideId: closeOverride ?? capacityOverride, error: null };
      },
      cancelAppointment: (id, input, confirmArrived = false) => {
        const state = get();
        if (!mayCancelAppointment(deskActor(state))) {
          return { ok: false, error: "Only an advisor or service manager can cancel an appointment.", arrivedConfirm: null };
        }
        const current = state.appointments.find((row) => row.id === id);
        if (!current) return { ok: false, error: "That appointment is not on this store.", arrivedConfirm: null };
        if (current.date < today()) return { ok: false, error: PAST_CANCEL, arrivedConfirm: null };
        if (ownStoreError(state)) return { ok: false, error: ownStoreError(state), arrivedConfirm: null };
        if (current.status === "cancelled") return { ok: false, error: "This appointment is already cancelled.", arrivedConfirm: null };
        const linked = current.orderId ? state.orders.find((order) => order.id === current.orderId) : undefined;
        const orderBlock = repairOrderCancelBlock(current.orderId, linked);
        if (orderBlock) return { ok: false, error: orderBlock, arrivedConfirm: null };
        if (current.status === "arrived" && confirmArrived !== true) {
          return { ok: false, error: null, arrivedConfirm: ARRIVED_CANCEL_CONFIRM };
        }
        const reasonError = cancelInputError(input.reason, input.note ?? "");
        if (reasonError) return { ok: false, error: reasonError, arrivedConfirm: null };
        const who = namedActor(state) ?? actingStaff(state);
        const record: AppointmentCancel = {
          action: "cancel",
          reason: input.reason,
          note: cleanFreeText(input.note ?? "").trim().slice(0, CANCEL_NOTE_MAX),
          who: who.name,
          whoId: who.id,
          at: now().toISOString(),
          priorStatus: current.status,
        };
        set((currentState) => {
          const row = currentState.appointments.find((item) => item.id === id);
          if (!row || row.status === "cancelled") return currentState;
          return {
            appointments: currentState.appointments.map((item) => (item.id === id
              ? { ...item, status: "cancelled" as const, cancelHistory: [...(item.cancelHistory ?? []), { ...record, priorStatus: row.status }] }
              : item)),
            customers: adjustNoShows(currentState.customers, noShowChanges(row.status, "cancelled", row.customerId, row.customerId)),
            settingsLog: who.id ? [...(currentState.settingsLog ?? []), settingsChange(who, "Cancel appointment", "", `Cancelled ${currentState.customers.find((customer) => customer.id === row.customerId)?.name ?? "Customer"} for ${visitLabel(row.date, row.time)}`)] : currentState.settingsLog,
            onlineRequests: (currentState.onlineRequests ?? []).map((request) => (
              request.appointmentId === id && request.status === "approved" ? { ...request, status: "cancelled" as const } : request
            )),
          };
        });
        return { ok: true, error: null, arrivedConfirm: null };
      },
      reinstateAppointment: (id, confirmOverride = false) => {
        const state = get();
        if (!mayCancelAppointment(deskActor(state))) {
          return { ok: false, overrideId: null, error: "Only an advisor or service manager can reinstate an appointment.", warning: null };
        }
        const current = state.appointments.find((row) => row.id === id);
        if (!current) return { ok: false, overrideId: null, error: "That appointment is not on this store.", warning: null };
        if (current.date < today()) return { ok: false, overrideId: null, error: PAST_PUT_BACK, warning: null };
        if (ownStoreError(state)) return { ok: false, overrideId: null, error: ownStoreError(state), warning: null };
        if (current.status !== "cancelled") return { ok: false, overrideId: null, error: "This appointment is not cancelled.", warning: null };
        const linked = current.orderId ? state.orders.find((order) => order.id === current.orderId) : undefined;
        const closedBlock = repairOrderReinstateBlock(linked);
        if (closedBlock) return { ok: false, overrideId: null, error: closedBlock, warning: null };
        const staffError = staffBlockMessage(
          state.techs.some((tech) => tech.id === current.techId),
          state.advisors.some((advisor) => advisor.id === current.advisorId),
        );
        if (staffError) return { ok: false, overrideId: null, error: staffError, warning: null };
        const result = assessAppointment({
          scheduling: state.settings.scheduling,
          advisors: state.advisors,
          techs: state.techs,
          appointments: state.appointments,
          laborOps: state.laborOps,
          proposal: {
            date: current.date,
            time: current.time,
            minutes: current.minutes,
            advisorId: current.advisorId,
            techId: current.techId,
            laborOpIds: current.laborOpIds ?? [],
            ignoreId: current.id,
          },
        });
        if (result.blocked) return { ok: false, overrideId: null, error: result.blocked, warning: null };
        const warning = advisorBookingNote(result);
        if (warning && confirmOverride !== true) {
          return { ok: false, overrideId: null, error: null, warning };
        }
        const who = namedActor(state) ?? actingStaff(state);
        const reinstated: AppointmentCancel = {
          action: "reinstate",
          reason: "",
          note: "",
          who: who.name,
          whoId: who.id,
          at: now().toISOString(),
        };
        set((currentState) => ({
          appointments: currentState.appointments.map((row) => (row.id === id && row.status === "cancelled"
            ? { ...row, status: "scheduled" as const, cancelHistory: [...(row.cancelHistory ?? []), reinstated] }
            : row)),
          onlineRequests: (currentState.onlineRequests ?? []).map((request) => (
            request.appointmentId === id && request.status === "cancelled" ? { ...request, status: "approved" as const } : request
          )),
          settingsLog: who.id ? [...(currentState.settingsLog ?? []), settingsChange(who, "Reinstate appointment", "", `Reinstated ${currentState.customers.find((customer) => customer.id === current.customerId)?.name ?? "Customer"} for ${visitLabel(current.date, current.time)}`)] : currentState.settingsLog,
        }));
        const overrideId = warning ? logOverride(result, id, current) : null;
        return { ok: true, overrideId, error: null, warning };
      },
      setWorkingAs: (id) =>
        set((state) => {
          if (!id) return { workingAsId: "" };
          const known = (state.serviceManagers ?? []).some((row) => row.id === id) || state.advisors.some((advisor) => advisor.id === id) || state.techs.some((tech) => tech.id === id);
          if (!known) return state;
          return { workingAsId: id };
        }),
      clearWorkingIdentity: () => {
        if (typeof localStorage !== "undefined") clearCopiedVisits(localStorage);
        if (typeof sessionStorage !== "undefined") clearTabWorker(sessionStorage);
        set({ workingAsId: "" });
      },
      issueOnlineChallenge: (customerId) => {
        const customer = get().customers.find((row) => row.id === customerId);
        if (!customer) return { ok: false, reason: "unknown" };
        if (!customer.mobile.trim()) return { ok: false, reason: "no-mobile" };
        const code = makeOnlineCode();
        const issuedAt = now().toISOString();
        set((state) => ({
          onlineChallenges: [
            ...(state.onlineChallenges ?? []).filter((row) => row.customerId !== customerId),
            { customerId, code, issuedAt },
          ],
        }));
        return { ok: true, code, mobileLast4: customer.mobile.replace(/\D/g, "").slice(-4) };
      },
      addOnlineRequest: (input) => {
        const id = uid("rq");
        const at = now().toISOString();
        const result = submitOnlineRequest(get(), input, id, at);
        if (!result.ok) return result;
        set((state) => ({
          onlineRequests: [...(state.onlineRequests ?? []), result.request],
          onlineChallenges: result.request.verified
            ? (state.onlineChallenges ?? []).filter((row) => row.customerId !== result.request.customerId)
            : state.onlineChallenges,
        }));
        return { ok: true, id };
      },
      approveOnlineRequest: (id, linkCustomerId, confirmOverride = false) => {
        const state = get();
        const who = namedActor(state);
        if (!who || !rosterEditor(state)) return { ok: false, reason: "role" };
        const request = state.onlineRequests.find((row) => row.id === id && row.status === "pending");
        if (!request) return { ok: false, reason: "missing" };
        const vin = typeof request.vin === "string" ? normalizeVin(request.vin) : "";
        if (!vin || vin.length !== 17 || vinScheduleError(vin)) return { ok: false, reason: "vin" };
        const ready = { ...request, vin };
        const capacity = assessAppointment({
          scheduling: state.settings.scheduling,
          advisors: state.advisors,
          techs: state.techs,
          appointments: state.appointments,
          laborOps: state.laborOps,
          proposal: {
            date: request.date,
            time: request.time,
            minutes: laborAppointmentMinutes(request.laborHours),
            advisorId: request.advisorId,
            techId: request.techId,
            laborOpIds: [],
          },
        });
        if (capacity.blocked) return { ok: false, reason: "full", error: capacity.blocked };
        const warning = advisorBookingNote(capacity);
        if (warning && confirmOverride !== true) return { ok: false, reason: "warning", warning };
        const plan = planApproval({
          request: ready,
          customers: state.customers,
          vehicles: state.vehicles,
          linkCustomerId,
          at: now().toISOString(),
          ids: { appointmentId: uid("ap"), noticeId: uid("nt"), customerId: uid("c"), vehicleId: uid("v") },
        });
        if ("ok" in plan) return plan;
        set((current) => ({
          customers: plan.newCustomer ? [plan.newCustomer, ...current.customers] : current.customers,
          vehicles: plan.newVehicle ? [plan.newVehicle, ...current.vehicles] : current.vehicles,
          appointments: [...current.appointments, plan.appointment].sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time)),
          onlineRequests: current.onlineRequests.map((row) => (row.id === id ? plan.request : row)),
          notices: [...(current.notices ?? []), plan.notice],
          requestLog: [...(current.requestLog ?? []), requestAction(who, id, "approved", now().toISOString(), request.customerName, visitLabel(request.date, request.time))],
        }));
        logOverride(capacity, plan.appointment.id, {
          customerId: plan.customerId,
          date: request.date,
          time: request.time,
          techId: request.techId,
          advisorId: request.advisorId,
        });
        return { ok: true, appointmentId: plan.appointment.id, noticeId: plan.notice.id, warning };
      },
      declineOnlineRequest: (id) => {
        const state = get();
        const who = namedActor(state);
        if (!who || !rosterEditor(state)) return { ok: false, reason: "role" };
        const request = state.onlineRequests.find((row) => row.id === id && row.status === "pending");
        if (!request) return { ok: false, reason: "missing" };
        const at = now().toISOString();
        const notice = decisionNotice({ id: uid("nt"), at, request, kind: "decline" });
        set((current) => ({
          onlineRequests: current.onlineRequests.map((row) => (row.id === id ? { ...row, status: "declined" as const } : row)),
          notices: [...(current.notices ?? []), notice],
          requestLog: [...(current.requestLog ?? []), requestAction(who, id, "declined", at, request.customerName, visitLabel(request.date, request.time))],
        }));
        return { ok: true, noticeId: notice.id };
      },
      simulateDayBeforeReminders: () => {
        const state = get();
        const who = namedActor(state);
        if (!who || !rosterEditor(state)) return { created: 0 };
        const day = tomorrowIso(now());
        const already = new Set((state.notices ?? []).filter((row) => row.kind === "reminder" && row.appointmentId).map((row) => row.appointmentId));
        const due = state.appointments.filter((row) => row.date === day && row.status !== "no_show" && row.status !== "cancelled" && !already.has(row.id));
        const notices = due.map((appointment) => {
          const request = state.onlineRequests.find((row) => row.appointmentId === appointment.id && row.status === "approved");
          const customer = state.customers.find((row) => row.id === appointment.customerId);
          const advisor = state.advisors.find((row) => row.id === appointment.advisorId);
          return reminderNotice({
            id: uid("nt"),
            at: now().toISOString(),
            appointment,
            customer,
            advisorName: advisor?.name ?? "Advisor",
            transportName: laneLabel(appointment.lane, state.settings.scheduling.transportOptions),
            method: reminderMethod(request, customer),
            storeId: state.activeStoreId,
            who: who.name,
            whoId: who.id,
          });
        });
        if (notices.length > 0) set((current) => ({ notices: [...(current.notices ?? []), ...notices] }));
        return { created: notices.length };
      },
      linkAppointment: (id, orderId) =>
        set((state) => {
          if (!orderId.trim()) return state;
          const order = state.orders.find((row) => row.id === orderId);
          if (!order || lockedOrder(order)) return state;
          if (state.appointments.some((row) => row.orderId === orderId)) return state;
          return {
            appointments: state.appointments.map((row) => {
              if (row.id !== id || row.status === "cancelled" || row.orderId) return row;
              return { ...row, status: "in_shop" as const, orderId };
            }),
          };
        }),
      setOnHand: (partId, onHand) =>
        set((state) => {
          if (sectionLockEnabled()) return state;
          return {
          parts: state.parts.map((part) => (part.id === partId && inRange(onHand, 0, QTY_MAX) && Number.isInteger(onHand) ? { ...part, onHand } : part)),
        };
        }),
      addSku: (sku) =>
        set((state) => {
          if (sectionLockEnabled()) return state;
          if (typeof sku.number !== "string" || typeof sku.description !== "string") return state;
          if (!inRange(sku.cost, 0, MONEY_MAX) || !inRange(sku.list, 0, MONEY_MAX)) return state;
          if (!Number.isInteger(sku.onHand) || !inRange(sku.onHand, 0, QTY_MAX) || !Number.isInteger(sku.onOrder) || !inRange(sku.onOrder, 0, QTY_MAX)) return state;
          return { parts: [{ ...sku, number: sku.number.slice(0, 32), description: sku.description.slice(0, TEXT_MAX), id: uid("sku") }, ...state.parts] };
        }),
      addExpense: (txn) =>
        set((state) => {
          if (sectionLockEnabled()) return state;
          return {
          expenses: inRange(txn.amount, 0, MONEY_MAX) ? [{ ...txn, id: uid("ex"), amount: money2(txn.amount) }, ...state.expenses] : state.expenses,
        };
        }),
      removeExpense: (id) => set((state) => (sectionLockEnabled() ? state : { expenses: state.expenses.filter((txn) => txn.id !== id) })),
      setBudget: (id, monthly) =>
        set((state) => {
          if (sectionLockEnabled()) return state;
          const who = namedActor(state);
          if (!who || rosterEditorError(state) || !inRange(monthly, 0, MONEY_MAX)) return state;
          const current = state.budgets.find((row) => row.id === id);
          if (!current) return state;
          const next = money2(monthly);
          if (next === current.monthly) return state;
          return {
            budgets: state.budgets.map((row) => (row.id === id ? { ...row, monthly: next } : row)),
            settingsLog: [...(state.settingsLog ?? []), settingsChange(who, `Budget ${current.category}`, String(current.monthly), String(next))],
          };
        }),
      setOverhead: (id, monthly) =>
        set((state) => {
          if (sectionLockEnabled()) return state;
          const who = namedActor(state);
          if (!who || rosterEditorError(state) || !inRange(monthly, 0, MONEY_MAX)) return state;
          const current = state.overhead.find((row) => row.id === id);
          if (!current) return state;
          const next = money2(monthly);
          if (next === current.monthly) return state;
          return {
            overhead: state.overhead.map((row) => (row.id === id ? { ...row, monthly: next } : row)),
            settingsLog: [...(state.settingsLog ?? []), settingsChange(who, `Overhead ${current.name}`, String(current.monthly), String(next))],
          };
        }),
      sendCampaign: (input) =>
        set((state) => {
          if (sectionLockEnabled()) return state;
          const who = namedActor(state);
          if (!who || rosterEditorError(state)) return state;
          if (!input.name.trim() || !input.message.trim() || input.recipientIds.length === 0) return state;
          const row: Campaign = {
            id: uid("cp"),
            name: input.name.trim(),
            message: input.message.trim(),
            audience: input.audience,
            sentOn: today(),
            recipientIds: input.recipientIds,
          };
          return {
            campaigns: [row, ...state.campaigns],
            settingsLog: [...(state.settingsLog ?? []), settingsChange(who, "Campaign", "", `${row.name}: ${row.message}`)],
          };
        }),
      resetDemo: (confirmReplace) =>
        set((state) => {
          if (!demoMode) return state;
          const who = namedActor(state);
          if (!who || deskActor(state) !== "service-manager") return state;
          if (!sampleLoadAllowed(state, confirmReplace)) return state;
          return {
            ...createSeed(state.activeStoreId),
            settings: state.settings,
            workingAsId: state.workingAsId,
            settingsLog: [...(state.settingsLog ?? []), settingsChange(who, "Load sample month", state.dataset, "sample")],
            requestLog: state.requestLog ?? [],
            focusOrderId: null,
          };
        }),
      clearShop: () =>
        set((state) => {
          if (!demoMode) return state;
          const who = namedActor(state);
          if (!who || deskActor(state) !== "service-manager") return state;
          const closed = state.orders.filter((order) => order.status === "closed");
          const closedIds = new Set(closed.map((order) => order.id));
          const vehicleIds = new Set(closed.map((order) => order.vehicleId));
          const keptVehicles = state.vehicles.filter((row) => vehicleIds.has(row.id));
          const customerIds = new Set([
            ...closed.map((order) => order.customerId),
            ...keptVehicles.map((row) => row.customerId),
          ]);
          const sample = createSeed(state.activeStoreId);
          return {
            ...state,
            dataset: state.dataset === "sample" ? "sample" : state.dataset,
            orders: closed,
            closedHistory: (state.closedHistory ?? []).filter((row) => closedIds.has(row.orderId)),
            appointments: [],
            onlineRequests: [],
            onlineChallenges: [],
            notices: [],
            overrides: [],
            timeLogs: state.timeLogs.filter((row) => closedIds.has(row.orderId)),
            customers: state.customers.filter((row) => customerIds.has(row.id)),
            vehicles: state.vehicles.filter((row) => vehicleIds.has(row.id)),
            settings: { ...state.settings, scheduling: sample.settings.scheduling },
            advisors: state.advisors,
            techs: state.techs,
            serviceManagers: state.serviceManagers,
            workingAsId: state.workingAsId,
            settingsLog: [...(state.settingsLog ?? []), settingsChange(who, "Clear shop data", "", `Cleared open work (${state.appointments.length} appointments, ${(state.overrides ?? []).length} overrides) — closed ROs kept`)],
            requestLog: state.requestLog ?? [],
            focusOrderId: null,
          };
        }),
      };
    },
    {
      name: SHOP_STORAGE_KEY,
        storage: createJSONStorage(() => {
          return demoMode ? shopPersistStorage(true, backing) : passwordStrippingStorage(backing);
        }),
        version: SHOP_PERSIST_VERSION,
        skipHydration: true,
        migrate: (persisted) => migrateSavedShop(persisted),
        merge: (persisted, current) => mergeSavedShop(persisted, current as ShopState),
        partialize: (state) => {
          const saved: Partial<ShopData> & { activeStoreId: StoreId; stores: Record<StoreId, ShopData> } = {
            activeStoreId: state.activeStoreId,
            stores: state.stores,
          };
          for (const key of dataKeys) saved[key] = state[key] as never;
          return saved as ShopState;
        },
      },
    ),
  );
}

export const useShop = createShopStore();

export function useShopHydrated() {
  return useShop.persist.hasHydrated();
}

export function readShop() {
  return useShop.getState();
}
