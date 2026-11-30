import { createFileRoute, useNavigate, useRouterState } from "@tanstack/react-router";
import { Calendar } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { AppointmentCalendar, TECH_DAY_GOAL, addDays, clockRange, clockTime, dayLabel, flagHours, lengthLabel } from "@/components/appointment-calendar";
import { CancelForm, CancelledHistory, DeskCancelActions } from "@/components/cancel-appointment";
import { NewOrder } from "@/components/new-order";
import { NoticeLog } from "@/components/notice-log";
import { NoShowMark } from "@/components/no-show-mark";
import { OnlineRequestList } from "@/components/online-request-list";
import { Shell } from "@/components/shell";
import { Button, Field, Modal, Pill } from "@/components/ui";
import { VEHICLE_MISSING, bookingAdvisorId, bookingFormBlock, deskSeedFor, deskSeedOnStore, type DeskSeed } from "@/lib/booking";
import { advisorBookingNote, appointmentLoads, assessAppointment, fittingStartTimes, nextOpenVisit, onlineSlots, pastCloseMessage, PAST_CLOSE_REASON, PAST_TODAY_MESSAGE, realCloseReason, shopMinutes, visitRunsPastClose, visitTimeError } from "@/lib/capacity";
import { filterDeskCustomers, tenDigitPhone } from "@/lib/desk-customers";
import { ARRIVED_CANCEL_CONFIRM, appointmentStatusLabel, appointmentsOnBoard, cancellationLine, cancelledOnDay, deskActor, mayCancelAppointment, repairOrderCancelBlock } from "@/lib/cancel";
import { roCreationEnabled } from "@/lib/ro-flags";
import { repairOrderWriterError } from "@/lib/store";
import { formatVisit, snapHalfHour, today } from "@/lib/format";
import { lineLetter } from "@/lib/jobs";
import { blockAfterLineEdit, clampLaborHours, DEMO_MISC_OPCODE, deskBlockMinutes, linesForDesk, linesThatSetLength, minutesFromLineHours, snapBlockMinutes } from "@/lib/labor-lines";
import { lookups } from "@/lib/metrics";
import { cleanFreeText, matchRequestCustomer, requestHolds } from "@/lib/online-request";
import { normalizeVin } from "@/lib/vin";
import { noShowSuffix } from "@/lib/no-show-label";
import { laneLabel, normalizeLane } from "@/lib/scheduling";
import { authEnabled } from "@/lib/auth/client";
import { commitPaste, copiedFrom, copyWorkerKey, pasteAppointmentInput, slotGestureError, slotOpensBook, useDeskCopy } from "@/lib/paste-appointment";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { bookingDateMessage, nextOpenShopDay, useShop } from "@/lib/store";
import { now } from "@/lib/clock";
import type { Appointment, CancelReason, SchedulingSettings, TransportOption } from "@/lib/types";

export const Route = createFileRoute("/schedule")({ component: SchedulePage });

const LENGTHS = [30, 60, 90, 120, 180, 240];

export function VisitLengthPicker({
  minutes,
  lengths,
  onChange,
  inputRef,
  disabled,
}: {
  minutes: number;
  lengths: number[];
  onChange: (minutes: number) => void;
  inputRef?: Ref<HTMLSelectElement>;
  disabled?: boolean;
}) {
  return (
    <select ref={inputRef} disabled={disabled} className="field min-h-11 w-full max-w-xs" aria-label="Visit length" value={minutes} onChange={(event) => onChange(Number(event.target.value))}>
      {lengths.map((item) => <option key={item} value={item}>{lengthLabel(item)}</option>)}
    </select>
  );
}

function laborHours(row: Appointment, laborOps: { id: string; hours: number }[]) {
  const fromLines = minutesFromLineHours(row.lines);
  if (fromLines !== null) return fromLines / 60;
  const ids = Array.isArray(row.laborOpIds) ? row.laborOpIds : [];
  return ids.reduce((sum, id) => sum + (laborOps.find((op) => op.id === id)?.hours ?? 0), 0);
}
const STARTS = Array.from({ length: 22 }, (_, index) => {
  const mins = 7 * 60 + index * 30;
  return `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
});

export function wantsOnlineRequests(hash: string) {
  return hash.replace(/^#/, "") === "online-requests";
}

export function SchedulePage({ openRequests = false }: { openRequests?: boolean }) {
  const storeId = useShop((state) => state.activeStoreId);
  return (
    <Shell>
      <ScheduleDesk key={storeId} openRequests={openRequests} />
    </Shell>
  );
}

function ScheduleDesk({ openRequests = false }: { openRequests?: boolean }) {
  const shop = useShop();
  const navigate = useNavigate();
  const locationHash = useRouterState({ select: (state) => state.location.hash });
  const look = lookups(shop);
  const [preset, setPreset] = useState<Appointment | null>(null);
  const [seed, setSeed] = useState<DeskSeed>(() => deskSeedFor(shop));
  const liveSeed = deskSeedOnStore(seed, shop);
  const [date, setDate] = useState(today());
  const [time, setTime] = useState("15:30");
  const [minutes] = useState(60);
  const transports = shop.settings.scheduling.transportOptions;
  const [lane] = useState(() => normalizeLane("drop", transports));
  const [day, setDay] = useState(today());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [booking, setBooking] = useState(false);
  const [bookingKey, setBookingKey] = useState(0);
  const [bookingDirty, setBookingDirty] = useState(false);
  const [discardBooking, setDiscardBooking] = useState(false);
  const [requestsOpen, setRequestsOpen] = useState(() => openRequests || wantsOnlineRequests(locationHash));
  const [timesOpen, setTimesOpen] = useState(false);
  const ignoreRequestsHash = useRef(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showCancelled, setShowCancelled] = useState(false);
  const [cancelId, setCancelId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [requestNote, setRequestNote] = useState("");
  const [approveGate, setApproveGate] = useState<{ id: string; linkCustomerId?: string; warning: string } | null>(null);
  const [overridePrompt, setOverridePrompt] = useState<{ id: string; warning: string } | null>(null);
  const [moveOverride, setMoveOverride] = useState<{ id: string; patch: { time: string; minutes: number; techId: string }; warning: string; closeReason?: string; doubleBook?: boolean } | null>(null);
  const [moveClose, setMoveClose] = useState<{ id: string; patch: { time: string; minutes: number; techId: string }; reason: string } | null>(null);
  const [pasteNotice, setPasteNotice] = useState<PasteNotice | null>(null);
  const { user, isPending } = useCurrentUserState();
  const workerKey = copyWorkerKey(shop);
  const deskCopy = useDeskCopy(
    shop.workingAsId,
    shop.activeStoreId,
    workerKey,
    (vehicleId) => shop.vehicles.find((row) => row.id === vehicleId)?.vin ?? "",
    (customerId) => shop.customers.find((row) => row.id === customerId)?.name ?? "Appointment",
    () => setPasteNotice(null),
  );
  const clipboard = deskCopy.clipboard;
  const copiedName = deskCopy.name;
  const [arrivedGate, setArrivedGate] = useState<{ reason: CancelReason; note: string } | null>(null);
  useEffect(() => {
    if (ignoreRequestsHash.current) {
      ignoreRequestsHash.current = false;
      return;
    }
    if (openRequests || wantsOnlineRequests(locationHash)) setRequestsOpen(true);
  }, [openRequests, locationHash]);

  if (liveSeed !== seed) {
    setSeed(liveSeed);
    setSelectedId(null);
    setEditingId(null);
    setBooking(false);
    setPreset(null);
    setCancelId(null);
    setActionError(null);
    setOverridePrompt(null);
    setMoveOverride(null);
    setMoveClose(null);
    setArrivedGate(null);
  }
  const { customerId, vehicleId, techId, serviceId: servicePick, onlineTechId } = liveSeed;
  const patchSeed = (patch: Partial<DeskSeed>) => setSeed((current) => ({ ...deskSeedOnStore(current, shop), ...patch }));
  const vehicles = shop.vehicles.filter((vehicle) => vehicle.customerId === customerId);
  const resolvedVehicle = vehicles.some((vehicle) => vehicle.id === vehicleId) ? vehicleId : vehicles[0]?.id ?? "";
  const selected = shop.appointments.find((row) => row.id === selectedId) ?? null;
  const editing = shop.appointments.find((row) => row.id === editingId) ?? null;

  function openAppointment(id: string) {
    setSelectedId(id);
    setEditingId(id);
  }
  const noShows = shop.appointments.filter((row) => row.date === today() && row.status === "no_show").length;
  const inShop = shop.appointments.filter((row) => row.date === today() && (row.status === "in_shop" || row.status === "arrived")).length;
  const rank = { express: 0, main: 1, internal: 2, none: 3 };
  const board = [...shop.techs]
    .filter((tech) => tech.board !== "none")
    .sort((a, b) => rank[a.board] - rank[b.board] || a.number.localeCompare(b.number, undefined, { numeric: true }));
  const onBoard = appointmentsOnBoard(shop.appointments);
  const dayHours = onBoard
    .filter((row) => row.date === day)
    .reduce((sum, row) => sum + laborHours(row, shop.laborOps), 0);
  const actor = deskActor(shop);
  const canCancel = mayCancelAppointment(actor);
  const cancelling = shop.appointments.find((row) => row.id === cancelId) ?? null;
  const services = shop.settings.scheduling.onlineMenu;
  const serviceId = services.some((row) => row.id === servicePick) ? servicePick : services[0]?.id ?? "";
  const techFilter = board.some((tech) => tech.id === onlineTechId) ? onlineTechId : board[0]?.id ?? "";
  const onlineTimes = serviceId && techFilter
    ? [...new Set(onlineSlots({
        scheduling: shop.settings.scheduling,
        advisors: shop.advisors,
        techs: shop.techs,
        loads: appointmentLoads(shop.appointments, shop.laborOps),
        holds: requestHolds(shop.onlineRequests),
        serviceId,
        from: day,
        through: day,
        techId: techFilter,
      }).map((slot) => slot.time))]
    : [];
  const pendingCount = (shop.onlineRequests ?? []).filter((row) => row.status === "pending").length;

  function closeRequests() {
    setRequestsOpen(false);
    if (wantsOnlineRequests(locationHash)) {
      ignoreRequestsHash.current = true;
      void navigate({ to: "/schedule", replace: true });
    }
  }

  function capacityFor(draft: { date: string; time: string; minutes: number; advisorId: string; techId: string; laborOpIds: string[]; laborHours?: number }, ignoreId?: string) {
    const dateError = bookingDateMessage(draft.date, shop.settings.scheduling);
    if (dateError) return { blocked: dateError, warning: null };
    const result = assessAppointment({
      scheduling: shop.settings.scheduling,
      advisors: shop.advisors,
      techs: shop.techs,
      appointments: shop.appointments,
      laborOps: shop.laborOps,
      holds: requestHolds(shop.onlineRequests),
      proposal: { ...draft, ignoreId },
    });
    const techName = shop.techs.find((tech) => tech.id === draft.techId)?.name ?? "";
    return { blocked: result.blocked, warning: result.blocked ? null : advisorBookingNote(result, techName ? { techName, date: draft.date } : undefined) };
  }

  function blockFor(row: { orderId: string | null } | null | undefined) {
    if (!row?.orderId) return null;
    return repairOrderCancelBlock(row.orderId, shop.orders.find((order) => order.id === row.orderId));
  }

  function openRepairOrder(orderId: string) {
    shop.setFocus(orderId);
    void navigate({ to: "/orders" });
  }

  function askCancel(id: string) {
    const row = shop.appointments.find((item) => item.id === id);
    const block = blockFor(row);
    if (block) {
      setActionError(block);
      setCancelId(null);
      return;
    }
    setActionError(null);
    setArrivedGate(null);
    setCancelId(id);
  }

  function confirmCancel(input: { reason: CancelReason; note: string }, confirmArrived = false) {
    if (!cancelId) return "That appointment is not on this store.";
    const result = shop.cancelAppointment(cancelId, input, confirmArrived);
    if (result.arrivedConfirm) {
      setArrivedGate(input);
      return null;
    }
    if (!result.ok) return result.error;
    setCancelId(null);
    setEditingId(null);
    setArrivedGate(null);
    setActionError(null);
    return null;
  }

  function reinstate(id: string, confirmOverride = false) {
    const result = shop.reinstateAppointment(id, confirmOverride);
    if (result.warning && !result.ok) {
      setOverridePrompt({ id, warning: result.warning });
      setActionError(null);
      return;
    }
    if (!result.ok) {
      setActionError(result.error);
      setOverridePrompt(null);
      return;
    }
    setOverridePrompt(null);
    setActionError(null);
    setSelectedId(id);
  }

  function copyAppointment(id: string) {
    if (actor !== "advisor" && actor !== "service-manager") {
      setPasteNotice({ kind: "error", text: actor === "technician" ? "Techs can view only." : "Choose who is working to book or change anything." });
      return;
    }
    const row = shop.appointments.find((item) => item.id === id);
    if (!row) return;
    const copy = copiedFrom(row);
    const name = look.customer.get(row.customerId)?.name ?? "Appointment";
    const kept = deskCopy.remember(copy, name);
    setPasteNotice(kept ? { kind: "error", text: kept } : null);
  }

  function pasteInto(techId: string, time: string, opts?: { confirmOverride?: boolean; closeReason?: string }) {
    if (authEnabled && !isPending && !user && !shop.workingAsId) {
      setPasteNotice({ kind: "error", text: "Sign in to paste." });
      return;
    }
    if (!shop.workingAsId) {
      setPasteNotice({ kind: "error", text: "Choose who is working to book or change anything." });
      return;
    }
    if (actor !== "advisor" && actor !== "service-manager") {
      setPasteNotice({ kind: "error", text: actor === "technician" ? "Techs can view only." : "Choose who is working to book or change anything." });
      return;
    }
    if (!clipboard) {
      setPasteNotice({ kind: "error", text: "Copy an appointment first." });
      return;
    }
    const input = pasteAppointmentInput(clipboard, { date: day, time, techId });
    const result = commitPaste({ getState: () => useShop.getState() }, input, { ...opts, signedIn: !authEnabled || isPending || Boolean(user) || Boolean(shop.workingAsId) });
    if (result.needsCloseReason) {
      setPasteNotice({ kind: "close", techId, time, reason: "", text: result.error });
      return;
    }
    if (result.needsOverride && result.warning) {
      setPasteNotice({ kind: "override", techId, time, warning: result.warning, closeReason: opts?.closeReason });
      return;
    }
    if (!result.ok) {
      setPasteNotice({ kind: "error", text: result.error ?? "That appointment could not be saved." });
      return;
    }
    setPasteNotice(null);
  }

  const slotDecision = slotOpensBook({
    actor,
    day,
    scheduling: shop.settings.scheduling,
    userStoreId: shop.userStoreId,
    activeStoreId: shop.activeStoreId,
  });
  function refuseClosedSlot(message?: string) {
    const text = message ?? (slotDecision.ok ? "" : slotDecision.error);
    if (!text) return;
    setBooking(false);
    setActionError(null);
    setPasteNotice({ kind: "error", text });
  }
  function acceptSlot() {
    setPasteNotice((notice) => notice?.kind === "error" ? null : notice);
  }

  return (
    <div data-copy-anchor className="contents">
      <CopyBar
        copiedName={copiedName}
        notice={pasteNotice}
        onOverride={() => {
          if (pasteNotice?.kind === "override") pasteInto(pasteNotice.techId, pasteNotice.time, { confirmOverride: true, closeReason: pasteNotice.closeReason });
        }}
        onReason={(reason) => {
          if (pasteNotice?.kind !== "close") return;
          if (!reason.trim()) {
            setPasteNotice({ ...pasteNotice, text: PAST_CLOSE_REASON });
            return;
          }
          pasteInto(pasteNotice.techId, pasteNotice.time, { closeReason: reason });
        }}
        onDismiss={() => setPasteNotice(null)}
      />
      <div data-desk-heading className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-sm font-semibold uppercase tracking-wide text-muted">Appointments</p>
          <h1 className="mt-1 flex flex-wrap items-baseline gap-3 font-display text-5xl leading-none tracking-tight">
            {day === today() ? "Today" : dayLabel(day)}
            <span className="text-2xl tabular-nums text-muted">{flagHours(dayHours)} / {board.length * TECH_DAY_GOAL} hrs</span>
          </h1>
          <p className="mt-2 max-w-xl text-muted">
            {inShop} in or through the drive today. {noShows} no-show. Each column is a technician. Drag a card across to move it. A booking kept past a capacity warning is listed under Overrides for this store. Pending online requests open from Online requests.
          </p>
          {actor === "technician" ? <p role="note" className="mt-2 text-sm font-semibold text-[#8a5a00]">Techs can view only.</p> : null}
        </div>
        <div className="desk-actions flex flex-wrap items-center gap-2">
          <Button small tone="primary" disabled={actor !== "advisor" && actor !== "service-manager"} onClick={() => { if (actor !== "advisor" && actor !== "service-manager") return; const next = nextOpenVisit(shop.settings.scheduling, nextOpenShopDay(day, shop.settings.scheduling), now(), 60); setDate(next.date); setTime(next.time); setBookingKey((key) => key + 1); setBookingDirty(false); setDiscardBooking(false); setBooking(true); }}>Book appointment</Button>
          <Button small id="online-requests" onClick={() => setRequestsOpen(true)}>Online requests ({pendingCount})</Button>
          <Button small onClick={() => setTimesOpen(true)}>Online times</Button>
          <Button className="min-h-11" tone={showCancelled ? "primary" : "ghost"} aria-pressed={showCancelled} onClick={() => setShowCancelled((value) => !value)}>Show cancelled</Button>
          <Button small onClick={() => setDay((value) => addDays(value, -1))}>Previous</Button>
          <p className="min-w-40 text-center text-sm font-semibold">{dayLabel(day)}</p>
          <DayJump value={day} onChange={setDay} />
          <Button small onClick={() => setDay((value) => addDays(value, 1))}>Next</Button>
        </div>
      </div>

      {board.length === 0 ? (
        <p className="card mt-4 text-muted">No technicians are on a board yet. The day columns show up when a technician is on Express, Main shop, or Internals.</p>
      ) : (
      <AppointmentCalendar
        appointments={onBoard}
        day={day}
        techs={board.map((tech) => ({ id: tech.id, number: tech.number, name: tech.name, board: tech.board }))}
        selectedId={selectedId}
        onSelect={(id) => openAppointment(id)}
        slotOpen={slotDecision.ok}
        onSlotRefused={refuseClosedSlot}
        onSlotAccepted={acceptSlot}
        slotError={(time) => slotGestureError({
          actor,
          day,
          time,
          scheduling: shop.settings.scheduling,
          userStoreId: shop.userStoreId,
          activeStoreId: shop.activeStoreId,
        })}
        onSlot={(nextTech, nextTime) => {
          if (!slotDecision.ok) {
            refuseClosedSlot();
            return;
          }
          const hours = slotGestureError({
            actor,
            day,
            time: nextTime,
            scheduling: shop.settings.scheduling,
            userStoreId: shop.userStoreId,
            activeStoreId: shop.activeStoreId,
          });
          if (hours) {
            refuseClosedSlot(hours);
            return;
          }
          acceptSlot();
          setActionError(null);
          setDate(day);
          patchSeed({ techId: nextTech });
          setTime(nextTime);
          setBooking(true);
        }}
        onMove={(id, patch) => {
          const result = shop.moveAppointment(id, patch);
          if (result.needsCloseReason) {
            setMoveClose({ id, patch, reason: "" });
            setActionError(null);
            return;
          }
          if (result.needsOverride && result.warning) {
            setMoveOverride({ id, patch, warning: result.warning, doubleBook: result.needsDoubleBook });
            setActionError(null);
            return;
          }
          if (!result.ok && result.error) setActionError(result.error);
        }}
        onWrite={(id) => {
          const row = shop.appointments.find((item) => item.id === id);
          if (row) setPreset(row);
        }}
        onEdit={(id) => openAppointment(id)}
        onCancel={canCancel ? (id) => askCancel(id) : undefined}
        onCopy={copyAppointment}
        onPasteSlot={(techId, time) => {
          if (!slotDecision.ok) {
            refuseClosedSlot();
            return;
          }
          pasteInto(techId, time);
        }}
        canPaste={clipboard !== null}
        label={(row) => look.customer.get(row.customerId)?.name ?? "Customer"}
        hoursFor={(row) => laborHours(row, shop.laborOps)}
        summary={(row) => {
          const customer = look.customer.get(row.customerId);
          const vehicle = look.vehicle.get(row.vehicleId);
          const advisor = look.advisor.get(row.advisorId);
          return {
            name: customer?.name ?? "Customer",
            vehicle: vehicle ? `${vehicle.year} ${vehicle.make || "Ford"} ${vehicle.model}` : "No vehicle",
            advisor: advisor?.name ?? "Advisor",
            tech: look.tech.get(row.techId) ? `#${look.tech.get(row.techId)?.number} ${look.tech.get(row.techId)?.name}` : "No technician",
            when: `${dayLabel(row.date)} · ${clockRange(row.time, row.minutes)}`,
            lane: laneLabel(row.lane, transports),
            concern: row.concern,
            vin: row.vin || look.vehicle.get(row.vehicleId)?.vin || "No VIN",
            ops: row.laborOpIds.length
              ? row.laborOpIds.map((id) => shop.laborOps.find((op) => op.id === id)?.opcode).filter(Boolean).join(", ")
              : "No labor ops",
            status: appointmentStatusLabel(row.status),
            canWrite: roCreationEnabled() && !row.orderId && row.status !== "no_show" && row.status !== "cancelled" && !repairOrderWriterError(shop),
            writeNote: !roCreationEnabled() ? "Repair orders come from Dealertrack." : repairOrderWriterError(shop) ?? undefined,
          };
        }}
      />
      )}

      {selected ? (
        <Selected
          row={selected}
          name={look.customer.get(selected.customerId)?.name ?? "Customer"}
          noShows={look.customer.get(selected.customerId)?.noShows ?? 0}
          vehicle={look.vehicle.get(selected.vehicleId)}
          laneName={laneLabel(selected.lane, transports)}
          actor={actor}
          actionError={actionError}
          onStatus={(status) => {
            const result = shop.setAppointmentStatus(selected.id, status);
            setActionError(result.ok ? null : result.error);
          }}
          onWrite={() => setPreset(selected)}
          onEdit={() => openAppointment(selected.id)}
          onLength={(minutes) => {
            const result = shop.moveAppointment(selected.id, { minutes });
            setActionError(result.ok ? null : result.error);
          }}
          onCancel={() => askCancel(selected.id)}
          cancelBlock={blockFor(selected)}
          onOpenOrder={selected.orderId && shop.orders.some((order) => order.id === selected.orderId) ? () => openRepairOrder(selected.orderId as string) : undefined}
          onReinstate={() => reinstate(selected.id)}
          writeBlock={repairOrderWriterError(shop)}
        />
      ) : null}

      <CancelledHistory
        rows={cancelledOnDay(shop.appointments, day)}
        show={showCancelled}
        nameFor={(row) => look.customer.get(row.customerId)?.name ?? "Customer"}
        allowReinstate={canCancel}
        onReinstate={reinstate}
      />
      {actionError && !selected ? <p role="alert" className="mt-3 text-sm text-[#8a3b2a]">{actionError}</p> : null}

      <Modal open={requestsOpen} onClose={closeRequests} wide title={`Online requests (${pendingCount})`} description="Pending requests for this store hold their time. Approve turns one into an appointment on this calendar. Decline frees the time.">
        <OnlineRequestList
          rows={(shop.onlineRequests ?? []).filter((row) => row.status === "pending")}
          customers={shop.customers}
          suggested={(row) => matchRequestCustomer(shop.customers, shop.vehicles, row)?.customerId ?? ""}
          canAct={actor === "advisor" || actor === "service-manager"}
          onApprove={(id, linkCustomerId) => {
            const result = shop.approveOnlineRequest(id, linkCustomerId);
            if (!result.ok && result.reason === "warning" && result.warning) {
              const request = shop.onlineRequests.find((row) => row.id === id);
              const who = request?.customerName || "This customer";
              const when = request ? formatVisit(request.date, request.time) : "that time";
              setApproveGate({ id, linkCustomerId, warning: `${who} at ${when}. ${result.warning}` });
              setRequestNote("");
              return;
            }
            setApproveGate(null);
            if (result.ok) {
              setRequestNote("");
              return;
            }
            setRequestNote(result.reason === "vin"
              ? "That VIN doesn't pass the check. It was not approved."
              : result.reason === "full"
                ? (result.error || "That time is full. It was not approved.")
                : "Only an advisor or service manager can approve or decline a request.");
          }}
          onDecline={(id) => {
            const result = shop.declineOnlineRequest(id);
            setRequestNote(result.ok ? "" : "Only an advisor or service manager can approve or decline a request.");
          }}
          rowWarning={approveGate ? { id: approveGate.id, text: approveGate.warning } : null}
          onCancelWarning={() => setApproveGate(null)}
          onConfirmWarning={() => {
            if (!approveGate) return;
            const result = shop.approveOnlineRequest(approveGate.id, approveGate.linkCustomerId, true);
            setApproveGate(null);
            setRequestNote(result.ok ? "" : "That request was not approved.");
          }}
        />
        {requestNote ? (
          <p role="alert" className="mt-3 text-sm text-[#8a3b2a]">{requestNote}</p>
        ) : null}
        <div className="mt-4 flex flex-wrap items-end justify-between gap-3">
          <p className="max-w-xl text-sm text-muted">Approval, decline, and the day-before reminder are simulated here. The texting adapter is off, so nothing leaves this desk.</p>
          <Button onClick={() => {
            if (actor !== "advisor" && actor !== "service-manager") {
              setRequestNote("Only an advisor or service manager can send reminders.");
              return;
            }
            shop.simulateDayBeforeReminders();
            setRequestNote("");
          }}>Simulate day-before reminders</Button>
        </div>
        <NoticeLog rows={shop.notices ?? []} />
      </Modal>

      <Modal open={timesOpen} onClose={() => setTimesOpen(false)} wide title="Online times" description="Customers only see a time when the technician still has hours for this service and the advisor is not full. A full time is left off.">
        <div className="flex flex-wrap gap-3">
          <Field label="Service">
            <select className="field" value={serviceId} onChange={(event) => patchSeed({ serviceId: event.target.value })}>
              {services.map((service) => <option key={service.id} value={service.id}>{service.name}</option>)}
            </select>
          </Field>
          <Field label="Technician">
            <select className="field" value={techFilter} onChange={(event) => patchSeed({ onlineTechId: event.target.value })}>
              {board.map((tech) => <option key={tech.id} value={tech.id}>#{tech.number} · {tech.name}</option>)}
            </select>
          </Field>
        </div>
        {onlineTimes.length === 0 ? (
          <p className="mt-3 text-sm text-muted">No online openings for this technician on this day.</p>
        ) : (
          <ul className="mt-3 flex flex-wrap gap-2">
            {onlineTimes.map((slot) => <li key={slot} className="rounded-md border border-line px-2 py-1 text-sm tabular-nums">{clockTime(slot)}</li>)}
          </ul>
        )}
      </Modal>

      <Modal open={booking} onClose={() => { if (bookingDirty) { setDiscardBooking(true); return; } setBooking(false); }} title={`Book an appointment · ${shop.settings.storeName}`} description={`${dayLabel(date)} · ${clockTime(time)}`}>
        {discardBooking ? (
          <div className="grid gap-3">
            <p role="alert">Discard this booking?</p>
            <div className="flex flex-wrap gap-2">
              <Button tone="primary" onClick={() => { setDiscardBooking(false); setBookingDirty(false); setBooking(false); }}>Discard</Button>
              <Button onClick={() => setDiscardBooking(false)}>Keep editing</Button>
            </div>
          </div>
        ) : null}
        <AppointmentFields
          key={`book-${bookingKey}`}
          onDirty={() => setBookingDirty(true)}
          customers={shop.customers.filter((customer) => !customer.formerRecord)}
          vehicles={shop.vehicles.filter((vehicle) => !vehicle.transferredTo)}
          advisors={shop.advisors}
          techs={board}
          laborOps={shop.laborOps}
          transports={transports}
          submitLabel="Book it"
          manager={actor === "service-manager"}
          scheduling={shop.settings.scheduling}
          onCreate={(value, confirmTransfer, transferReason, closeReason, confirmOverride) => {
            const result = shop.saveNewCustomerAppointment(value, confirmTransfer, transferReason, closeReason, confirmOverride);
            if (result.needsTransfer) return { error: result.error ?? null, needsTransfer: true, warning: result.warning ?? null };
            if (result.needsOverride) return { error: null, needsOverride: true, warning: result.warning ?? null };
            if (!result.ok) return result.error;
            setBooking(false);
            return null;
          }}
          capacityFor={(draft) => capacityFor(draft)}
          onVisitChange={(next) => { setDate(next.date); setTime(next.time); }}
          initial={{ date, time, minutes, customerId, vehicleId: resolvedVehicle, advisorId: bookingAdvisorId(shop.workingAsId, shop.advisors), techId, concern: "", lines: [{ id: "new-a", code: "A", concern: "", laborOpId: shop.laborOps.find((op) => op.opcode === DEMO_MISC_OPCODE)?.id ?? "", hours: 1 }], vin: shop.vehicles.find((vehicle) => vehicle.id === resolvedVehicle)?.vin ?? "", laborOpIds: [], lane, status: "scheduled" }}
          onSubmit={(value, confirmTransfer, transferReason, closeReason) => {
            const result = shop.saveAdvisorAppointment(value, undefined, confirmTransfer, transferReason, closeReason);
            if (result.needsTransfer) return { error: result.error ?? null, needsTransfer: true, warning: result.warning ?? null };
            if (!result.ok) return result.error;
            setBooking(false);
            return null;
          }}
        />
      </Modal>

      <Modal open={editing !== null} onClose={() => setEditingId(null)} title={`Appointment details · ${shop.settings.storeName}`} description={editing ? `${dayLabel(editing.date)} · ${clockTime(editing.time)}` : undefined}>
        {editing ? (
          <>
            {editing.status === "cancelled" ? (
              <div className="grid gap-2 text-sm">
                <p><span className="text-muted">Day</span> {dayLabel(editing.date)} · {clockTime(editing.time)}</p>
                <p><span className="text-muted">Customer</span> {look.customer.get(editing.customerId)?.name ?? "Customer"}</p>
                <p><span className="text-muted">Vehicle</span> {look.vehicle.get(editing.vehicleId) ? `${look.vehicle.get(editing.vehicleId)?.year} ${look.vehicle.get(editing.vehicleId)?.make || "Ford"} ${look.vehicle.get(editing.vehicleId)?.model}` : "No vehicle"}</p>
                <p><span className="text-muted">Concern</span> {editing.concern}</p>
                <p className="text-muted">This appointment is cancelled. Reinstate it to change the date, customer, vehicle, or concern.</p>
              </div>
            ) : (
              <AppointmentFields
                key={`${editing.id}-${editing.status}`}
                customers={shop.customers.filter((customer) => !customer.formerRecord)}
                vehicles={shop.vehicles.filter((vehicle) => !vehicle.transferredTo)}
                advisors={shop.advisors}
                techs={board}
                laborOps={shop.laborOps}
                transports={transports}
                submitLabel="Save changes"
                showStatus
                manager={actor === "service-manager"}
                scheduling={shop.settings.scheduling}
                capacityFor={(draft) => capacityFor(draft, editing.id)}
                initial={editing}
                onSubmit={(value, confirmTransfer, transferReason, closeReason, confirmDoubleBook, confirmOverride) => {
                  const result = shop.saveAdvisorAppointment(value, editing.id, confirmTransfer, transferReason, closeReason, confirmDoubleBook, confirmOverride);
                  if (result.needsDoubleBook) return { error: null, needsDoubleBook: true, warning: result.warning ?? null };
                  if (result.needsOverride) return { error: null, needsOverride: true, warning: result.warning ?? null };
                  if (result.needsTransfer) return { error: result.error ?? null, needsTransfer: true, warning: result.warning ?? null };
                  if (!result.ok) return result.error;
                  setEditingId(null);
                  return null;
                }}
              />
            )}
            <div className="mt-3">
              {editing.date < today() ? null : (
              <DeskCancelActions
                actor={actor}
                status={editing.status}
                surface="edit"
                blockedReason={blockFor(editing)}
                onOpenOrder={editing.orderId && shop.orders.some((order) => order.id === editing.orderId) ? () => openRepairOrder(editing.orderId as string) : undefined}
                onCancel={() => askCancel(editing.id)}
                onReinstate={() => reinstate(editing.id)}
              />
              )}
            </div>
          </>
        ) : null}
      </Modal>

      <Modal open={cancelling !== null} onClose={() => { setCancelId(null); setArrivedGate(null); }} title="Cancel appointment" description={cancelling ? `${look.customer.get(cancelling.customerId)?.name ?? "Customer"} · ${dayLabel(cancelling.date)} at ${clockTime(cancelling.time)}` : undefined}>
        {cancelling && arrivedGate ? (
          <div className="grid gap-3">
            <p className="text-sm">{ARRIVED_CANCEL_CONFIRM}</p>
            <div className="mt-4 flex justify-start">
              <Button type="button" className="btn-danger min-h-11" onClick={() => confirmCancel(arrivedGate, true)}>Cancel anyway</Button>
            </div>
          </div>
        ) : cancelling ? <CancelForm key={cancelling.id} onSubmit={(input) => confirmCancel(input)} /> : null}
      </Modal>

      <Modal open={moveOverride !== null} onClose={() => setMoveOverride(null)} title={moveOverride?.doubleBook ? "These visits overlap." : "This move overloads the day"} description={moveOverride?.doubleBook ? "Nothing is saved until you keep both." : "The same warning as a booking. Nothing is saved until you confirm."}>
        {moveOverride ? (
          <div className="grid gap-3">
            <p role="status" className="rounded-md border border-[#e7d7a8] bg-[#f8efd4] px-3 py-2 text-sm text-[#8a5a00]">{moveOverride.warning}</p>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button className="min-h-11" tone="primary" onClick={() => {
                const pending = moveOverride;
                const result = shop.moveAppointment(pending.id, pending.patch, true, pending.closeReason);
                if (!result.ok) setActionError(result.error);
                setMoveOverride(null);
              }}>{moveOverride.doubleBook ? "Keep both" : "Move anyway"}</Button>
              <Button className="min-h-11" onClick={() => setMoveOverride(null)}>Leave it</Button>
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal open={moveClose !== null} onClose={() => setMoveClose(null)} title="This visit runs past closing." description="A service manager can approve it after a reason.">
        {moveClose ? (
          <form className="grid gap-3" onSubmit={(event) => {
            event.preventDefault();
            const pending = moveClose;
            const result = shop.moveAppointment(pending.id, pending.patch, false, pending.reason);
            if (result.needsOverride && result.warning) {
              setMoveOverride({ id: pending.id, patch: pending.patch, warning: result.warning, closeReason: pending.reason });
              setMoveClose(null);
              return;
            }
            if (!result.ok) {
              setActionError(result.error);
              return;
            }
            setMoveClose(null);
            setActionError(null);
          }}>
            <Field label="Reason for running past close">
              <input className="field" aria-label="Reason for running past close" value={moveClose.reason} onChange={(event) => setMoveClose({ ...moveClose, reason: event.target.value })} />
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button className="min-h-11" tone="primary" type="submit">Approve the move</Button>
              <Button className="min-h-11" type="button" onClick={() => setMoveClose(null)}>Leave it</Button>
            </div>
          </form>
        ) : null}
      </Modal>

      <Modal open={overridePrompt !== null} onClose={() => setOverridePrompt(null)} title="Reinstate past capacity" description="The same warning as a booking. Nothing is saved until you confirm.">
        {overridePrompt ? (
          <div className="grid gap-3">
            <p role="status" className="rounded-md border border-[#e7d7a8] bg-[#f8efd4] px-3 py-2 text-sm text-[#8a5a00]">{overridePrompt.warning}</p>
            <div className="mt-4 flex justify-start">
              <Button className="min-h-11" tone="primary" onClick={() => reinstate(overridePrompt.id, true)}>Reinstate anyway</Button>
            </div>
          </div>
        ) : null}
      </Modal>

      <NewOrder
        open={preset !== null}
        onClose={() => setPreset(null)}
        preset={preset ? {
          customerId: preset.customerId,
          vehicleId: preset.vehicleId,
          advisorId: preset.advisorId,
          concern: preset.concern,
          lines: preset.lines,
          laborOpIds: preset.laborOpIds,
          appointmentId: preset.id,
        } : undefined}
      />
    </div>
  );
}

function Selected({
  row,
  name,
  noShows = 0,
  vehicle,
  laneName,
  actor,
  actionError,
  onStatus,
  onWrite,
  onEdit,
  onLength,
  onCancel,
  onReinstate,
  cancelBlock,
  onOpenOrder,
  writeBlock,
}: {
  row: Appointment;
  name: string;
  noShows?: number;
  vehicle?: { year: number; make?: string; model: string };
  laneName: string;
  actor: ReturnType<typeof deskActor>;
  actionError: string | null;
  onStatus: (status: Appointment["status"]) => void;
  onWrite: () => void;
  onEdit: () => void;
  onLength: (minutes: number) => void;
  onCancel: () => void;
  onReinstate: () => void;
  cancelBlock: string | null;
  onOpenOrder?: () => void;
  writeBlock: string | null;
}) {
  const [lengthOpen, setLengthOpen] = useState(false);
  const lengthPicker = useRef<HTMLSelectElement>(null);
  const lengths = [...new Set([...LENGTHS, row.minutes])].sort((a, b) => a - b);
  return (
    <div className="card mt-3 flex flex-wrap items-center justify-between gap-3">
      <div>
        <p className="flex flex-wrap items-baseline gap-2 font-semibold">{name}<NoShowMark count={noShows} /></p>
        <p className="text-sm text-muted">{vehicle ? `${vehicle.year} ${vehicle.make || "Ford"} ${vehicle.model}` : ""} · {row.concern}</p>
        <p className="text-sm text-muted">{dayLabel(row.date)} · {clockRange(row.time, row.minutes)} · {laneName}</p>
        {(row.cancelHistory ?? []).map((event, index) => (
          <p key={`${event.at}-${event.action ?? "cancel"}-${index}`} className="text-sm text-muted">{cancellationLine(event)}</p>
        ))}
        {actionError ? <p role="alert" className="text-sm text-[#8a3b2a]">{actionError}</p> : null}
      </div>
            <div className="tap-targets flex flex-wrap items-center gap-2">
        <Pill tone={row.status === "no_show" ? "bad" : row.status === "in_shop" ? "good" : undefined}>
          {appointmentStatusLabel(row.status)}
        </Pill>
        {row.status === "scheduled" ? <Button small onClick={() => onStatus("arrived")}>{row.date < today() ? "Showed" : "Arrived"}</Button> : null}
        {row.status === "scheduled" || (row.date < today() && row.status === "arrived") ? <Button small onClick={() => onStatus("no_show")}>No-show</Button> : null}
        {row.date < today() ? null : row.status === "no_show" ? <Button small onClick={() => onStatus("scheduled")}>Put back</Button> : null}
        {row.date < today() ? null : <DeskCancelActions actor={actor} status={row.status} surface="card" blockedReason={cancelBlock} onOpenOrder={onOpenOrder} onCancel={onCancel} onReinstate={onReinstate} />}
        {row.date < today() ? null : <Button small onClick={() => { setLengthOpen(true); queueMicrotask(() => lengthPicker.current?.focus()); }}>Change length</Button>}
        {lengthOpen ? (
          <label className="grid basis-full gap-1 text-sm">
            Visit length
            <VisitLengthPicker inputRef={lengthPicker} minutes={row.minutes} lengths={lengths} onChange={onLength} />
          </label>
        ) : null}
        <Button small onClick={onEdit}>Edit details</Button>
        {!roCreationEnabled() ? <p className="text-sm text-muted">Repair orders come from Dealertrack.</p> : row.orderId || row.status === "no_show" || row.status === "cancelled" ? null : writeBlock ? <p className="text-sm text-muted">{writeBlock}</p> : <Button small tone="primary" onClick={onWrite}>Write RO</Button>}
      </div>
    </div>
  );
}

export function AppointmentFields({
  initial,
  customers,
  vehicles,
  advisors,
  techs,
  laborOps,
  transports,
  submitLabel,
  showStatus,
  manager = false,
  scheduling,
  capacityFor,
  onSubmit,
  onCreate,
  onDirty,
  onVisitChange,
}: {
  initial: Pick<Appointment, "date" | "time" | "minutes" | "customerId" | "vehicleId" | "advisorId" | "techId" | "concern" | "lines" | "vin" | "laborOpIds" | "lane" | "status"> & { lengthOverrideMinutes?: number | null };
  customers: { id: string; name: string; phone?: string; noShows?: number }[];
  vehicles: { id: string; customerId: string; year: number; model: string; vin: string }[];
  advisors: { id: string; number: string; name: string }[];
  techs: { id: string; number: string; name: string }[];
  laborOps: { id: string; opcode: string; description: string; hours: number }[];
  transports: TransportOption[];
  submitLabel: string;
  showStatus?: boolean;
  manager?: boolean;
  scheduling?: SchedulingSettings;
  capacityFor?: (draft: { date: string; time: string; minutes: number; advisorId: string; techId: string; laborOpIds: string[]; laborHours?: number }) => { blocked: string | null; warning: string | null };
  onSubmit: (value: Pick<Appointment, "date" | "time" | "minutes" | "customerId" | "vehicleId" | "advisorId" | "techId" | "concern" | "lines" | "vin" | "laborOpIds" | "lane" | "status" | "lengthOverrideMinutes">, confirmTransfer?: boolean, transferReason?: string, closeReason?: string, confirmDoubleBook?: boolean, confirmOverride?: boolean) => string | null | { error: string | null; needsTransfer?: boolean; needsDoubleBook?: boolean; needsOverride?: boolean; warning?: string | null };
  onCreate?: (value: { name: string; phone: string; email: string; year: number; make: string; model: string; vin: string; plate: string; date: string; time: string; minutes: number; advisorId: string; techId: string; lane: string; concern: string; lines: Appointment["lines"]; laborOpIds: string[] }, confirmTransfer?: boolean, transferReason?: string, closeReason?: string, confirmOverride?: boolean) => string | null | { error: string | null; needsTransfer?: boolean; needsOverride?: boolean; warning?: string | null };
  onDirty?: () => void;
  onVisitChange?: (next: { date: string; time: string }) => void;
}) {
  const [date, setDate] = useState(initial.date);
  const [time, setTime] = useState(snapHalfHour(initial.time));
  const [minutes, setMinutes] = useState(initial.minutes);
  const [customerId, setCustomerId] = useState(initial.customerId);
  const [vehicleId, setVehicleId] = useState(initial.vehicleId);
  const [advisorId, setAdvisorId] = useState(initial.advisorId);
  const [blockOverride] = useState<number | null>(typeof initial.lengthOverrideMinutes === "number" ? initial.lengthOverrideMinutes : null);
  const editedHours = useRef(new Set<string>());
  const [techId, setTechId] = useState(initial.techId);
  const miscOp = laborOps.find((op) => op.opcode === DEMO_MISC_OPCODE);
  const [lines, setLines] = useState(() => linesForDesk(initial.lines ?? [], initial.laborOpIds ?? [], initial.minutes, laborOps, initial.lengthOverrideMinutes));
  const openedLines = useRef(lines);
  const [vin, setVin] = useState(initial.vin);
  const [storedOpIds] = useState(initial.laborOpIds ?? []);
  const countedLines = linesThatSetLength(lines);
  const rawLineMinutes = minutesFromLineHours(countedLines);
  const openedLineMinutes = minutesFromLineHours(linesThatSetLength(openedLines.current)) ?? 0;
  const lineSnap = rawLineMinutes !== null ? snapBlockMinutes(rawLineMinutes) : null;
  const visitMinutes = blockOverride !== null
    ? deskBlockMinutes({ openedMinutes: initial.minutes, openedLineMinutes, lineMinutes: rawLineMinutes, override: blockOverride })
    : blockAfterLineEdit(initial.minutes, rawLineMinutes, null).minutes;
  const oplessLine = lines.some((line) => line.concern.trim() && !line.laborOpId && typeof line.hours === "number");
  const lineOpIds = lines.length > 0 && lines.every((line) => line.laborOpId)
    ? lines.map((line) => line.laborOpId).filter((id): id is string => Boolean(id))
    : null;
  const [lane, setLane] = useState(() => normalizeLane(initial.lane, transports));
  const [status, setStatus] = useState(initial.status);
  const [formError, setFormError] = useState<string | null>(null);
  const [transferWarning, setTransferWarning] = useState("");
  const [transferReason, setTransferReason] = useState("");
  const [closeReason, setCloseReason] = useState("");
  const openedDate = useRef(initial.date);
  const openedSchedule = useRef({ date: initial.date, time: snapHalfHour(initial.time), minutes: initial.minutes });
  const [customerQuery, setCustomerQuery] = useState("");
  const [customerOpen, setCustomerOpen] = useState(false);
  const [customerCursor, setCustomerCursor] = useState(0);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newPhone, setNewPhone] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newYear, setNewYear] = useState("");
  const [newMake, setNewMake] = useState("Ford");
  const [newModel, setNewModel] = useState("");
  const [newVin, setNewVin] = useState("");
  const [newPlate, setNewPlate] = useState("");
  const transferRef = useRef(false);
  const capacityRef = useRef(false);
  const doubleRef = useRef(false);
  const [doubleBook, setDoubleBook] = useState<string | null>(null);
  const closeText = scheduling ? pastCloseMessage(scheduling, date) : "";
  const formRef = useRef<HTMLFormElement>(null);
  const owned = vehicles.filter((vehicle) => vehicle.customerId === customerId);
  const resolvedVehicle = owned.some((vehicle) => vehicle.id === vehicleId) ? vehicleId : owned[0]?.id ?? "";
  const draftKey = [date, time, techId, String(visitMinutes), advisorId, newVin, newName, newPhone].join("|");
  const draftSeen = useRef(draftKey);
  if (draftSeen.current !== draftKey) {
    draftSeen.current = draftKey;
    transferRef.current = false;
    capacityRef.current = false;
    doubleRef.current = false;
    if (doubleBook) setDoubleBook(null);
  }
  const laborOpIds = lineOpIds ?? storedOpIds;
  const lengths = [...new Set([...LENGTHS, visitMinutes])].sort((a, b) => a - b);
  const pastVisit = showStatus === true && openedDate.current < today();
  const scheduleMoved = date !== openedSchedule.current.date || time !== openedSchedule.current.time || visitMinutes !== openedSchedule.current.minutes;
  const selectedRunsPast = scheduling ? visitRunsPastClose(scheduling, date, time, visitMinutes) : false;
  const runsPastClose = !pastVisit && selectedRunsPast && (showStatus !== true || scheduleMoved);
  const capacity = pastVisit ? { blocked: null, warning: null } : capacityFor?.({ date, time, minutes: visitMinutes, advisorId, techId, laborOpIds, laborHours: lineSnap !== null || blockOverride !== null ? visitMinutes / 60 : undefined }) ?? { blocked: null, warning: null };
  const openStarts = scheduling ? STARTS.filter((item) => visitTimeError(scheduling, date, item) === null) : STARTS;
  const gridStarts = !scheduling ? STARTS : manager ? openStarts : fittingStartTimes(scheduling, date, visitMinutes, STARTS);
  const starts = gridStarts.includes(time) || (pastVisit && time) ? (gridStarts.includes(time) ? gridStarts : [time, ...gridStarts]) : gridStarts;
  const clock = shopMinutes(now());
  const pastToday = !pastVisit && date === clock.date && time < `${String(Math.floor(clock.minutes / 60)).padStart(2, "0")}:${String(clock.minutes % 60).padStart(2, "0")}`;
  const matches = filterDeskCustomers(customers, vehicles, customerQuery);
  const chosen = customers.find((customer) => customer.id === customerId);
  const staleCloseError = !runsPastClose && (formError === closeText || formError === PAST_CLOSE_REASON);
  const closeAlert = runsPastClose && !oplessLine && !manager;
  const alertText = transferWarning ? null : ((staleCloseError || (closeAlert && formError === closeText) ? null : formError) || (!creating && owned.length === 0 ? VEHICLE_MISSING : null) || capacity.blocked);

  return (
    <form
      onInput={() => onDirty?.()}
      ref={formRef}
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!advisorId) {
          setFormError("Choose an advisor.");
          return;
        }
        if (capacity.warning && !capacityRef.current) return;
        if (lines.some((line) => line.laborOpId && !line.concern.trim())) {
          setFormError("Add a concern for this labor op.");
          return;
        }
        if (lines.some((line) => cleanFreeText(line.concern).trim().length > 500)) {
          setFormError("Keep each concern to 500 characters.");
          return;
        }
        if (runsPastClose && lines.some((line) => line.concern.trim() && !line.laborOpId && typeof line.hours === "number")) {
          setFormError("Each concern line needs a labor op.");
          return;
        }
        if (capacity.blocked) {
          setFormError(capacity.blocked);
          return;
        }
        const kept = lines.map((line, index) => ({ ...line, code: lineLetter(index), concern: line.concern.trim() })).filter((line) => line.concern);
        if (creating && onCreate) {
          if (runsPastClose && !manager) return;
          if (runsPastClose && !realCloseReason(closeReason)) {
            setFormError(PAST_CLOSE_REASON);
            return;
          }
          const sentTransfer = transferRef.current;
          const sentCapacity = capacityRef.current;
          const result = onCreate({
            name: newName,
            phone: newPhone,
            email: newEmail,
            year: Number(newYear),
            make: newMake,
            model: newModel,
            vin: newVin,
            plate: newPlate,
            date,
            time,
            minutes: visitMinutes,
            advisorId,
            techId,
            lane,
            lines: kept,
            concern: kept.map((line) => `${line.code}. ${line.concern}`).join(" · "),
            laborOpIds,
          }, sentTransfer, transferReason, runsPastClose ? closeReason : undefined, sentCapacity);
          if (result && typeof result === "object" && (result.needsOverride || result.needsTransfer)) {
            transferRef.current = result.needsTransfer ? false : sentTransfer;
            capacityRef.current = result.needsOverride ? false : sentCapacity;
            if (result.needsTransfer) setTransferWarning(result.warning || "This VIN is on file for another customer. Transfer the vehicle?");
            return;
          }
          transferRef.current = false;
          capacityRef.current = false;
          setTransferWarning("");
          setFormError(typeof result === "string" ? result : result?.error ?? null);
          return;
        }
        const block = bookingFormBlock({ vehicleId: resolvedVehicle, lines });
        if (block) {
          setFormError(block);
          return;
        }
        if (runsPastClose && !manager) return;
        if (runsPastClose && !realCloseReason(closeReason)) {
          setFormError(PAST_CLOSE_REASON);
          return;
        }
        const sentDouble = doubleRef.current;
        const sentCapacity = capacityRef.current;
        const linesGrew = lineSnap !== null && lineSnap > (blockOverride ?? initial.minutes) && lineSnap > snapBlockMinutes(Math.max(0, openedLineMinutes));
        const result = onSubmit({ date, time, minutes: visitMinutes, lengthOverrideMinutes: linesGrew ? null : blockOverride, customerId, vehicleId: resolvedVehicle, advisorId, techId, lines: kept, concern: kept.map((line) => `${line.code}. ${line.concern}`).join(" · "), vin: vin.trim().toUpperCase(), laborOpIds, lane, status }, transferRef.current, transferReason, runsPastClose ? closeReason : undefined, sentDouble, sentCapacity);
        transferRef.current = false;
        if (result && typeof result === "object" && result.needsOverride) {
          capacityRef.current = false;
          return;
        }
        if (result && typeof result === "object" && result.needsDoubleBook) {
          doubleRef.current = false;
          setDoubleBook(result.warning || "Keeping both double-books the advisor.");
          return;
        }
        doubleRef.current = false;
        setDoubleBook(null);
        if (result && typeof result === "object" && result.needsTransfer) {
          setTransferWarning(result.warning || "This VIN is on file for another customer. Transfer the vehicle?");
          setFormError(result.error ?? null);
          return;
        }
        setTransferWarning("");
        setFormError(typeof result === "string" ? result : result?.error ?? null);
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Day"><input className="field" type="date" disabled={pastVisit} value={date} onChange={(event) => { setDate(event.target.value); onVisitChange?.({ date: event.target.value, time }); }} /></Field>
        <Field label="Starts">
          <select className="field" aria-label="Starts" disabled={pastVisit} value={starts.includes(time) ? time : snapHalfHour(time)} onChange={(event) => { setTime(event.target.value); onVisitChange?.({ date, time: event.target.value }); }}>
            {starts.map((item) => <option key={item} value={item}>{clockTime(item)}</option>)}
          </select>
        </Field>
        <Field label="Length">
          <VisitLengthPicker minutes={visitMinutes} lengths={lengths} disabled={pastVisit || lineSnap !== null || blockOverride !== null} onChange={setMinutes} />
          {blockOverride !== null && lineSnap !== null && blockOverride !== lineSnap && visitMinutes === blockOverride ? (
            <p data-length-compare className="text-sm text-muted">Labor hours {flagHours((rawLineMinutes ?? lineSnap) / 60)} hr. Block length {lengthLabel(blockOverride)}.</p>
          ) : rawLineMinutes !== null && lineSnap !== null && lineSnap > rawLineMinutes && visitMinutes === lineSnap ? (
            <p data-length-compare className="text-sm text-muted">Labor {flagHours(rawLineMinutes / 60)} hr. Calendar block {flagHours(lineSnap / 60)} hr (rounded up to the next half hour).</p>
          ) : lineSnap !== null && visitMinutes > lineSnap ? (
            <p data-length-compare className="text-sm text-muted">Labor {flagHours((rawLineMinutes ?? lineSnap) / 60)} hr. Calendar block {flagHours(visitMinutes / 60)} hr. Drag the visit to make it shorter.</p>
          ) : lineSnap !== null ? <p className="text-sm text-muted">Length follows the labor hours on each line.</p> : null}
        </Field>
        <Field label="Lane">
          <select className="field" disabled={pastVisit} value={lane} onChange={(event) => setLane(event.target.value)}>
            {transports.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
          </select>
        </Field>
      </div>
      <Field label="Customer">
        <div className="grid gap-2">
          <input
            className="field"
            role="combobox"
            aria-expanded={customerOpen}
            aria-controls="customer-matches"
            aria-autocomplete="list"
            disabled={pastVisit}
            placeholder="Name, phone, or last 8 of the VIN"
            value={creating ? newName : customerOpen ? customerQuery : (chosen?.name ?? customerQuery)}
            onFocus={() => { if (!pastVisit) { setCustomerOpen(true); setCustomerQuery(chosen?.name ?? ""); } }}
            onChange={(event) => { setCreating(false); setCustomerQuery(event.target.value); setCustomerOpen(true); setCustomerCursor(0); }}
            onKeyDown={(event) => {
              if (!customerOpen) return;
              if (event.key === "ArrowDown") { event.preventDefault(); setCustomerCursor((index) => Math.min(index + 1, matches.length)); }
              if (event.key === "ArrowUp") { event.preventDefault(); setCustomerCursor((index) => Math.max(index - 1, 0)); }
              if (event.key === "Enter") {
                event.preventDefault();
                if (customerCursor >= matches.length || matches.length === 0) {
                  setCreating(true);
                  setNewName(customerQuery);
                  setCustomerOpen(false);
                  return;
                }
                const next = matches[customerCursor];
                if (!next) return;
                setCustomerId(next.id);
                const first = vehicles.find((vehicle) => vehicle.customerId === next.id);
                setVehicleId(first?.id ?? "");
                setVin(first?.vin ?? "");
                setCustomerOpen(false);
                setCustomerQuery("");
              }
            }}
          />
          {customerOpen && !pastVisit ? (
            <ul id="customer-matches" role="listbox" className="max-h-40 overflow-auto rounded-md border border-line bg-surface">
              {matches.map((customer, index) => (
                <li key={customer.id} role="option" aria-selected={customer.id === customerId}>
                  <button type="button" className={`block w-full px-3 py-2 text-left text-sm ${index === customerCursor ? "bg-[#e7f1fb]" : ""}`} onMouseDown={(event) => {
                    event.preventDefault();
                    setCustomerId(customer.id);
                    const first = vehicles.find((vehicle) => vehicle.customerId === customer.id);
                    setVehicleId(first?.id ?? "");
                    setVin(first?.vin ?? "");
                    setCreating(false);
                    setCustomerOpen(false);
                    setCustomerQuery("");
                  }}>{customer.name}{noShowSuffix(customer.noShows ?? 0)}</button>
                </li>
              ))}
              <li>
                {onCreate ? <button type="button" className="block w-full px-3 py-2 text-left text-sm font-semibold" onMouseDown={(event) => { event.preventDefault(); setCreating(true); setNewName(customerQuery); setCustomerOpen(false); }}>
                  {matches.length === 0 ? "No match. Add as new customer" : "New customer"}
                </button> : matches.length === 0 ? <p className="px-3 py-2 text-sm text-muted">No match.</p> : null}
              </li>
            </ul>
          ) : null}
          {!pastVisit && !creating && onCreate ? <Button type="button" small onClick={() => { setCreating(true); setNewName(""); }}>New customer</Button> : null}
        </div>
      </Field>
      {creating ? (
        <div className="grid gap-3 rounded-md border border-line p-3" data-new-customer>
          <Field label="Name"><input className="field" value={newName} onChange={(event) => setNewName(event.target.value)} /></Field>
          <Field label="Phone"><input className="field" inputMode="numeric" value={newPhone} onChange={(event) => setNewPhone(event.target.value)} aria-describedby="phone-hint" /></Field>
          <p id="phone-hint" className="text-sm text-muted">10 digits. No extension.</p>
          <Field label="Email"><input className="field" value={newEmail} onChange={(event) => setNewEmail(event.target.value)} /></Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Year"><input className="field" value={newYear} onChange={(event) => setNewYear(event.target.value)} /></Field>
            <Field label="Make"><input className="field" value={newMake} onChange={(event) => setNewMake(event.target.value)} /></Field>
            <Field label="Model"><input className="field" value={newModel} onChange={(event) => setNewModel(event.target.value)} /></Field>
            <Field label="Plate"><input className="field" value={newPlate} onChange={(event) => setNewPlate(event.target.value)} /></Field>
          </div>
          <Field label="VIN"><input className="field font-mono uppercase" value={newVin} onChange={(event) => setNewVin(normalizeVin(event.target.value).slice(0, 17))} /></Field>
          {newPhone && !tenDigitPhone(newPhone) ? <p role="alert" className="text-sm text-[#8a3b2a]">Enter a 10-digit phone number.</p> : null}
        </div>
      ) : null}
      {creating ? null : <Field label="Vehicle">
        <select className="field" disabled={pastVisit} value={resolvedVehicle} onChange={(event) => {
          setVehicleId(event.target.value);
          setVin(vehicles.find((vehicle) => vehicle.id === event.target.value)?.vin ?? "");
        }}>
          {owned.map((vehicle) => <option key={vehicle.id} value={vehicle.id}>{vehicle.year} Ford {vehicle.model}</option>)}
        </select>
      </Field>}
      {creating ? null : <Field label="VIN">
        <input className="field font-mono uppercase" disabled={pastVisit} value={vin} spellCheck={false} onChange={(event) => { setVin(normalizeVin(event.target.value).slice(0, 17)); setTransferWarning(""); }} />
      </Field>}
      {transferWarning ? (
        <div className="grid gap-2">
          <p role="alert" className="text-sm text-[#8a3b2a]">{transferWarning}</p>
          <Field label="Reason for the transfer">
            <input className="field" aria-label="Reason for the transfer" value={transferReason} onChange={(event) => setTransferReason(event.target.value)} />
          </Field>
          {formError ? <p role="alert" className="text-sm text-[#8a3b2a]">{formError}</p> : null}
          <div className="flex flex-wrap gap-2">
            <Button type="button" small onClick={() => { transferRef.current = true; formRef.current?.requestSubmit(); }}>Transfer the vehicle</Button>
            <Button type="button" small onClick={() => { setTransferWarning(""); setTransferReason(""); setVin(""); }}>Fix the VIN</Button>
          </div>
        </div>
      ) : null}
      <Field label="Technician">
        <select className="field" disabled={pastVisit} value={techId} onChange={(event) => setTechId(event.target.value)}>
          {techs.map((tech) => <option key={tech.id} value={tech.id}>#{tech.number} · {tech.name}</option>)}
        </select>
      </Field>
      <Field label="Advisor">
        <select className="field" aria-label="Advisor" disabled={pastVisit} value={advisorId} onChange={(event) => setAdvisorId(event.target.value)} required>
          <option value="">Choose an advisor</option>
          {advisors.map((advisor) => <option key={advisor.id} value={advisor.id}>#{advisor.number} {advisor.name}</option>)}
        </select>
      </Field>
      <div className="grid gap-3">
        <p data-demo-labor className="text-sm text-muted">Demo labor ops. Dealertrack (Opentrack) can replace this list.</p>
        {lines.map((line, index) => {
          const opcode = laborOps.find((op) => op.id === line.laborOpId)?.opcode ?? "";
          return (
            <div key={line.id} className="grid gap-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold">Line {lineLetter(index)}</p>
                {lines.length > 1 && !pastVisit ? (
                  <Button small type="button" onClick={() => setLines((rows) => rows.filter((row) => row.id !== line.id))}>Remove</Button>
                ) : null}
              </div>
              <Field label="Labor op">
                <div className="flex items-center gap-2">
                <select
                  className="field"
                  aria-label={`Labor op for line ${lineLetter(index)}`}
                  disabled={pastVisit}
                  value={line.laborOpId ?? ""}
                  onChange={(event) => {
                    const laborOpId = event.target.value;
                    const next = laborOps.find((op) => op.id === laborOpId);
                    const bookHours = next?.hours ?? 1;
                    const hours = editedHours.current.has(line.id)
                      ? clampLaborHours(next?.opcode ?? "", line.hours ?? bookHours)
                      : clampLaborHours(next?.opcode ?? "", bookHours);
                    setLines((rows) => rows.map((row) => row.id === line.id ? { ...row, laborOpId, hours } : row));
                    if (next?.opcode === DEMO_MISC_OPCODE) setFormError(null);
                  }}
                >
                  <option value="">Choose a labor op</option>
                  {laborOps.map((op) => <option key={op.id} value={op.id}>{op.opcode} · {op.description} · {op.hours} hr</option>)}
                </select>
                {opcode && opcode !== DEMO_MISC_OPCODE && !pastVisit ? (
                  <button type="button" className="btn btn-ghost btn-small min-h-11 min-w-11" aria-label={`Remove labor op from line ${lineLetter(index)}`} onClick={() => setLines((rows) => rows.map((row) => row.id === line.id ? { ...row, laborOpId: miscOp?.id ?? "", hours: 1 } : row))}>×</button>
                ) : null}
                </div>
                {line.concern.trim() && !line.laborOpId && typeof line.hours === "number" ? <p data-line-error className="text-sm text-[#8a3b2a]">Choose a labor op.</p> : null}
                {line.laborOpId && !line.concern.trim() ? <p data-line-error className="text-sm text-[#8a3b2a]">Add a concern for this labor op.</p> : null}
              </Field>
              <Field label="Hours">
                <input
                  className="field"
                  type="number"
                  inputMode="decimal"
                  step="any"
                  min={opcode === DEMO_MISC_OPCODE ? 1 : 0.1}
                  aria-label={`Hours for line ${lineLetter(index)}`}
                  disabled={pastVisit}
                  value={line.hours ?? ""}
                  onChange={(event) => {
                    editedHours.current.add(line.id);
                    const typed = Number(event.target.value);
                    const hours = clampLaborHours(opcode, typed);
                    if (opcode === DEMO_MISC_OPCODE && typed < 1) setFormError("Misc labor is at least 1.0 hr.");
                    else setFormError((current) => current === "Misc labor is at least 1.0 hr." ? null : current);
                    setLines((rows) => rows.map((row) => row.id === line.id ? { ...row, hours } : row));
                  }}
                />
              </Field>
              <Field label="Concern">
                <input
                  className="field"
                  maxLength={500}
                  disabled={pastVisit}
                  value={line.concern}
                  onChange={(event) => {
                    const concern = [...event.target.value].slice(0, 500).join("");
                    setLines((rows) => rows.map((row) => row.id === line.id ? { ...row, concern } : row));
                  }}
                />
                <span data-concern-count className="text-sm text-muted">{cleanFreeText(line.concern).trim().length}/500</span>
              </Field>
            </div>
          );
        })}
        <div>
          {pastVisit ? null : <Button small type="button" onClick={() => setLines((rows) => [...rows, { id: `new-${rows.length}-${lineLetter(rows.length)}`, code: lineLetter(rows.length), concern: "", laborOpId: miscOp?.id ?? "", hours: 1 }])}>Add line</Button>}
        </div>
      </div>
      {showStatus ? (
        <Field label="Status">
          <select className="field" value={status} onChange={(event) => setStatus(event.target.value as Appointment["status"])}>
            {pastVisit ? (
              <>
                {status !== "arrived" && status !== "no_show" ? <option value={status}>{appointmentStatusLabel(status)}</option> : null}
                <option value="arrived">Showed</option>
                <option value="no_show">No-show</option>
              </>
            ) : (
              <>
                <option value="scheduled">Scheduled</option>
                <option value="arrived">Arrived</option>
                <option value="in_shop">In shop</option>
                <option value="no_show">No-show</option>
              </>
            )}
          </select>
        </Field>
      ) : null}
      {alertText ? <p role="alert" className="text-sm text-[#8a3b2a]">{alertText}</p> : null}
      {pastToday ? <p role="status" className="text-sm text-[#8a5a00]">{PAST_TODAY_MESSAGE}</p> : null}
      {closeAlert ? <p role="alert" className="text-sm text-[#8a3b2a]">{closeText}</p> : null}
      {runsPastClose && !oplessLine && manager ? (
        <Field label="Reason for running past close">
          <input className="field" aria-label="Reason for running past close" value={closeReason} onChange={(event) => setCloseReason(event.target.value)} />
        </Field>
      ) : null}
      {doubleBook ? (
        <div className="grid gap-2" data-double-book>
          <p className="font-semibold">These visits overlap.</p>
          <p role="status" className="rounded-md border border-[#e7d7a8] bg-[#f8efd4] px-3 py-2 text-sm text-[#8a5a00]">{doubleBook}</p>
          <div className="flex flex-wrap gap-2">
            <Button tone="primary" type="button" onClick={() => { doubleRef.current = true; formRef.current?.requestSubmit(); }}>Keep both</Button>
            <Button type="button" onClick={() => setDoubleBook(null)}>Leave it</Button>
          </div>
        </div>
      ) : null}
      {capacity.warning ? (
        <div className="grid gap-2" data-capacity-choices>
          <p role="status" className="rounded-md border border-[#e7d7a8] bg-[#f8efd4] px-3 py-2 text-sm text-[#8a5a00]">{capacity.warning}</p>
          <div className="flex flex-wrap gap-2">
            <Button tone="primary" type="button" onClick={() => { capacityRef.current = true; formRef.current?.requestSubmit(); }}>Book it anyway</Button>
            <Button type="button" onClick={() => formRef.current?.querySelector<HTMLSelectElement>("[aria-label='Starts']")?.focus()}>Pick another time</Button>
          </div>
        </div>
      ) : (
        <Button tone="primary" type="submit" disabled={Boolean(capacity.blocked)}>{submitLabel}</Button>
      )}
    </form>
  );
}

const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

function DayJump({ value, onChange }: { value: string; onChange: (iso: string) => void }) {
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(() => value.slice(0, 7));
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => setCursor(value.slice(0, 7)), [value]);

  useEffect(() => {
    if (!open) return;
    function onPointer(event: MouseEvent) {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    }
    window.addEventListener("mousedown", onPointer);
    return () => window.removeEventListener("mousedown", onPointer);
  }, [open]);

  const [year, month] = cursor.split("-").map(Number);
  const first = new Date(year, (month || 1) - 1, 1);
  const count = new Date(year, month || 1, 0).getDate();
  const cells: Array<string | null> = Array.from({ length: first.getDay() }, () => null);
  for (let day = 1; day <= count; day += 1) {
    cells.push(`${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
  }
  const title = first.toLocaleDateString("en-US", { month: "long", year: "numeric" });

  function shift(months: number) {
    const next = new Date(year, (month || 1) - 1 + months, 1);
    setCursor(`${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}`);
  }

  return (
    <div className="relative" ref={box}>
      <Button small aria-label="Jump to a date" aria-expanded={open} onClick={() => setOpen((shown) => !shown)}>
        <Calendar className="size-4" aria-hidden />
      </Button>
      {open ? (
        <div className="absolute right-0 z-40 mt-2 w-64 rounded-md border border-line bg-surface-2 p-3 shadow-card">
          <div className="flex items-center justify-between gap-2">
            <Button small aria-label="Previous month" onClick={() => shift(-1)}>‹</Button>
            <p className="text-sm font-semibold">{title}</p>
            <Button small aria-label="Next month" onClick={() => shift(1)}>›</Button>
          </div>
          <div className="mt-2 grid grid-cols-7 gap-1 text-center text-xs text-muted">
            {WEEKDAYS.map((name) => <span key={name}>{name}</span>)}
          </div>
          <div className="mt-1 grid grid-cols-7 gap-1">
            {cells.map((iso, index) => iso ? (
              <button
                key={iso}
                type="button"
                className={`h-8 rounded-md text-sm tabular-nums ${iso === value ? "bg-primary text-primary-fg" : iso === today() ? "bg-primary-soft" : "hover:bg-surface"}`}
                onClick={() => { onChange(iso); setOpen(false); }}
              >
                {Number(iso.slice(-2))}
              </button>
            ) : <span key={`pad-${index}`} />)}
          </div>
          <Button small className="mt-2 w-full" onClick={() => { onChange(today()); setOpen(false); }}>Today</Button>
        </div>
      ) : null}
    </div>
  );
}

export type PasteNotice =
  | { kind: "error"; text: string }
  | { kind: "override"; techId: string; time: string; warning: string; closeReason?: string }
  | { kind: "close"; techId: string; time: string; reason: string; text: string | null };

export function CopyBar({
  copiedName,
  notice,
  onOverride,
  onReason,
  onDismiss,
}: {
  copiedName: string;
  notice: PasteNotice | null;
  onOverride: () => void;
  onReason: (reason: string) => void;
  onDismiss: () => void;
}) {
  if (!copiedName && !notice) return null;
  return (
    <CopyBarFrame copiedName={copiedName} notice={notice}>
      {copiedName ? <p data-copied role="status" className="text-sm leading-5 text-muted">Copied {copiedName}. Stays when you leave, until a new copy, a different person, or sign-out.</p> : null}
      <div data-copy-scroll className="min-h-0 overflow-y-auto">
        <PasteNoticeBar notice={notice} onOverride={onOverride} onReason={onReason} onDismiss={onDismiss} />
      </div>
    </CopyBarFrame>
  );
}

function CopyBarFrame({
  copiedName,
  notice,
  children,
}: {
  copiedName: string;
  notice: PasteNotice | null;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const root = document.documentElement;
    const apply = () => {
      const height = Math.ceil(node.getBoundingClientRect().height);
      root.style.setProperty("--copy-bar-height", `${height}px`);
      root.style.scrollPaddingTop = `calc(var(--app-header-height, 0px) + ${height}px)`;
    };
    apply();
    if (typeof ResizeObserver === "undefined") {
      return () => {
        root.style.removeProperty("--copy-bar-height");
        root.style.scrollPaddingTop = "";
      };
    }
    const observer = new ResizeObserver(apply);
    observer.observe(node);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--copy-bar-height");
      root.style.scrollPaddingTop = "";
    };
  }, [copiedName, notice]);
  return (
    <div
      ref={ref}
      data-copy-bar
      className="sticky z-20 flex max-h-[calc(100vh-var(--app-header-height,0px)-1.25rem)] flex-col gap-3 overflow-hidden border-b border-line bg-surface p-3"
      style={{ top: "var(--app-header-height, 0px)", maxHeight: "calc(100vh - var(--app-header-height, 0px) - 1.25rem)" }}
    >
      {children}
    </div>
  );
}

export function PasteNoticeBar({
  notice,
  onOverride,
  onReason,
  onDismiss,
}: {
  notice: PasteNotice | null;
  onOverride: () => void;
  onReason: (reason: string) => void;
  onDismiss: () => void;
}) {
  if (!notice) return null;
  return (
    <div data-paste-notice role="alert" className="rounded-md border border-[#e7d7a8] bg-[#f8efd4] p-3 text-sm text-[#8a5a00]">
      {notice.kind === "error" ? (
        <div className="grid gap-2">
          <p>{notice.text}</p>
          <Button type="button" className="min-h-11" data-dismiss onClick={onDismiss}>Dismiss</Button>
        </div>
      ) : null}
      {notice.kind === "override" ? (
        <div className="grid gap-2">
          <p>{notice.warning}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" className="min-h-11" tone="primary" onClick={onOverride}>Paste anyway</Button>
            <Button type="button" className="min-h-11" onClick={onDismiss}>Leave it</Button>
          </div>
        </div>
      ) : null}
      {notice.kind === "close" ? (
        <ClosePaste key={`${notice.techId}-${notice.time}`} text={notice.text} onReason={onReason} onDismiss={onDismiss} />
      ) : null}
    </div>
  );
}

function ClosePaste({ text, onReason, onDismiss }: { text: string | null; onReason: (reason: string) => void; onDismiss: () => void }) {
  const [reason, setReason] = useState("");
  return (
    <form className="grid gap-2" onSubmit={(event) => { event.preventDefault(); onReason(reason); }}>
      <p>That visit runs past closing. A service manager can approve it.</p>
      {text ? <p>{text}</p> : null}
      <Field label="Reason for running past close">
        <input className="field" aria-label="Reason for running past close" value={reason} onChange={(event) => setReason(event.target.value)} />
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="min-h-11" tone="primary">Paste</Button>
        <Button type="button" className="min-h-11" onClick={onDismiss}>Leave it</Button>
      </div>
    </form>
  );
}
