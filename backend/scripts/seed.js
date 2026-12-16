/* Demo data seeder for Smart Management System (SMS).
 * Usage: npm run seed            (adds demo data if store is empty)
 *        npm run seed -- --force (wipes collections first)
 * Demo password for every account: Admin@123
 */
const bcrypt = require('bcryptjs');
const db = require('../db');
const { gradeFor, getSettings } = require('../services/settings');

const PASSWORD = 'Admin@123';
const iso = (d) => new Date(d).toISOString();
const day = (offsetDays, hour = 10, minute = 0) => {
  const d = new Date();
  d.setHours(hour, minute, 0, 0);
  d.setDate(d.getDate() + offsetDays);
  return d;
};

const COLLECTIONS = [
  'institutionSettings', 'departments', 'courses', 'semesters', 'subjects', 'academicYears', 'users', 'students', 'faculty',
  'leaveRequests', 'attendance', 'attendanceCorrections', 'assignments', 'submissions', 'examinations', 'results', 'timetables',
  'notices', 'notifications', 'grievances', 'companies', 'jobs', 'applications', 'certifications', 'scholarships',
  'scholarshipApplications', 'events', 'eventRegistrations', 'libraryBooks', 'libraryTransactions', 'feeStructures', 'feeRecords',
  'iqacRecords', 'feedbacks', 'aptitudeQuestions', 'quizAttempts', 'chatHistory', 'auditLogs',
];

async function seed({ force = false, quiet = false } = {}) {
  await db.initStore();
  const log = (...a) => {
    if (!quiet) console.log('[seed]', ...a);
  };

  const existing = await db.count('users', {});
  if (existing > 0 && !force) {
    log(`Store already has ${existing} users — skipping seed (use --force to reset).`);
    return { skipped: true };
  }
  if (force) {
    for (const c of COLLECTIONS) await db.deleteMany(c, {});
    log('Cleared collections.');
  }

  const hash = await bcrypt.hash(PASSWORD, 10);
  const now = new Date();

  /* ---------------------------- academic structure ---------------------------- */
  const academicYears = [
    { _id: 'ay_2024', name: '2024 - 2025', startDate: iso('2024-07-01'), endDate: iso('2025-05-31'), isCurrent: false },
    { _id: 'ay_2025', name: '2025 - 2026', startDate: iso('2025-07-01'), endDate: iso('2026-05-31'), isCurrent: true },
  ];
  const departments = [
    { _id: 'dep_cse', name: 'Computer Science & Engineering', code: 'CSE', building: 'Block A', establishedYear: 2005, description: 'Core computing, software systems and AI.' },
    { _id: 'dep_it', name: 'Information Technology', code: 'IT', building: 'Block B', establishedYear: 2008, description: 'Applied IT, web systems, data and networks.' },
    { _id: 'dep_ece', name: 'Electronics & Communication', code: 'ECE', building: 'Block C', establishedYear: 2006, description: 'VLSI, embedded systems and communications.' },
    { _id: 'dep_mech', name: 'Mechanical Engineering', code: 'MECH', building: 'Block D', establishedYear: 2004, description: 'Design, thermal and manufacturing.' },
    { _id: 'dep_mba', name: 'Management Studies', code: 'MBA', building: 'Block E', establishedYear: 2010, description: 'Business administration and finance.' },
  ];
  const courses = [
    { _id: 'crs_btit', name: 'B.Sc. Information Technology', code: 'BSIT', departmentId: 'dep_it', degreeType: 'UG', durationYears: 3, totalSemesters: 6 },
    { _id: 'crs_btcse', name: 'B.Tech Computer Science', code: 'BTCSE', departmentId: 'dep_cse', degreeType: 'UG', durationYears: 4, totalSemesters: 8 },
    { _id: 'crs_bca', name: 'Bachelor of Computer Applications', code: 'BCA', departmentId: 'dep_cse', degreeType: 'UG', durationYears: 3, totalSemesters: 6 },
    { _id: 'crs_btece', name: 'B.Tech Electronics', code: 'BTECE', departmentId: 'dep_ece', degreeType: 'UG', durationYears: 4, totalSemesters: 8 },
    { _id: 'crs_mba', name: 'Master of Business Administration', code: 'MBA', departmentId: 'dep_mba', degreeType: 'PG', durationYears: 2, totalSemesters: 4 },
  ];
  const semesters = [];
  for (const c of courses) {
    for (let n = 1; n <= c.totalSemesters; n++) {
      semesters.push({ _id: `sem_${c.code}_${n}`, name: `${c.code} Semester ${n}`, number: n, courseId: c._id, isActive: true });
    }
  }

  /* ------------------------------- users ------------------------------- */
  const mkUser = (id, name, email, role, extra = {}) => ({
    _id: id, name, email, password: hash, role, phone: '+91 98765 ' + String(10000 + id.length * 137).slice(0, 5),
    designation: '', departmentId: '', isActive: true, ...extra,
  });
  const users = [
    mkUser('u_super', 'Aarav Menon', 'superadmin@sms.edu', 'super_admin', { designation: 'System Administrator' }),
    mkUser('u_principal', 'Dr. Meera Krishnan', 'principal@sms.edu', 'principal', { designation: 'Principal' }),
    mkUser('u_hod_it', 'Dr. Rajesh Nair', 'hod.it@sms.edu', 'hod', { designation: 'Head of Department', departmentId: 'dep_it' }),
    mkUser('u_hod_cse', 'Dr. Kavita Sharma', 'hod.cse@sms.edu', 'hod', { designation: 'Head of Department', departmentId: 'dep_cse' }),
    mkUser('u_fac1', 'Prof. Ananya Iyer', 'faculty@sms.edu', 'faculty', { designation: 'Assistant Professor', departmentId: 'dep_it' }),
    mkUser('u_fac2', 'Prof. Vikram Desai', 'vikram@sms.edu', 'faculty', { designation: 'Associate Professor', departmentId: 'dep_it' }),
    mkUser('u_fac3', 'Prof. Sneha Kapoor', 'sneha@sms.edu', 'faculty', { designation: 'Assistant Professor', departmentId: 'dep_cse' }),
    mkUser('u_fac4', 'Prof. Arjun Rao', 'arjun@sms.edu', 'faculty', { designation: 'Assistant Professor', departmentId: 'dep_it' }),
    mkUser('u_student', 'Rohan Verma', 'student@sms.edu', 'student', { departmentId: 'dep_it' }),
    mkUser('u_acct', 'Priya Sundaram', 'accountant@sms.edu', 'accountant', { designation: 'Accounts Officer' }),
    mkUser('u_lib', 'Deepak Joshi', 'librarian@sms.edu', 'librarian', { designation: 'Chief Librarian' }),
    mkUser('u_place', 'Neha Bhatt', 'placement@sms.edu', 'placement_officer', { designation: 'Training & Placement Officer' }),
    mkUser('u_iqac', 'Dr. Suresh Pillai', 'iqac@sms.edu', 'iqac_coordinator', { designation: 'IQAC Coordinator' }),
    mkUser('u_staff', 'Lakshmi Devi', 'staff@sms.edu', 'admin_staff', { designation: 'Administrative Staff' }),
  ];

  /* ------------------------------ faculty ------------------------------ */
  const faculty = [
    { _id: 'fac_1', userId: 'u_fac1', employeeId: 'FAC-IT-001', departmentId: 'dep_it', designation: 'Assistant Professor', qualification: 'M.Tech (CSE)', specialization: 'Web Systems & Cloud', dateOfJoining: iso('2019-07-15'), experienceYears: 7, employmentType: 'full_time', officeRoom: 'B-204', status: 'active' },
    { _id: 'fac_2', userId: 'u_fac2', employeeId: 'FAC-IT-002', departmentId: 'dep_it', designation: 'Associate Professor', qualification: 'Ph.D (Data Science)', specialization: 'Machine Learning & Analytics', dateOfJoining: iso('2015-06-01'), experienceYears: 12, employmentType: 'full_time', officeRoom: 'B-210', status: 'active' },
    { _id: 'fac_3', userId: 'u_fac3', employeeId: 'FAC-CSE-003', departmentId: 'dep_cse', designation: 'Assistant Professor', qualification: 'M.Tech (CSE)', specialization: 'Algorithms & Compilers', dateOfJoining: iso('2020-01-10'), experienceYears: 6, employmentType: 'full_time', officeRoom: 'A-108', status: 'active' },
    { _id: 'fac_4', userId: 'u_fac4', employeeId: 'FAC-IT-004', departmentId: 'dep_it', designation: 'Assistant Professor', qualification: 'M.Tech (IT)', specialization: 'Cyber Security & Networks', dateOfJoining: iso('2021-08-02'), experienceYears: 4, employmentType: 'full_time', officeRoom: 'B-206', status: 'active' },
    { _id: 'fac_hod_it', userId: 'u_hod_it', employeeId: 'FAC-IT-000', departmentId: 'dep_it', designation: 'Professor & HOD', qualification: 'Ph.D (Computer Science)', specialization: 'Distributed Systems', dateOfJoining: iso('2011-07-01'), experienceYears: 16, employmentType: 'full_time', officeRoom: 'B-200', status: 'active' },
    { _id: 'fac_hod_cse', userId: 'u_hod_cse', employeeId: 'FAC-CSE-000', departmentId: 'dep_cse', designation: 'Professor & HOD', qualification: 'Ph.D (CSE)', specialization: 'AI & Robotics', dateOfJoining: iso('2012-06-01'), experienceYears: 15, employmentType: 'full_time', officeRoom: 'A-100', status: 'active' },
  ];
  for (const d of departments) {
    const h = faculty.find((f) => f.departmentId === d._id && f.designation.includes('HOD'));
    if (h) { d.hodId = h._id; d.hodName = users.find((u) => u._id === h.userId).name; }
  }

  /* ------------------------------ subjects ------------------------------ */
  const subjects = [
    { _id: 'sub_it501', name: 'Web Technologies', code: 'IT501', departmentId: 'dep_it', courseId: 'crs_btit', semester: 5, credits: 4, type: 'theory', facultyId: 'fac_1', maxMarks: 100 },
    { _id: 'sub_it502', name: 'Database Management Systems', code: 'IT502', departmentId: 'dep_it', courseId: 'crs_btit', semester: 5, credits: 4, type: 'theory', facultyId: 'fac_2', maxMarks: 100 },
    { _id: 'sub_it503', name: 'Data Structures & Algorithms', code: 'IT503', departmentId: 'dep_it', courseId: 'crs_btit', semester: 5, credits: 4, type: 'theory', facultyId: 'fac_hod_it', maxMarks: 100 },
    { _id: 'sub_it504', name: 'Computer Networks', code: 'IT504', departmentId: 'dep_it', courseId: 'crs_btit', semester: 5, credits: 3, type: 'theory', facultyId: 'fac_4', maxMarks: 100 },
    { _id: 'sub_it505', name: 'Operating Systems', code: 'IT505', departmentId: 'dep_it', courseId: 'crs_btit', semester: 5, credits: 3, type: 'theory', facultyId: 'fac_2', maxMarks: 100 },
    { _id: 'sub_it506', name: 'Web Technologies Lab', code: 'IT506', departmentId: 'dep_it', courseId: 'crs_btit', semester: 5, credits: 2, type: 'practical', facultyId: 'fac_1', maxMarks: 50 },
    { _id: 'sub_cse501', name: 'Design & Analysis of Algorithms', code: 'CSE501', departmentId: 'dep_cse', courseId: 'crs_btcse', semester: 5, credits: 4, type: 'theory', facultyId: 'fac_3', maxMarks: 100 },
    { _id: 'sub_cse502', name: 'Software Engineering', code: 'CSE502', departmentId: 'dep_cse', courseId: 'crs_btcse', semester: 5, credits: 3, type: 'theory', facultyId: 'fac_3', maxMarks: 100 },
    { _id: 'sub_cse503', name: 'Computer Networks', code: 'CSE503', departmentId: 'dep_cse', courseId: 'crs_btcse', semester: 5, credits: 4, type: 'theory', facultyId: 'fac_hod_cse', maxMarks: 100 },
    { _id: 'sub_ece501', name: 'Digital Signal Processing', code: 'ECE501', departmentId: 'dep_ece', courseId: 'crs_btece', semester: 5, credits: 4, type: 'theory', facultyId: '', maxMarks: 100 },
  ].map((s) => ({ ...s, isActive: true }));

  /* ------------------------------ students ------------------------------ */
  const names = [
    'Rohan Verma', 'Isha Patel', 'Karan Mehta', 'Ananya Reddy', 'Siddharth Rao', 'Meghana Nair',
    'Aditya Kulkarni', 'Pooja Shetty', 'Rahul Chauhan', 'Tanya Fernandes', 'Nikhil Jain', 'Shruti Deshmukh',
    'Varun Kapoor', 'Divya Menon', 'Aman Bhatia', 'Riya Sharma',
  ];
  const deptPlan = [
    { dept: 'dep_it', course: 'crs_btit', sem: 5, count: 12, code: 'IT' },
    { dept: 'dep_cse', course: 'crs_btcse', sem: 5, count: 4, code: 'CSE' },
  ];
  const students = [];
  const studentUsers = [];
  let si = 0;
  for (const plan of deptPlan) {
    for (let i = 0; i < plan.count; i++, si++) {
      const name = names[si % names.length];
      const isDemo = si === 0;
      const uid = isDemo ? 'u_student' : `u_st_${si}`;
      if (!isDemo) {
        studentUsers.push(mkUser(uid, name, `student${si}@sms.edu`, 'student', { departmentId: plan.dept, phone: `+91 90000 ${String(10000 + si)}` }));
      }
      const sid = `${isDemo ? 'sms_demo' : `st_${si}`}`;
      students.push({
        _id: sid,
        userId: uid,
        studentId: `${plan.code === 'IT' ? 'SMS-IT' : 'SMS-CS'}-2023-${String(i + 1).padStart(3, '0')}`,
        rollNo: `${plan.code}23-${String(i + 1).padStart(3, '0')}`,
        departmentId: plan.dept,
        courseId: plan.course,
        semester: plan.sem,
        section: i % 2 === 0 ? 'A' : 'B',
        academicYearId: 'ay_2025',
        admissionYear: 2023,
        batch: '2023-2026',
        dob: iso(new Date(2004 + (i % 3), (i * 3) % 12, 5 + (i % 20))),
        gender: i % 2 === 0 ? 'male' : 'female',
        bloodGroup: ['O+', 'A+', 'B+', 'AB+', 'O-'][i % 5],
        address: `${10 + i}, ${['MG Road', 'Park Street', 'Lake View', 'Green Hills'][i % 4]}`,
        city: 'Bengaluru',
        state: 'Karnataka',
        pincode: '560001',
        guardianName: `${['Suresh', 'Ramesh', 'Prakash', 'Sunita'][i % 4]} ${name.split(' ')[1] || 'Kumar'}`,
        guardianPhone: `+91 98${String(20000000 + i * 1377).slice(0, 8)}`,
        guardianEmail: `guardian${si}@example.com`,
        category: ['general', 'obc', 'sc', 'ews'][i % 4],
        status: i === plan.count - 1 ? 'inactive' : 'active',
        cgpa: 6.4 + ((i * 7) % 9) * 0.3,
        skills: i % 3 === 0 ? ['JavaScript', 'React', 'Node.js'] : i % 3 === 1 ? ['Python', 'SQL', 'Excel'] : ['Java', 'Spring Boot', 'SQL'],
        documents: [],
        profilePhoto: '',
        feeCategory: i % 4 === 0 ? 'scholarship' : i % 5 === 0 ? 'management' : 'regular',
        createdAt: iso(day(-400)),
      });
    }
  }
  const itStudents = students.filter((s) => s.departmentId === 'dep_it');
  const cseStudents = students.filter((s) => s.departmentId === 'dep_cse');

  /* ------------------------------ timetable ------------------------------ */
  const IT_TT_SUBJECTS = [
    { subjectId: 'sub_it501', facultyId: 'fac_1', room: 'B-201' },
    { subjectId: 'sub_it502', facultyId: 'fac_2', room: 'B-202' },
    { subjectId: 'sub_it503', facultyId: 'fac_hod_it', room: 'B-203' },
    { subjectId: 'sub_it504', facultyId: 'fac_4', room: 'B-204' },
    { subjectId: 'sub_it505', facultyId: 'fac_2', room: 'B-202' },
  ];
  const timetable = [];
  const daysOfWeek = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  daysOfWeek.forEach((d, di) => {
    for (let p = 1; p <= 5; p++) {
      const pick = IT_TT_SUBJECTS[(p + di) % IT_TT_SUBJECTS.length];
      timetable.push({
        departmentId: 'dep_it', courseId: 'crs_btit', semester: 5, section: 'A', day: d, period: p,
        startTime: `${9 + p - 1}:00`, endTime: `${9 + p - 1}:50`, subjectId: pick.subjectId, facultyId: pick.facultyId, room: pick.room, academicYearId: 'ay_2025',
      });
      if (p <= 2 && di < 3) {
        timetable.push({
          departmentId: 'dep_it', courseId: 'crs_btit', semester: 5, section: 'B', day: d, period: p + 5,
          startTime: `${14 + p - 1}:00`, endTime: `${14 + p - 1}:50`, subjectId: IT_TT_SUBJECTS[(p + di + 1) % 5].subjectId,
          facultyId: IT_TT_SUBJECTS[(p + di + 1) % 5].facultyId, room: 'B-205', academicYearId: 'ay_2025',
        });
      }
    }
  });

  /* ------------------------------ attendance ------------------------------ */
  const attendance = [];
  const sessionDates = [];
  for (let back = 42; back >= 0 && sessionDates.length < 14; back--) {
    const dt = day(-back);
    const dow = dt.getDay();
    if (dow === 0) continue;
    sessionDates.push(dt);
  }
  const attendanceSubjects = ['sub_it501', 'sub_it502', 'sub_it503', 'sub_it504', 'sub_it505'];
  let attSeq = 0;
  for (const subId of attendanceSubjects) {
    const sub = subjects.find((s) => s._id === subId);
    sessionDates.slice(0, 10).forEach((dt, di) => {
      const records = itStudents.map((s, sti) => {
        // Deterministic pattern: student 3 (Karan) and 9 (Tanya) are defaulters.
        const seedNum = (sti * 7 + di * 5 + subId.charCodeAt(6)) % 11;
        const defaulter = sti === 3 || sti === 9;
        let status = 'present';
        if (defaulter && seedNum % 3 !== 0) status = 'absent';
        else if (seedNum === 10) status = 'absent';
        else if (seedNum === 9 || seedNum === 4) status = 'late';
        return { studentId: s._id, status, remarks: status === 'absent' ? 'Not present' : '' };
      });
      attendance.push({
        _id: `att_${attSeq++}`,
        subjectId: subId, facultyId: sub.facultyId, departmentId: 'dep_it', courseId: 'crs_btit', semester: 5, section: 'A',
        date: iso(dt), period: (di % 5) + 1, topic: `${sub.name} — Unit ${Math.floor(di / 2) + 1}`,
        records, conducted: true, edited: false, editHistory: [], locked: false,
      });
    });
  }

  /* ------------------------------ assignments ------------------------------ */
  const assignments = [
    { _id: 'asg_1', title: 'Build a responsive portfolio using Flexbox & Grid', description: 'Create a semantic, responsive personal portfolio page. Submit a live link or zipped source.', subjectId: 'sub_it501', departmentId: 'dep_it', courseId: 'crs_btit', semester: 5, section: 'A', facultyId: 'fac_1', dueDate: iso(day(7, 23, 59)), maxMarks: 20, attachments: [], status: 'active' },
    { _id: 'asg_2', title: 'Normalise an ER diagram for a campus store (3NF)', description: 'Produce ER diagram + normalised relational schema with reasoning.', subjectId: 'sub_it502', departmentId: 'dep_it', courseId: 'crs_btit', semester: 5, section: 'A', facultyId: 'fac_2', dueDate: iso(day(3, 23, 59)), maxMarks: 25, attachments: [], status: 'active' },
    { _id: 'asg_3', title: 'AVL tree rotations & balancing (assignment set)', description: 'Solve all 6 problems on AVL insertion, deletion and rotations.', subjectId: 'sub_it503', departmentId: 'dep_it', courseId: 'crs_btit', semester: 5, section: 'A', facultyId: 'fac_hod_it', dueDate: iso(day(-4, 23, 59)), maxMarks: 20, attachments: [], status: 'active' },
    { _id: 'asg_4', title: 'Subnetting worksheet', description: 'Complete the CIDR subnetting worksheet for the given topology.', subjectId: 'sub_it504', departmentId: 'dep_it', courseId: 'crs_btit', semester: 5, section: 'A', facultyId: 'fac_4', dueDate: iso(day(10, 23, 59)), maxMarks: 15, attachments: [], status: 'active' },
    { _id: 'asg_5', title: 'CPU scheduling simulation report', description: 'Compare FCFS, SJF and Round Robin on the given workload. Submit the report.', subjectId: 'sub_it505', departmentId: 'dep_it', courseId: 'crs_btit', semester: 5, section: 'A', facultyId: 'fac_2', dueDate: iso(day(-1, 23, 59)), maxMarks: 20, attachments: [], status: 'active' },
  ];
  const submissions = [];
  assignments.forEach((a, ai) => {
    itStudents.forEach((s, sti) => {
      if ((sti + ai) % 4 === 0) return; // some students haven't submitted
      const late = (sti + ai) % 5 === 0;
      const evaluated = (sti + ai) % 3 === 0 && !late;
      submissions.push({
        _id: `sub_${a._id}_${s._id}`,
        assignmentId: a._id,
        studentId: s._id,
        submittedAt: iso(day(late ? -ai - 3 : 2, 18)),
        textAnswer: `Submission for ${a.title} by ${s.rollNo}.`,
        files: [],
        status: late ? 'late' : evaluated ? 'evaluated' : 'submitted',
        lateByDays: late ? 2 : 0,
        marks: evaluated ? Math.round(13 + ((sti * 3 + ai) % 8)) : null,
        feedback: evaluated ? 'Good effort. Add more detail in the analysis section.' : '',
        evaluatedBy: evaluated ? a.facultyId : null,
        evaluatedAt: evaluated ? iso(day(1)) : null,
      });
    });
  });

  /* ------------------------------ examinations & results ------------------------------ */
  const examinations = [
    { _id: 'exam_mid', name: 'Internal Assessment II — Semester 5', type: 'internal', departmentId: 'dep_it', courseId: 'crs_btit', semester: 5, academicYearId: 'ay_2025', startDate: iso(day(-20)), endDate: iso(day(-16)), schedule: [], status: 'completed', published: true, publishedAt: iso(day(-10)), createdBy: 'u_hod_it' },
    { _id: 'exam_end', name: 'End Semester Examination — Semester 5', type: 'semester', departmentId: 'dep_it', courseId: 'crs_btit', semester: 5, academicYearId: 'ay_2025', startDate: iso(day(14)), endDate: iso(day(24)), schedule: [], status: 'scheduled', published: false, createdBy: 'u_hod_it' },
    { _id: 'exam_cse_mid', name: 'Internal Assessment II — B.Tech CSE Sem 5', type: 'internal', departmentId: 'dep_cse', courseId: 'crs_btcse', semester: 5, academicYearId: 'ay_2025', startDate: iso(day(-20)), endDate: iso(day(-17)), schedule: [], status: 'scheduled', published: false, createdBy: 'u_hod_cse' },
  ];
  const results = [];
  const settings = await getSettings();
  itStudents.forEach((s, sti) => {
    attendanceSubjects.forEach((subId, si2) => {
      const maxMarks = 100;
      const passMarks = 40;
      const base = 46 + ((sti * 7 + si2 * 13) % 48);
      const marksObtained = Math.min(98, base);
      const g = gradeFor(marksObtained, settings);
      results.push({
        _id: `res_mid_${s._id}_${subId}`,
        examinationId: 'exam_mid',
        studentId: s._id,
        subjectId: subId,
        marksObtained,
        maxMarks,
        passMarks,
        grade: g.grade,
        gradePoint: g.gradePoint,
        status: 'published',
        enteredBy: subjects.find((x) => x._id === subId).facultyId,
        verifiedBy: 'u_hod_it',
        verifiedAt: iso(day(-12)),
        publishedAt: iso(day(-10)),
        remarks: marksObtained < 40 ? 'Needs improvement' : '',
      });
    });
  });

  /* ------------------------------ notices / notifications ------------------------------ */
  const notices = [
    { _id: 'ntc_1', title: 'Internal Assessment II results published', body: 'Semester 5 internal assessment results are now available in the Results section. Students may raise corrections with their subject faculty within 3 days.', audience: ['students', 'faculty'], category: 'examination', priority: 'high', publishedBy: 'u_super', pinned: true, createdAt: iso(day(-10)) },
    { _id: 'ntc_2', title: 'National Tech Fest 2026 — registrations open', body: 'Register for hackathon, paper presentation and robotics events. Volunteers are also needed for event coordination.', audience: ['students', 'faculty', 'all'], category: 'event', priority: 'normal', publishedBy: 'u_super', pinned: false, createdAt: iso(day(-3)) },
    { _id: 'ntc_3', title: 'Library book return reminder', body: 'All borrowed books must be returned before the semester break. Overdue fines apply as per policy.', audience: ['students'], category: 'general', priority: 'normal', publishedBy: 'u_lib', pinned: false, createdAt: iso(day(-2)) },
    { _id: 'ntc_4', title: 'Campus placement drive — 12 companies visiting in March', body: 'Eligible final-year students should complete their placement profile and upload their resume.', audience: ['students'], category: 'placement', priority: 'high', publishedBy: 'u_place', pinned: true, createdAt: iso(day(-1)) },
  ];
  const notifications = [
    { _id: 'ntf_1', userId: 'u_student', title: 'Assignment due soon', message: 'Normalise an ER diagram for a campus store — due in 3 days.', type: 'assignment', link: '/assignments', read: false },
    { _id: 'ntf_2', userId: 'u_student', title: 'Attendance alert', message: 'Your attendance in Computer Networks is 71%, below the 75% requirement.', type: 'attendance', link: '/attendance', read: false },
    { _id: 'ntf_3', userId: 'u_student', title: 'Result published', message: 'Internal Assessment II results are now available.', type: 'result', link: '/exams/results', read: true, readAt: iso(day(-9)) },
    { _id: 'ntf_4', userId: 'u_faculty', title: 'Submissions awaiting evaluation', message: '13 submissions are awaiting your evaluation.', type: 'assignment', link: '/assignments', read: false },
    { _id: 'ntf_5', userId: 'u_hod_it', title: 'Academic risk alert', message: '2 students in IT Semester 5 are flagged as high risk.', type: 'alert', link: '/analytics', read: false },
    { _id: 'ntf_6', userId: 'u_super', title: 'Backup reminder', message: 'Create a snapshot backup for this week.', type: 'system', link: '/system', read: false },
  ];

  /* ------------------------------ grievances ------------------------------ */
  const grievances = [
    { _id: 'grv_1', ticketNo: 'SMS-GRV-0001', studentId: 'sms_demo', userId: 'u_student', category: 'bonafide', subject: 'Bonafide certificate for passport application', description: 'Requesting a bonafide certificate mentioning my student status and course details.', departmentId: 'dep_it', priority: 'normal', status: 'under_review', assignedTo: 'u_staff', remarks: [{ by: 'u_staff', authorName: 'Lakshmi Devi', text: 'Verifying records, certificate will be issued in 2 days.', status: 'under_review', createdAt: iso(day(-2)) }], attachments: [], createdAt: iso(day(-4)) },
    { _id: 'grv_2', ticketNo: 'SMS-GRV-0002', studentId: 'sms_demo', userId: 'u_student', category: 'fee', subject: 'Fee receipt not reflecting scholarship waiver', description: 'My scholarship waiver has not been applied to the semester fee record.', departmentId: 'dep_it', priority: 'high', status: 'assigned', assignedTo: 'u_acct', remarks: [{ by: 'u_acct', authorName: 'Priya Sundaram', text: 'Assigned to accounts, checking with scholarship cell.', status: 'assigned', createdAt: iso(day(-1)) }], attachments: [], createdAt: iso(day(-3)) },
    { _id: 'grv_3', ticketNo: 'SMS-GRV-0003', studentId: 'st_1', userId: 'u_st_1', category: 'id_card', subject: 'ID card replacement', description: 'My ID card is damaged and I need a replacement.', departmentId: 'dep_it', priority: 'low', status: 'submitted', assignedTo: null, remarks: [], attachments: [], createdAt: iso(day(-1)) },
    { _id: 'grv_4', ticketNo: 'SMS-GRV-0004', studentId: 'st_4', userId: 'u_st_4', category: 'academic', subject: 'Request for attendance correction in DBMS lab', description: 'I attended the lab session on Monday but was marked absent.', departmentId: 'dep_it', priority: 'normal', status: 'resolved', assignedTo: 'u_fac2', remarks: [{ by: 'u_fac2', authorName: 'Prof. Vikram Desai', text: 'Verified and corrected attendance.', status: 'resolved', createdAt: iso(day(-2)) }], attachments: [], resolvedAt: iso(day(-2)), createdAt: iso(day(-6)) },
  ];

  /* ------------------------------ placement ------------------------------ */
  const companies = [
    { _id: 'cmp_1', name: 'TechNova Solutions', industry: 'Software Product', website: 'https://technova.example.com', hrName: 'Shreya Malhotra', hrEmail: 'hr@technova.example.com', hrPhone: '+91 80 4000 1001', location: 'Bengaluru', description: 'Cloud-native product company.', status: 'active' },
    { _id: 'cmp_2', name: 'DataForge Analytics', industry: 'Data & Analytics', website: 'https://dataforge.example.com', hrName: 'Rohit Anand', hrEmail: 'talent@dataforge.example.com', hrPhone: '+91 80 4000 2002', location: 'Hyderabad', description: 'Analytics consulting for BFSI.', status: 'active' },
    { _id: 'cmp_3', name: 'CloudBridge Infotech', industry: 'IT Services', website: 'https://cloudbridge.example.com', hrName: 'Meenal Rao', hrEmail: 'careers@cloudbridge.example.com', hrPhone: '+91 80 4000 3003', location: 'Pune', description: 'Managed cloud infrastructure.', status: 'active' },
    { _id: 'cmp_4', name: 'FinEdge Systems', industry: 'FinTech', website: 'https://finedge.example.com', hrName: 'Arvind Shenoy', hrEmail: 'jobs@finedge.example.com', hrPhone: '+91 80 4000 4004', location: 'Mumbai', description: 'Payments platform engineering.', status: 'active' },
  ];
  const jobs = [
    { _id: 'job_1', companyId: 'cmp_1', title: 'Software Engineer Trainee', type: 'full_time', description: 'Build and maintain React + Node services.', role: 'Full Stack Developer', location: 'Bengaluru', package: '6.5 LPA', openings: 6, requirements: ['JavaScript', 'React', 'Node.js', 'SQL'], minCgpa: 6.5, eligibleDepartments: ['dep_it', 'dep_cse'], eligibleSemesters: [5, 6, 7, 8], deadline: iso(day(12)), driveDate: iso(day(18)), status: 'open', postedBy: 'u_place' },
    { _id: 'job_2', companyId: 'cmp_2', title: 'Data Analyst Intern', type: 'internship', description: '6-month internship with PPO potential.', role: 'Data Analyst', location: 'Hyderabad', stipend: '25,000/month', openings: 4, requirements: ['Python', 'SQL', 'Excel', 'Statistics'], minCgpa: 6.0, eligibleDepartments: ['dep_it', 'dep_cse'], eligibleSemesters: [5, 6, 7, 8], deadline: iso(day(9)), driveDate: iso(day(15)), status: 'open', postedBy: 'u_place' },
    { _id: 'job_3', companyId: 'cmp_3', title: 'Cloud Support Associate', type: 'full_time', description: 'Support cloud infrastructure for enterprise clients.', role: 'Cloud Engineer', location: 'Pune', package: '5.5 LPA', openings: 8, requirements: ['Linux', 'Networking', 'AWS', 'Scripting'], minCgpa: 6.0, eligibleDepartments: ['dep_it', 'dep_cse', 'dep_ece'], eligibleSemesters: [5, 6, 7, 8], deadline: iso(day(15)), driveDate: iso(day(22)), status: 'open', postedBy: 'u_place' },
    { _id: 'job_4', companyId: 'cmp_4', title: 'Frontend Developer', type: 'full_time', description: 'Own customer-facing dashboards.', role: 'Frontend Engineer', location: 'Mumbai', package: '7 LPA', openings: 3, requirements: ['JavaScript', 'React', 'CSS', 'TypeScript', 'Testing'], minCgpa: 7.0, eligibleDepartments: ['dep_it', 'dep_cse'], eligibleSemesters: [5, 6, 7, 8], deadline: iso(day(20)), driveDate: iso(day(26)), status: 'open', postedBy: 'u_place' },
  ];
  const applications = [
    { _id: 'app_1', jobId: 'job_1', studentId: 'sms_demo', status: 'interview_scheduled', coverNote: 'Strong React and Node.js project experience.', resumeUrl: '', interview: { scheduledAt: iso(day(5, 11)), mode: 'online', location: 'MS Teams', notes: 'Technical round' }, timeline: [{ status: 'applied', at: iso(day(-2)), by: 'u_student' }, { status: 'shortlisted', at: iso(day(-1)), by: 'u_place' }, { status: 'interview_scheduled', at: iso(day(0)), by: 'u_place' }] },
    { _id: 'app_2', jobId: 'job_2', studentId: 'sms_demo', status: 'applied', coverNote: 'Interested in analytics.', resumeUrl: '', timeline: [{ status: 'applied', at: iso(day(-1)), by: 'u_student' }] },
    { _id: 'app_3', jobId: 'job_1', studentId: 'st_1', status: 'shortlisted', coverNote: '', resumeUrl: '', timeline: [{ status: 'applied', at: iso(day(-2)), by: 'u_st_1' }, { status: 'shortlisted', at: iso(day(-1)), by: 'u_place' }] },
    { _id: 'app_4', jobId: 'job_3', studentId: 'st_2', status: 'selected', coverNote: '', resumeUrl: '', timeline: [{ status: 'applied', at: iso(day(-8)), by: 'u_st_2' }, { status: 'selected', at: iso(day(-3)), by: 'u_place' }] },
    { _id: 'app_5', jobId: 'job_1', studentId: 'st_5', status: 'rejected', coverNote: '', resumeUrl: '', timeline: [{ status: 'applied', at: iso(day(-6)), by: 'u_st_5' }, { status: 'rejected', at: iso(day(-2)), by: 'u_place' }] },
  ];

  /* ------------------------------ certifications (portfolio) ------------------------------ */
  const events = [
    { _id: 'evt_1', title: 'National Tech Fest 2026', type: 'fest', description: 'Annual technology festival with hackathon, coding contests and tech talks.', startDate: iso(day(12, 9)), endDate: iso(day(14, 18)), venue: 'Main Auditorium & Labs', capacity: 300, registrationDeadline: iso(day(9)), volunteersNeeded: 20, organizer: 'Tech Club', status: 'upcoming', createdBy: 'u_super' },
    { _id: 'evt_2', title: 'Workshop: Hands-on with Docker & Kubernetes', type: 'workshop', description: 'Two-day hands-on workshop on container orchestration.', startDate: iso(day(6, 10)), endDate: iso(day(7, 16)), venue: 'Lab B-301', capacity: 60, registrationDeadline: iso(day(4)), volunteersNeeded: 6, organizer: 'Department of IT', status: 'upcoming', createdBy: 'u_fac1' },
    { _id: 'evt_3', title: 'Seminar: Careers in Data Analytics', type: 'seminar', description: 'Industry experts talk about analytics careers and interview prep.', startDate: iso(day(3, 14)), endDate: iso(day(3, 17)), venue: 'Seminar Hall', capacity: 150, registrationDeadline: iso(day(2)), volunteersNeeded: 4, organizer: 'Placement Cell', status: 'upcoming', createdBy: 'u_place' },
    { _id: 'evt_4', title: 'Inter-Department Sports Meet', type: 'sports', description: 'Annual sports meet across departments.', startDate: iso(day(-15, 9)), endDate: iso(day(-12, 17)), venue: 'Sports Ground', capacity: 400, registrationDeadline: iso(day(-20)), volunteersNeeded: 15, organizer: 'Sports Council', status: 'completed', createdBy: 'u_super' },
  ];
  const eventRegistrations = [
    { _id: 'evreg_1', eventId: 'evt_1', studentId: 'sms_demo', role: 'participant', attended: false, certificateIssued: false },
    { _id: 'evreg_2', eventId: 'evt_2', studentId: 'sms_demo', role: 'participant', attended: false, certificateIssued: false },
    { _id: 'evreg_3', eventId: 'evt_4', studentId: 'sms_demo', role: 'volunteer', attended: true, certificateIssued: true, feedback: { rating: 5, comments: 'Well organised' } },
    { _id: 'evreg_4', eventId: 'evt_3', studentId: 'st_1', role: 'participant', attended: false, certificateIssued: false },
  ];
  const certifications = [
    { _id: 'cert_1', studentId: 'sms_demo', title: 'Full Stack Web Development Bootcamp', type: 'certification', issuer: 'Coursera', date: iso(day(-60)), description: 'Completed 12-week bootcamp on MERN stack.', fileUrl: '', verified: true },
    { _id: 'cert_2', studentId: 'sms_demo', title: 'Smart India Hackathon — Finalist', type: 'competition', issuer: 'MoE Innovation Cell', date: iso(day(-120)), description: 'College finalist for campus logistics tracker.', fileUrl: '', verified: true },
    { _id: 'cert_3', studentId: 'sms_demo', title: 'Summer Internship — Web Developer', type: 'internship', issuer: 'TechNova Solutions', date: iso(day(-200)), description: 'Built internal dashboard components.', fileUrl: '', verified: false },
  ];

  /* ------------------------------ scholarships ------------------------------ */
  const scholarships = [
    { _id: 'sch_1', name: 'Merit Excellence Scholarship 2026', provider: 'SMS Trust', amount: 25000, eligibility: 'CGPA >= 8.0 and attendance >= 85%', description: 'Merit-based scholarship for undergraduate students.', requiredDocuments: ['Marksheets', 'Income certificate', 'Bank passbook'], deadline: iso(day(15)), applyUrl: 'https://scholarships.gov.in', status: 'open' },
    { _id: 'sch_2', name: 'Post Matric Scholarship (Government)', provider: 'Department of Social Welfare', amount: 35000, eligibility: 'SC/ST/OBC categories with family income below 2.5L', description: 'Government post-matric scholarship. Apply through the official state portal.', requiredDocuments: ['Caste certificate', 'Income certificate', 'Aadhaar', 'Bank passbook'], deadline: iso(day(25)), applyUrl: 'https://scholarships.gov.in', status: 'open' },
    { _id: 'sch_3', name: 'Girl Students STEM Grant', provider: 'Women in Tech Foundation', amount: 40000, eligibility: 'Female students in STEM programmes with aggregate >= 70%', description: 'Grant supporting women pursuing technology programmes.', requiredDocuments: ['Marksheets', 'Statement of purpose'], deadline: iso(day(-5)), applyUrl: 'https://example.org/stem-grant', status: 'closed' },
  ];
  const scholarshipApplications = [
    { _id: 'schapp_1', scholarshipId: 'sch_1', studentId: 'sms_demo', status: 'verified', documents: [], remarks: 'Documents verified by scholarship cell.', verifiedBy: 'u_acct', verifiedAt: iso(day(-1)) },
    { _id: 'schapp_2', scholarshipId: 'sch_2', studentId: 'sms_demo', status: 'under_review', documents: [], remarks: '' },
    { _id: 'schapp_3', scholarshipId: 'sch_1', studentId: 'st_1', status: 'submitted', documents: [], remarks: '' },
    { _id: 'schapp_4', scholarshipId: 'sch_2', studentId: 'st_2', status: 'approved', documents: [], remarks: 'Approved for disbursement.', verifiedBy: 'u_acct', verifiedAt: iso(day(-3)) },
  ];

  /* ------------------------------ library ------------------------------ */
  const libraryBooks = [
    { _id: 'bk_1', title: 'Clean Code', author: 'Robert C. Martin', isbn: '9780132350884', publisher: 'Prentice Hall', edition: '1st', category: 'Software Engineering', year: 2008, shelf: 'A-1', copiesTotal: 5, copiesAvailable: 3, type: 'book' },
    { _id: 'bk_2', title: 'Introduction to Algorithms', author: 'Thomas H. Cormen et al.', isbn: '9780262046305', publisher: 'MIT Press', edition: '4th', category: 'Algorithms', year: 2022, shelf: 'A-2', copiesTotal: 4, copiesAvailable: 2, type: 'book' },
    { _id: 'bk_3', title: 'Database System Concepts', author: 'Abraham Silberschatz', isbn: '9780078022159', publisher: 'McGraw-Hill', edition: '7th', category: 'Databases', year: 2019, shelf: 'B-1', copiesTotal: 6, copiesAvailable: 6, type: 'book' },
    { _id: 'bk_4', title: 'Computer Networking: A Top-Down Approach', author: 'James Kurose, Keith Ross', isbn: '9780136681557', publisher: 'Pearson', edition: '8th', category: 'Networking', year: 2020, shelf: 'B-2', copiesTotal: 3, copiesAvailable: 1, type: 'book' },
    { _id: 'bk_5', title: 'Operating System Concepts', author: 'Abraham Silberschatz', isbn: '9781119800361', publisher: 'Wiley', edition: '10th', category: 'Operating Systems', year: 2021, shelf: 'C-1', copiesTotal: 5, copiesAvailable: 5, type: 'book' },
    { _id: 'bk_6', title: 'You Don’t Know JS Yet: Scope & Closures', author: 'Kyle Simpson', isbn: '9781091210097', publisher: 'O’Reilly', edition: '1st', category: 'Web Development', year: 2020, shelf: 'C-2', copiesTotal: 4, copiesAvailable: 4, type: 'ebook' },
    { _id: 'bk_7', title: 'Design Patterns', author: 'Erich Gamma et al.', isbn: '9780201633610', publisher: 'Addison-Wesley', edition: '1st', category: 'Software Engineering', year: 1994, shelf: 'A-3', copiesTotal: 3, copiesAvailable: 3, type: 'book' },
    { _id: 'bk_8', title: 'Artificial Intelligence: A Modern Approach', author: 'Stuart Russell, Peter Norvig', isbn: '9780134610993', publisher: 'Pearson', edition: '4th', category: 'AI', year: 2020, shelf: 'C-3', copiesTotal: 4, copiesAvailable: 4, type: 'book' },
  ];
  const libraryTransactions = [
    { _id: 'ltx_1', bookId: 'bk_1', userId: 'u_student', studentId: 'sms_demo', issueDate: iso(day(-10)), dueDate: iso(day(4)), returnDate: null, fine: 0, status: 'issued', issuedBy: 'u_lib', receivedBy: null, renewals: 0 },
    { _id: 'ltx_2', bookId: 'bk_2', userId: 'u_student', studentId: 'sms_demo', issueDate: iso(day(-25)), dueDate: iso(day(-11)), returnDate: null, fine: 22, status: 'overdue', issuedBy: 'u_lib', receivedBy: null, renewals: 1 },
    { _id: 'ltx_3', bookId: 'bk_4', userId: 'u_st_1', studentId: 'st_1', issueDate: iso(day(-5)), dueDate: iso(day(9)), returnDate: null, fine: 0, status: 'issued', issuedBy: 'u_lib', receivedBy: null, renewals: 0 },
    { _id: 'ltx_4', bookId: 'bk_4', userId: 'u_st_2', studentId: 'st_2', issueDate: iso(day(-20)), dueDate: iso(day(-6)), returnDate: null, fine: 12, status: 'overdue', issuedBy: 'u_lib', receivedBy: null, renewals: 0 },
    { _id: 'ltx_5', bookId: 'bk_3', userId: 'u_st_3', studentId: 'st_3', issueDate: iso(day(-30)), dueDate: iso(day(-16)), returnDate: iso(day(-18)), fine: 0, status: 'returned', issuedBy: 'u_lib', receivedBy: 'u_lib', renewals: 0 },
  ];

  /* ------------------------------ fees ------------------------------ */
  const feeStructures = [
    { _id: 'fst_it5', courseId: 'crs_btit', departmentId: 'dep_it', semester: 5, academicYearId: 'ay_2025', name: 'B.Sc IT Semester 5 Fee 2025-26', items: [{ name: 'Tuition Fee', amount: 35000 }, { name: 'Laboratory Fee', amount: 5000 }, { name: 'Examination Fee', amount: 2000 }], totalAmount: 42000, dueDate: iso(day(10)), isActive: true },
    { _id: 'fst_cse5', courseId: 'crs_btcse', departmentId: 'dep_cse', semester: 5, academicYearId: 'ay_2025', name: 'B.Tech CSE Semester 5 Fee 2025-26', items: [{ name: 'Tuition Fee', amount: 55000 }, { name: 'Laboratory Fee', amount: 7000 }, { name: 'Examination Fee', amount: 3000 }], totalAmount: 65000, dueDate: iso(day(10)), isActive: true },
  ];
  const feeRecords = [];
  itStudents.forEach((s, i) => {
    const total = 42000;
    const paid = i % 4 === 0 ? total : i % 4 === 1 ? 20000 : i % 4 === 2 ? 0 : 42000;
    const payments = paid > 0 ? [{ amount: paid, mode: i % 2 === 0 ? 'online' : 'cash', reference: `TXN${202600 + i}`, date: iso(day(-12 + i)), receiptNo: `RCPT-2026-${100 + i}` }] : [];
    feeRecords.push({
      _id: `fre_${s._id}`,
      studentId: s._id,
      academicYearId: 'ay_2025',
      semester: 5,
      items: [{ name: 'Tuition Fee', amount: 35000 }, { name: 'Laboratory Fee', amount: 5000 }, { name: 'Examination Fee', amount: 2000 }],
      totalAmount: total,
      paidAmount: paid,
      dueDate: iso(day(10)),
      status: paid >= total ? 'paid' : paid > 0 ? 'partial' : 'pending',
      payments,
      reminders: [],
    });
  });

  /* ------------------------------ IQAC & feedback ------------------------------ */
  const iqacRecords = [
    { _id: 'iq_1', departmentId: 'dep_it', category: 'faculty_achievement', title: 'Faculty published paper in IEEE conference', description: 'Prof. Vikram Desai presented a paper on explainable recommendation systems.', academicYearId: 'ay_2025', date: iso(day(-40)), supportingDocuments: [], metrics: { publications: 1 }, submittedBy: 'u_hod_it', status: 'verified', verifiedBy: 'u_iqac', verifiedAt: iso(day(-35)) },
    { _id: 'iq_2', departmentId: 'dep_it', category: 'student_achievement', title: 'Students won inter-college hackathon', description: 'Team of 4 students won first prize at CodeSprint 2026.', academicYearId: 'ay_2025', date: iso(day(-25)), supportingDocuments: [], metrics: { awards: 1 }, submittedBy: 'u_fac1', status: 'verified', verifiedBy: 'u_iqac', verifiedAt: iso(day(-20)) },
    { _id: 'iq_3', departmentId: 'dep_it', category: 'research', title: 'Research grant application submitted to AICTE', description: 'Proposal on edge-based crop monitoring.', academicYearId: 'ay_2025', date: iso(day(-15)), supportingDocuments: [], metrics: { grants: 1 }, submittedBy: 'u_hod_it', status: 'pending' },
    { _id: 'iq_4', departmentId: 'dep_cse', category: 'workshop', title: 'Workshop on Compiler Design Tools', description: 'Three-day workshop attended by 60 students.', academicYearId: 'ay_2025', date: iso(day(-30)), supportingDocuments: [], metrics: { participants: 60 }, submittedBy: 'u_hod_cse', status: 'verified', verifiedBy: 'u_iqac', verifiedAt: iso(day(-28)) },
    { _id: 'iq_5', departmentId: 'dep_it', category: 'extension_activity', title: 'Village digital literacy drive', description: 'Students conducted digital literacy sessions in nearby village school.', academicYearId: 'ay_2025', date: iso(day(-50)), supportingDocuments: [], metrics: { beneficiaries: 120 }, submittedBy: 'u_fac4', status: 'verified', verifiedBy: 'u_iqac', verifiedAt: iso(day(-45)) },
    { _id: 'iq_6', departmentId: 'dep_cse', category: 'placement', title: 'Placement record 2024-25', description: '82% of eligible students placed, median package 5.8 LPA.', academicYearId: 'ay_2024', date: iso(day(-200)), supportingDocuments: [], metrics: { placed: 41, eligible: 50, median: 5.8 }, submittedBy: 'u_hod_cse', status: 'verified', verifiedBy: 'u_iqac', verifiedAt: iso(day(-190)) },
  ];
  const feedbacks = [
    { _id: 'fb_1', studentId: 'sms_demo', respondentId: 'u_student', departmentId: 'dep_it', category: 'teaching', subjectId: 'sub_it501', facultyId: 'fac_1', rating: 5, comments: 'Very practical sessions and clear explanations.', anonymous: false, academicYearId: 'ay_2025' },
    { _id: 'fb_2', studentId: 'sms_demo', respondentId: 'u_student', departmentId: 'dep_it', category: 'teaching', subjectId: 'sub_it502', facultyId: 'fac_2', rating: 4, comments: 'Good case studies in DBMS.', anonymous: false, academicYearId: 'ay_2025' },
    { _id: 'fb_3', studentId: 'st_1', respondentId: 'u_st_1', departmentId: 'dep_it', category: 'facility', rating: 4, comments: 'Labs are well maintained.', anonymous: true, academicYearId: 'ay_2025' },
    { _id: 'fb_4', studentId: 'st_2', respondentId: 'u_st_2', departmentId: 'dep_it', category: 'teaching', subjectId: 'sub_it503', facultyId: 'fac_hod_it', rating: 4, comments: 'Challenging problem sets.', anonymous: true, academicYearId: 'ay_2025' },
  ];

  /* ------------------------------ aptitude questions ------------------------------ */
  const aptitudeQuestions = [
    { question: 'If 5 machines take 5 minutes to make 5 widgets, how long do 100 machines take to make 100 widgets?', options: ['100 minutes', '20 minutes', '5 minutes', '10 minutes'], correctIndex: 2, difficulty: 'easy', category: 'logical', explanation: 'Each machine makes one widget in 5 minutes.' },
    { question: 'What is the next number in the series: 2, 6, 12, 20, 30, ?', options: ['40', '42', '44', '36'], correctIndex: 1, difficulty: 'easy', category: 'quantitative', explanation: 'Differences are 4, 6, 8, 10, then 12; 30 + 12 = 42.' },
    { question: 'A train 120 m long travels at 54 km/h. How long to pass a pole?', options: ['8 s', '10 s', '12 s', '6 s'], correctIndex: 0, difficulty: 'medium', category: 'quantitative', explanation: '54 km/h = 15 m/s; 120 / 15 = 8 s.' },
    { question: 'Which word does NOT belong: Apple, Mango, Banana, Carrot', options: ['Apple', 'Mango', 'Banana', 'Carrot'], correctIndex: 3, difficulty: 'easy', category: 'verbal', explanation: 'Carrot is a vegetable; the rest are fruits.' },
    { question: 'If A is the brother of B, B is the sister of C, how is A related to C?', options: ['Brother', 'Sister', 'Father', 'Uncle'], correctIndex: 0, difficulty: 'medium', category: 'logical', explanation: 'A and C are siblings; A is C’s brother.' },
    { question: 'What is 15% of 240?', options: ['30', '36', '32', '40'], correctIndex: 1, difficulty: 'easy', category: 'quantitative', explanation: '0.15 × 240 = 36.' },
    { question: 'Choose the synonym of “ubiquitous”.', options: ['Rare', 'Everywhere', 'Hidden', 'Ancient'], correctIndex: 1, difficulty: 'medium', category: 'verbal', explanation: 'Ubiquitous means present everywhere.' },
    { question: 'A and B together can complete a job in 12 days, A alone in 20 days. In how many days can B alone complete it?', options: ['30', '24', '32', '28'], correctIndex: 0, difficulty: 'hard', category: 'quantitative', explanation: '1/B = 1/12 − 1/20 = 1/30, so B takes 30 days.' },
  ];

  /* ------------------------------ leave requests + audit ------------------------------ */
  const leaveRequests = [
    { _id: 'lv_1', facultyId: 'fac_1', userId: 'u_fac1', departmentId: 'dep_it', type: 'casual', fromDate: iso(day(8)), toDate: iso(day(9)), reason: 'Family function out of town.', status: 'pending' },
    { _id: 'lv_2', facultyId: 'fac_2', userId: 'u_fac2', departmentId: 'dep_it', type: 'sick', fromDate: iso(day(-6)), toDate: iso(day(-5)), reason: 'Viral fever.', status: 'approved', reviewedBy: 'u_hod_it', reviewRemarks: 'Approved, substitute arranged.', reviewedAt: iso(day(-7)) },
  ];
  const auditLogs = [
    { _id: 'aud_1', userId: 'u_super', userName: 'Aarav Menon', role: 'super_admin', action: 'seed', resource: 'system', description: 'Demo dataset generated', ip: '127.0.0.1', status: 200 },
    { _id: 'aud_2', userId: 'u_super', userName: 'Aarav Menon', role: 'super_admin', action: 'update', resource: 'settings', description: 'Updated institution settings', ip: '127.0.0.1', status: 200 },
  ];

  /* ------------------------------ insert all ------------------------------ */
  await db.insertMany('academicYears', academicYears);
  await db.insertMany('departments', departments);
  await db.insertMany('courses', courses);
  await db.insertMany('semesters', semesters);
  await db.insertMany('subjects', subjects);
  await db.insertMany('users', [...users, ...studentUsers]);
  await db.insertMany('faculty', faculty);
  await db.insertMany('students', students);
  await db.insertMany('timetables', timetable);
  await db.insertMany('attendance', attendance);
  await db.insertMany('attendanceCorrections', [
    { _id: 'acor_1', attendanceId: 'att_0', studentId: 'st_2', requestedBy: 'u_st_2', subjectId: 'sub_it501', requestedStatus: 'present', reason: 'Was present but marked absent.', status: 'pending' },
  ]);
  await db.insertMany('assignments', assignments);
  await db.insertMany('submissions', submissions);
  await db.insertMany('examinations', examinations);
  await db.insertMany('results', results);
  await db.insertMany('notices', notices);
  await db.insertMany('notifications', notifications);
  await db.insertMany('grievances', grievances);
  await db.insertMany('companies', companies);
  await db.insertMany('jobs', jobs);
  await db.insertMany('applications', applications);
  await db.insertMany('events', events);
  await db.insertMany('eventRegistrations', eventRegistrations);
  await db.insertMany('certifications', certifications);
  await db.insertMany('scholarships', scholarships);
  await db.insertMany('scholarshipApplications', scholarshipApplications);
  await db.insertMany('libraryBooks', libraryBooks);
  await db.insertMany('libraryTransactions', libraryTransactions);
  await db.insertMany('feeStructures', feeStructures);
  await db.insertMany('feeRecords', feeRecords);
  await db.insertMany('iqacRecords', iqacRecords);
  await db.insertMany('feedbacks', feedbacks);
  await db.insertMany('aptitudeQuestions', aptitudeQuestions);
  await db.insertMany('leaveRequests', leaveRequests);
  await db.insertMany('auditLogs', auditLogs);

  // Ensure institution settings exist and point at the current academic year.
  const st = await getSettings({ fresh: true });
  if (st) await db.updateById('institutionSettings', st._id, { academicYearId: 'ay_2025' });

  const summary = {
    users: users.length + studentUsers.length,
    students: students.length,
    faculty: faculty.length,
    subjects: subjects.length,
    attendanceSessions: attendance.length,
    assignments: assignments.length,
    submissions: submissions.length,
    results: results.length,
    grievances: grievances.length,
    jobs: jobs.length,
  };
  log('Seed complete:', JSON.stringify(summary));
  log(`Demo accounts (password: ${PASSWORD}):`);
  for (const u of users) log(`  ${u.role.padEnd(18)} ${u.email}`);
  return summary;
}

module.exports = { seed, PASSWORD };

if (require.main === module) {
  const force = process.argv.includes('--force');
  seed({ force })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[seed] Failed:', err);
      process.exit(1);
    });
}
