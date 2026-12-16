// Human-readable unique ID generators (student IDs, employee IDs, ticket numbers).
const db = require('../db');

async function nextStudentId(departmentId, year = new Date().getFullYear()) {
  const dept = await db.findById('departments', departmentId);
  const code = (dept?.code || 'GEN').toUpperCase().slice(0, 6);
  const prefix = `SMS-${year}-${code}-`;
  const existing = await db.find('students', { studentId: { $regex: `^${prefix}`, $options: 'i' } });
  let max = 0;
  for (const s of existing) {
    const n = parseInt(String(s.studentId).slice(prefix.length), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${prefix}${String(max + 1).padStart(3, '0')}`;
}

async function nextEmployeeId(departmentId, year = new Date().getFullYear()) {
  const dept = await db.findById('departments', departmentId);
  const code = (dept?.code || 'GEN').toUpperCase().slice(0, 6);
  const prefix = `EMP-${code}-`;
  const existing = await db.find('faculty', { employeeId: { $regex: `^${prefix}`, $options: 'i' } });
  let max = 0;
  for (const f of existing) {
    const n = parseInt(String(f.employeeId).slice(prefix.length), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${prefix}${String(max + 1).padStart(3, '0')}`;
}

async function nextTicketNo() {
  const year = new Date().getFullYear();
  const prefix = `TKT-${year}-`;
  const existing = await db.find('grievances', { ticketNo: { $regex: `^${prefix}` } });
  let max = 0;
  for (const g of existing) {
    const n = parseInt(String(g.ticketNo).slice(prefix.length), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${prefix}${String(max + 1).padStart(4, '0')}`;
}

module.exports = { nextStudentId, nextEmployeeId, nextTicketNo };
