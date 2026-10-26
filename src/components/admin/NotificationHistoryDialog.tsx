import { useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

import NotificationHistory from "./NotificationHistory";

/** Map-local overlay: opening/closing never resets the map or its editors. */
export default function NotificationHistoryDialog() {
  const [open, setOpen] = useState(false);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" className="ml-auto shrink-0">
          Notification History
        </Button>
      </DialogTrigger>
      <DialogContent className="h-[90dvh] max-h-[90dvh] w-[calc(100vw-2rem)] max-w-7xl overflow-hidden">
        <DialogHeader className="shrink-0 pr-12">
          <DialogTitle>Notification History</DialogTitle>
          <DialogDescription>
            Read-only Ops history. Sent is the sender’s success status, not a
            delivery or read receipt. Class details reflect the current
            schedule. All times are IST.
          </DialogDescription>
        </DialogHeader>
        {/* No history fetch until opened; backend authorization is unchanged. */}
        {open && <NotificationHistory />}
      </DialogContent>
    </Dialog>
  );
}
