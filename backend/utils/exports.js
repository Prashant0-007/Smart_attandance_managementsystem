// Export helpers shared by reports, receipts and certificates (CSV, Excel, PDF).
const PDFDocument = require('pdfkit');
const ExcelJS = require('exceljs');

const cellValue = (row, col) => {
  const raw = col.value ? col.value(row) : row[col.key];
  if (raw === null || raw === undefined) return '';
  if (raw instanceof Date) return raw.toISOString().slice(0, 10);
  if (typeof raw === 'object') return JSON.stringify(raw);
  return String(raw);
};

const csvEscape = (val) => {
  const s = String(val ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function sendCsv(res, filename, columns, rows) {
  const header = columns.map((c) => csvEscape(c.label)).join(',');
  const lines = rows.map((r) => columns.map((c) => csvEscape(cellValue(r, c))).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(`\uFEFF${[header, ...lines].join('\r\n')}`);
}

async function sendExcel(res, filename, columns, rows, sheetName = 'Report') {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Smart Management System';
  const ws = wb.addWorksheet(sheetName);
  ws.columns = columns.map((c) => ({ header: c.label, key: c.key, width: c.width || 22 }));
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF14213D' } };
  ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  for (const r of rows) {
    ws.addRow(Object.fromEntries(columns.map((c) => [c.key, cellValue(r, c)])));
  }
  ws.autoFilter = { from: 'A1', to: { row: 1, column: Math.max(1, columns.length) } };
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  await wb.xlsx.write(res);
  res.end();
}

/**
 * Renders a PDF document. `draw(doc)` may be async; the document is ended automatically.
 */
async function sendPdf(res, filename, draw, options = {}) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  const doc = new PDFDocument({ size: 'A4', margin: 40, ...options, info: { Title: filename, Author: 'Smart Management System' } });
  doc.pipe(res);
  try {
    await draw(doc);
  } catch (err) {
    console.error('[sms] PDF generation failed:', err.message);
  }
  doc.end();
}

/** Simple bordered table renderer used by PDF reports. Returns the Y position after the table. */
function pdfTable(doc, { columns, rows, startX = 40, fontSize = 8, maxWidth = 515, headerColor = '#14213D' }) {
  const totalFlex = columns.reduce((s, c) => s + (c.flex || 1), 0);
  const widths = columns.map((c) => ((c.flex || 1) / totalFlex) * maxWidth);
  let y = doc.y;
  const rowHeight = (text, width, size) => {
    doc.fontSize(size);
    return doc.heightOfString(String(text ?? ''), { width: width - 8 }) + 8;
  };
  const drawRow = (values, opts = {}) => {
    const h = Math.max(16, ...values.map((v, i) => rowHeight(v, widths[i], opts.size || fontSize)));
    if (y + h > doc.page.height - 60) {
      doc.addPage();
      y = 40;
    }
    let x = startX;
    if (opts.fill) doc.rect(startX, y, maxWidth, h).fill(opts.fill);
    values.forEach((v, i) => {
      const text = cellValue(v, { key: i });
      doc.fillColor(opts.color || '#0F172A').font(opts.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(opts.size || fontSize);
      doc.text(String(text ?? ''), x + 4, y + 4, { width: widths[i] - 8, lineBreak: true });
      doc.strokeColor('#CBD5E1').lineWidth(0.5).rect(x, y, widths[i], h).stroke();
      x += widths[i];
    });
    y += h;
  };
  doc.fillColor('#FFFFFF');
  drawRow(columns.map((c) => c.label), { bold: true, fill: headerColor, color: '#FFFFFF' });
  doc.fillColor('#0F172A');
  if (!rows.length) {
    doc.fontSize(fontSize).text('No records found.', startX + 4, y + 8);
    y += 24;
  } else {
    for (const row of rows) drawRow(columns.map((c) => cellValue(row, c)));
  }
  doc.y = y;
  return y;
}

function pdfHeading(doc, { title, subtitle, institution }) {
  doc.fillColor('#7C3AED').fontSize(9).font('Helvetica-Bold').text(String(institution || 'SMART MANAGEMENT SYSTEM').toUpperCase(), { align: 'left' });
  doc.moveDown(0.2);
  doc.fillColor('#14213D').fontSize(18).text(title);
  if (subtitle) doc.fillColor('#475569').fontSize(9).font('Helvetica').text(subtitle);
  doc.moveDown(0.6);
  doc.y += 6;
  return doc.y;
}

module.exports = { sendCsv, sendExcel, sendPdf, pdfTable, pdfHeading };
