import { format } from "date-fns";
import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/use-toast";
import {
  type FunnelOpsException,
  type FunnelOpsRequest,
  useFunnelOpsActions,
  useOpsQueueOptions,
} from "@/queries/controlTower";

type Mode = "owner" | "next" | "handover" | "contact" | null;

const humanize = (s: string | null | undefined) =>
  s ? s.replace(/_/g, " ") : "—";

// Handover points named in the Ops guide. Free-form `other` covers the rest;
// no lesson count is assumed.
const HANDOVER_STAGES: { value: string; label: string }[] = [
  { value: "after_class_1", label: "After Class 1 → Classes 2–4 owner" },
  { value: "after_class_4", label: "After Class 4 → Classes 5–10 owner" },
  { value: "classes_to_dl", label: "Classes complete → RTO / DL team" },
  { value: "ll_to_dl_coordination", label: "LL issued → DL coordination" },
  { value: "other", label: "Other" },
];

const CHANNELS = ["call", "whatsapp", "sms", "email", "in_app", "other"];
const CONTACT_STATUS = ["sent", "delivered", "no_answer", "failed", "planned"];

const field =
  "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";

function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block space-y-1 text-sm">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

function QueueSelect({
  value,
  onChange,
  options,
  testId,
}: {
  value: string;
  onChange: (v: string) => void;
  options: string[];
  testId: string;
}) {
  return (
    <select
      className={field}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      data-testid={testId}
    >
      <option value="">— none —</option>
      {options.map((o) => (
        <option key={o} value={o}>
          {humanize(o)}
        </option>
      ))}
    </select>
  );
}

export function RequestActions({ row }: { row: FunnelOpsRequest }) {
  const { toast } = useToast();
  const actions = useFunnelOpsActions();
  const { data: queueOptions = [] } = useOpsQueueOptions();

  const [mode, setMode] = useState<Mode>(null);
  const [resolving, setResolving] = useState<FunnelOpsException | null>(null);

  const [queue, setQueue] = useState("");
  const [ref, setRef] = useState("");
  const [note, setNote] = useState("");
  const [nextAction, setNextAction] = useState("");
  const [due, setDue] = useState("");
  const [stage, setStage] = useState(HANDOVER_STAGES[0].value);
  const [channel, setChannel] = useState("call");
  const [messageType, setMessageType] = useState("");
  const [contactStatus, setContactStatus] = useState("sent");

  const close = () => {
    setMode(null);
    setResolving(null);
    setQueue("");
    setRef("");
    setNote("");
    setNextAction("");
    setDue("");
    setMessageType("");
  };

  const fail = (e: unknown) =>
    toast({
      title: "Action failed",
      description: e instanceof Error ? e.message : "Please try again.",
      variant: "destructive",
    });
  const ok = (title: string) => {
    toast({ title });
    close();
  };

  const dueIso = due ? new Date(`${due}T09:00:00`).toISOString() : null;

  const submit = async () => {
    try {
      if (resolving) {
        await actions.resolveException.mutateAsync({
          p_exception: resolving.id,
          p_note: note,
        });
        return ok("Exception resolved");
      }
      if (mode === "owner") {
        await actions.assignOwner.mutateAsync({
          p_workstream: row.id,
          p_queue: queue || null,
          p_ref: ref || null,
          p_note: note || null,
        });
        return ok("Owner assigned");
      }
      if (mode === "next") {
        await actions.updateNextAction.mutateAsync({
          p_workstream: row.id,
          p_action: nextAction,
          p_due: dueIso,
        });
        return ok("Next action updated");
      }
      if (mode === "handover") {
        await actions.initiateHandover.mutateAsync({
          p_workstream: row.id,
          p_stage: stage,
          p_to_queue: queue || null,
          p_to_ref: ref || null,
          p_note: note || null,
        });
        return ok("Handover sent — waiting for acceptance");
      }
      if (mode === "contact") {
        await actions.logNotification.mutateAsync({
          p_booking: row.booking_id,
          p_workstream: row.id,
          p_channel: channel,
          p_message_type: messageType,
          p_status: contactStatus,
          p_note: note || null,
          p_follow_up: dueIso,
        });
        return ok("Contact logged");
      }
    } catch (e) {
      fail(e);
    }
  };

  const respond = async (accept: boolean) => {
    if (!row.pending_handover) return;
    try {
      await actions.respondHandover.mutateAsync({
        p_handover: row.pending_handover.id,
        p_accept: accept,
        p_note: null,
      });
      toast({ title: accept ? "Handover accepted" : "Handover rejected" });
    } catch (e) {
      fail(e);
    }
  };

  const busy =
    actions.assignOwner.isPending ||
    actions.updateNextAction.isPending ||
    actions.resolveException.isPending ||
    actions.initiateHandover.isPending ||
    actions.logNotification.isPending;

  const title = resolving
    ? `Resolve: ${humanize(resolving.code)}`
    : mode === "owner"
      ? "Assign owner"
      : mode === "next"
        ? "Update next action"
        : mode === "handover"
          ? "Hand over"
          : "Log customer contact";

  const needsNote = !!resolving;
  const canSubmit = resolving
    ? note.trim() !== ""
    : mode === "owner"
      ? queue !== "" || ref.trim() !== ""
      : mode === "next"
        ? nextAction.trim() !== ""
        : mode === "handover"
          ? queue !== "" || ref.trim() !== ""
          : messageType.trim() !== "";

  const h = row.pending_handover;

  return (
    <div className="w-full space-y-2 pt-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          variant="outline"
          className="h-7 text-xs"
          data-testid="ops-assign"
          onClick={() => setMode("owner")}
        >
          Assign owner
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="h-7 text-xs"
          data-testid="ops-next"
          onClick={() => {
            setNextAction(row.next_action ?? "");
            setMode("next");
          }}
        >
          Next action
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="h-7 text-xs"
          data-testid="ops-handover"
          disabled={!!h}
          onClick={() => setMode("handover")}
        >
          Hand over
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="h-7 text-xs"
          data-testid="ops-contact"
          onClick={() => setMode("contact")}
        >
          Log contact
        </Button>
        {row.last_contact && (
          <span className="text-xs text-muted-foreground">
            Last contact: {humanize(row.last_contact.channel)} ·{" "}
            {humanize(row.last_contact.status)} ·{" "}
            {format(new Date(row.last_contact.created_at), "d MMM HH:mm")}
          </span>
        )}
      </div>

      {row.open_exceptions.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {row.open_exceptions.map((e) => (
            <button
              key={e.id}
              type="button"
              data-testid={`ops-exc-${e.code}`}
              title="Click to resolve"
              onClick={() => setResolving(e)}
            >
              <Badge
                variant="outline"
                className={
                  e.severity === "critical"
                    ? "cursor-pointer border-red-200 bg-red-50 text-red-700"
                    : e.severity === "warning"
                      ? "cursor-pointer border-amber-200 bg-amber-50 text-amber-800"
                      : "cursor-pointer bg-gray-100 text-gray-600"
                }
              >
                {humanize(e.code)} ✕
              </Badge>
            </button>
          ))}
        </div>
      )}

      {h && (
        <div
          className="rounded-md border border-blue-200 bg-blue-50 p-2 text-xs"
          data-testid="ops-pending-handover"
        >
          <div className="font-medium text-blue-900">
            Handover pending: {humanize(h.stage)}
          </div>
          <div className="text-blue-800">
            {humanize(h.from_queue ?? h.from_ref ?? "unassigned")} →{" "}
            {humanize(h.to_queue ?? h.to_ref)} · requested by {h.requested_by}{" "}
            {format(new Date(h.requested_at), "d MMM HH:mm")}. The current owner
            stays accountable until it is accepted.
          </div>
          {h.note && <div className="text-blue-800">Note: {h.note}</div>}
          <div className="mt-1 flex gap-1.5">
            <Button
              size="sm"
              className="h-7 text-xs"
              data-testid="ops-accept"
              disabled={actions.respondHandover.isPending}
              onClick={() => respond(true)}
            >
              Accept
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              data-testid="ops-reject"
              disabled={actions.respondHandover.isPending}
              onClick={() => respond(false)}
            >
              Reject
            </Button>
          </div>
        </div>
      )}

      <Dialog
        open={mode !== null || resolving !== null}
        onOpenChange={(o) => !o && close()}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {row.learner_name ?? "Customer"} · {humanize(row.kind)}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {(mode === "owner" || mode === "handover") && !resolving && (
              <>
                {mode === "handover" && (
                  <Field label="Handover stage">
                    <select
                      className={field}
                      value={stage}
                      onChange={(e) => setStage(e.target.value)}
                      data-testid="ops-stage"
                    >
                      {HANDOVER_STAGES.map((s) => (
                        <option key={s.value} value={s.value}>
                          {s.label}
                        </option>
                      ))}
                    </select>
                  </Field>
                )}
                <Field
                  label={
                    mode === "handover" ? "Receiving queue" : "Owner queue"
                  }
                >
                  <QueueSelect
                    value={queue}
                    onChange={setQueue}
                    options={queueOptions}
                    testId="ops-queue"
                  />
                </Field>
                <Field label="Specific person (optional)">
                  <Input
                    value={ref}
                    onChange={(e) => setRef(e.target.value)}
                    placeholder="Name or phone"
                    data-testid="ops-ref"
                  />
                </Field>
              </>
            )}
            {mode === "next" && !resolving && (
              <>
                <Field label="Next action">
                  <Input
                    value={nextAction}
                    onChange={(e) => setNextAction(e.target.value)}
                    data-testid="ops-next-input"
                  />
                </Field>
                <Field label="Due date (optional)">
                  <Input
                    type="date"
                    value={due}
                    onChange={(e) => setDue(e.target.value)}
                  />
                </Field>
              </>
            )}
            {mode === "contact" && !resolving && (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Channel">
                    <select
                      className={field}
                      value={channel}
                      onChange={(e) => setChannel(e.target.value)}
                    >
                      {CHANNELS.map((c) => (
                        <option key={c} value={c}>
                          {humanize(c)}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Outcome">
                    <select
                      className={field}
                      value={contactStatus}
                      onChange={(e) => setContactStatus(e.target.value)}
                    >
                      {CONTACT_STATUS.map((c) => (
                        <option key={c} value={c}>
                          {humanize(c)}
                        </option>
                      ))}
                    </select>
                  </Field>
                </div>
                <Field label="What was this about?">
                  <Input
                    value={messageType}
                    onChange={(e) => setMessageType(e.target.value)}
                    placeholder="e.g. onboarding gaps, class confirmation"
                    data-testid="ops-message-type"
                  />
                </Field>
                <Field label="Follow-up on (optional)">
                  <Input
                    type="date"
                    value={due}
                    onChange={(e) => setDue(e.target.value)}
                  />
                </Field>
              </>
            )}
            <Field
              label={
                needsNote
                  ? "Resolution note (required — what was done?)"
                  : "Note (optional)"
              }
            >
              <textarea
                className={field}
                rows={3}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                data-testid="ops-note"
              />
            </Field>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={close}>
                Cancel
              </Button>
              <Button
                data-testid="ops-submit"
                disabled={!canSubmit || busy}
                onClick={submit}
              >
                Save
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
