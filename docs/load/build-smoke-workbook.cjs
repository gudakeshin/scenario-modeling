/**
 * Builds docs/load/load-smoke.xlsx, the small spreadsheet model used by the
 * k6 smoke test. It mirrors the minimal workbook in backend/src/tests/e2e.test.ts,
 * which passes analyst validation: one input lever (Assumptions!B2) feeds the
 * P&L through a formula chain, so no lever is inert.
 *
 * Regenerate with:  node docs/load/build-smoke-workbook.cjs
 */
const path = require("node:path");

// exceljs is a backend dependency; resolve it from there.
const ExcelJS = require(require.resolve("exceljs", {
  paths: [path.join(__dirname, "..", "..", "backend")],
}));

async function main() {
  const wb = new ExcelJS.Workbook();

  const assumptions = wb.addWorksheet("Assumptions");
  assumptions.getCell("A1").value = "All figures in INR Million";
  assumptions.getCell("A2").value = "Volume Growth";
  assumptions.getCell("B2").value = 0.06;
  assumptions.getCell("B4").value = "Base";

  const volume = wb.addWorksheet("Volume_Plan");
  volume.getCell("A1").value = "Product";
  volume.getCell("B1").value = "Apr-24";
  volume.getCell("C1").value = "May-24";
  volume.getCell("D1").value = "FY Total";
  volume.getCell("A2").value = "Bullet";
  volume.getCell("B2").value = { formula: "Assumptions!B2*1000", result: 60 };

  const pnl = wb.addWorksheet("P&L");
  pnl.getCell("A1").value = "Revenue";
  pnl.getCell("B1").value = { formula: "Volume_Plan!B2*100", result: 6000 };

  const out = path.join(__dirname, "load-smoke.xlsx");
  await wb.xlsx.writeFile(out);
  console.log("wrote", out);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
