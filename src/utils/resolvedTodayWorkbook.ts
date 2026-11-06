// Excel export for the "Resolved today" drill-down on Schedule Management
// (new scheduling requests that were completed/scheduled today).
//
// One sheet: a title block, then a headed table (S.No / Learner Name /
// Phone Number / Resolved At) that admins can filter and sort. exceljs is
// dynamically imported so it stays out of the main bundle and only loads when
// an admin actually clicks Export.
import { format } from "date-fns";
import { saveAs } from "file-saver";

import type { ResolvedTodayRequest } from "@/queries/preferences";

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

const HEADERS = ["S.No", "Learner Name", "Phone Number", "Resolved At"];

export async function exportResolvedTodayWorkbook(
  rows: ResolvedTodayRequest[],
  generatedAt: Date = new Date(),
): Promise<void> {
  const mod = await import("exceljs");
  const ExcelJS: typeof import("exceljs") =
    (mod as { default?: typeof import("exceljs") }).default ?? mod;

  const wb = new ExcelJS.Workbook();
  wb.creator = "Lane Admin";
  wb.created = generatedAt;

  const ws = wb.addWorksheet("Resolved Today", {
    views: [{ state: "frozen", ySplit: 4 }],
  });

  // --- title block ---------------------------------------------------------
  const lastCol = HEADERS.length;
  ws.mergeCells(1, 1, 1, lastCol);
  const title = ws.getCell(1, 1);
  title.value = "Resolved Today";
  title.font = { bold: true, size: 16, color: { argb: `FF${TITLE_FONT}` } };
  title.alignment = { vertical: "middle" };

  ws.mergeCells(2, 1, 2, lastCol);
  const subtitle = ws.getCell(2, 1);
  subtitle.value = `New requests that were scheduled (resolved) on ${format(
    generatedAt,
    "dd MMM yyyy",
  )}. Total: ${rows.length}`;
  subtitle.font = { size: 10, color: { argb: `FF${SUBTITLE_FONT}` } };

  // --- header row ----------------------------------------------------------
  const headerRow = ws.getRow(4);
  HEADERS.forEach((label, i) => {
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
    const row = ws.addRow([
      index + 1,
      r.Learner?.name || "Unknown learner",
      r.Learner?.phone || "—",
      new Date(r.updated_at),
    ]);
    // Phone numbers are stored as text so leading digits / "+" survive.
    row.getCell(3).numFmt = "@";
    row.getCell(4).numFmt = "dd mmm yyyy, hh:mm AM/PM";
    row.getCell(4).alignment = { horizontal: "left" };
  });

  ws.getColumn(1).width = 7;
  ws.getColumn(2).width = 30;
  ws.getColumn(3).width = 18;
  ws.getColumn(4).width = 24;

  ws.autoFilter = {
    from: { row: 4, column: 1 },
    to: { row: 4, column: lastCol },
  };

  const buffer = await wb.xlsx.writeBuffer();
  saveAs(
    new Blob([buffer], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    }),
    `resolved_today_${format(generatedAt, "yyyy-MM-dd")}.xlsx`,
  );
}
