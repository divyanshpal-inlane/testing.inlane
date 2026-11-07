// Excel export for the Schedule Management stat-card drill-downs: new
// requests today, new requests still pending, and requests resolved today.
//
// One sheet: a title block, then a headed table (S.No / Learner Name /
// Phone Number / Email / [Status] / Requested|Resolved At) that admins can
// filter and sort. exceljs is dynamically imported so it stays out of the main bundle and
// only loads when an admin actually clicks Export.
import { format } from "date-fns";
import { saveAs } from "file-saver";

import type { LeadStageResult } from "@/lib/cratioLeadStage";
import type { SchedulingRequestDrilldownRow } from "@/queries/preferences";

const HEADER_FILL = "1F2937"; // slate-800
const HEADER_FONT = "FFFFFF";
const TITLE_FONT = "111827";
const SUBTITLE_FONT = "6B7280"; // gray-500

const solidFill = (hex: string) =>
  ({
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: `FF${hex}` },
  }) as const;

export type SchedulingRequestExportKind =
  "newToday" | "pending" | "resolvedToday";

type ExportConfig = {
  sheetName: string;
  title: string;
  /** Shown after the date, e.g. "New student requests that came in on …" */
  subtitle: (count: number, dateLabel: string) => string;
  headers: string[];
  widths: number[];
  timeColumn: "created_at" | "updated_at";
  /** The pending/resolved lists state their status in the title. */
  showStatus: boolean;
  fileName: string;
};

const CONFIG: Record<SchedulingRequestExportKind, ExportConfig> = {
  newToday: {
    sheetName: "New Requests Today",
    title: "New Requests Today",
    subtitle: (count, dateLabel) =>
      `New student requests that came in on ${dateLabel}. Total: ${count}`,
    headers: [
      "S.No",
      "Learner Name",
      "Phone Number",
      "Email",
      "Lead Stage",
      "Status",
      "Requested At",
    ],
    widths: [7, 30, 18, 32, 18, 14, 24],
    timeColumn: "created_at",
    showStatus: true,
    fileName: "new_requests_today",
  },
  pending: {
    sheetName: "Pending Requests",
    title: "Pending New Requests",
    subtitle: (count, dateLabel) =>
      `New student requests still waiting to be scheduled as of ${dateLabel}. Total: ${count}`,
    headers: [
      "S.No",
      "Learner Name",
      "Phone Number",
      "Email",
      "Lead Stage",
      "Requested At",
    ],
    widths: [7, 30, 18, 32, 18, 24],
    timeColumn: "created_at",
    showStatus: false,
    fileName: "new_requests_pending",
  },
  resolvedToday: {
    sheetName: "Resolved Today",
    title: "Resolved Today",
    subtitle: (count, dateLabel) =>
      `New requests that were scheduled (resolved) on ${dateLabel}. Total: ${count}`,
    headers: [
      "S.No",
      "Learner Name",
      "Phone Number",
      "Email",
      "Lead Stage",
      "Resolved At",
    ],
    widths: [7, 30, 18, 32, 18, 24],
    timeColumn: "updated_at",
    showStatus: false,
    fileName: "resolved_today",
  },
};

// An Excel date cell has no timezone: exceljs stores a Date as its UTC
// wall-clock serial, so a 03:51 PM IST request written straight through opens
// as 10:21 AM in the sheet. Rebuild the instant from the local calendar fields
// under UTC so the sheet shows the same clock time as the drill-down dialog.
function toSheetDate(value: string | Date): Date {
  const local = new Date(value);
  return new Date(
    Date.UTC(
      local.getFullYear(),
      local.getMonth(),
      local.getDate(),
      local.getHours(),
      local.getMinutes(),
      local.getSeconds(),
    ),
  );
}

// "completed" → "Completed", "half_paid" → "Half paid"
function formatStatus(status: string | null | undefined): string {
  if (!status) return "—";
  const words = status.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export async function exportSchedulingRequestsWorkbook(
  rows: SchedulingRequestDrilldownRow[],
  kind: SchedulingRequestExportKind,
  leadStages: Record<string, LeadStageResult> = {},
  generatedAt: Date = new Date(),
): Promise<void> {
  const config = CONFIG[kind];
  const mod = await import("exceljs");
  const ExcelJS: typeof import("exceljs") =
    (mod as { default?: typeof import("exceljs") }).default ?? mod;

  const wb = new ExcelJS.Workbook();
  wb.creator = "Lane Admin";
  wb.created = generatedAt;

  const ws = wb.addWorksheet(config.sheetName, {
    views: [{ state: "frozen", ySplit: 4 }],
  });

  // --- title block ---------------------------------------------------------
  const lastCol = config.headers.length;
  ws.mergeCells(1, 1, 1, lastCol);
  const title = ws.getCell(1, 1);
  title.value = config.title;
  title.font = { bold: true, size: 16, color: { argb: `FF${TITLE_FONT}` } };
  title.alignment = { vertical: "middle" };

  ws.mergeCells(2, 1, 2, lastCol);
  const subtitle = ws.getCell(2, 1);
  subtitle.value = config.subtitle(
    rows.length,
    format(generatedAt, "dd MMM yyyy"),
  );
  subtitle.font = { size: 10, color: { argb: `FF${SUBTITLE_FONT}` } };

  // --- header row ----------------------------------------------------------
  const headerRow = ws.getRow(4);
  config.headers.forEach((label, i) => {
    const cell = headerRow.getCell(i + 1);
    cell.value = label;
    cell.font = { bold: true, color: { argb: `FF${HEADER_FONT}` } };
    cell.fill = solidFill(HEADER_FILL);
    cell.alignment = { vertical: "middle", horizontal: "left" };
    cell.border = {
      bottom: { style: "thin", color: { argb: "FFCBD5E1" } },
    };
  });
  headerRow.height = 20;

  // --- data rows -----------------------------------------------------------
  rows.forEach((r, index) => {
    const stage = leadStages[r.id];
    const values: (string | number | Date | null)[] = [
      index + 1,
      r.Learner?.name || "Unknown learner",
      r.Learner?.phone || "—",
      r.Learner?.email || "—",
      stage?.found && stage.stage ? stage.stage : "—",
    ];
    if (config.showStatus) values.push(formatStatus(r.status));

    const when = r[config.timeColumn];
    values.push(when ? toSheetDate(when) : "—");
    const row = ws.addRow(values);

    // Phone numbers and emails are stored as text so leading digits / "+"
    // survive and nothing is turned into a hyperlink/mail link.
    row.getCell(3).numFmt = "@";
    row.getCell(4).numFmt = "@";
    const timeCell = row.getCell(values.length);
    if (when) timeCell.numFmt = "dd mmm yyyy, hh:mm AM/PM";
    timeCell.alignment = { horizontal: "left" };
  });

  config.widths.forEach((width, i) => {
    ws.getColumn(i + 1).width = width;
  });

  ws.autoFilter = {
    from: { row: 4, column: 1 },
    to: { row: 4, column: lastCol },
  };

  const buffer = await wb.xlsx.writeBuffer();
  saveAs(
    new Blob([buffer], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    }),
    `${config.fileName}_${format(generatedAt, "yyyy-MM-dd")}.xlsx`,
  );
}
