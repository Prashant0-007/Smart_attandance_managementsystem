// Single source of truth for every MongoDB collection in SMS.
// The same descriptors generate Mongoose schemas (models/index.js) and drive the
// JSON fallback store, so both persistence modes share identical validation.

const ROLES = require('../config/permissions').ROLES;

const S = (extra = {}) => ({ type: 'String', ...extra });
const N = (extra = {}) => ({ type: 'Number', ...extra });
const B = (extra = {}) => ({ type: 'Boolean', ...extra });
const D = (extra = {}) => ({ type: 'Date', ...extra });
const A = (of, extra = {}) => ({ type: 'Array', of, ...extra });
const REF = (collection, extra = {}) => ({ type: 'String', ref: collection, ...extra });

const collections = {
  users: {
    fields: {
      name: S({ required: true }),
      email: S({ required: true, unique: true }),
      password: S({ required: true }),
      role: S({ enum: ROLES, default: 'student' }),
      phone: S(),
      designation: S(),
      departmentId: REF('departments'),
      isActive: B({ default: true }),
      lastLoginAt: D(),
    },
    indexes: [{ email: 1 }, { role: 1 }, { departmentId: 1 }],
  },

  departments: {
    fields: {
      name: S({ required: true }),
      code: S({ required: true, unique: true }),
      hodId: REF('faculty'),
      hodName: S(),
      description: S(),
      building: S(),
      establishedYear: N(),
      isActive: B({ default: true }),
    },
    indexes: [{ code: 1 }],
  },

  semesters: {
    fields: {
      name: S({ required: true }),
      number: N({ required: true, min: 1, max: 12 }),
      courseId: REF('courses'),
      isActive: B({ default: true }),
    },
    indexes: [{ number: 1 }, { courseId: 1 }],
  },

  courses: {
    fields: {
      name: S({ required: true }),
      code: S({ required: true, unique: true }),
      departmentId: REF('departments', { required: true }),
      degreeType: S({ default: 'UG' }),
      durationYears: N({ default: 3 }),
      totalSemesters: N({ default: 6 }),
      isActive: B({ default: true }),
    },
    indexes: [{ code: 1 }, { departmentId: 1 }],
  },

  subjects: {
    fields: {
      name: S({ required: true }),
      code: S({ required: true, unique: true }),
      departmentId: REF('departments', { required: true }),
      courseId: REF('courses', { required: true }),
      semester: N({ required: true, min: 1, max: 12 }),
      credits: N({ default: 4 }),
      type: S({ enum: ['theory', 'lab', 'elective', 'project'], default: 'theory' }),
      facultyId: REF('faculty'),
      maxMarks: N({ default: 100 }),
      isActive: B({ default: true }),
    },
    indexes: [{ code: 1 }, { departmentId: 1 }, { courseId: 1, semester: 1 }, { facultyId: 1 }],
  },

  academicYears: {
    fields: {
      name: S({ required: true, unique: true }),
      startDate: D({ required: true }),
      endDate: D({ required: true }),
      isCurrent: B({ default: false }),
    },
    indexes: [{ name: 1 }],
  },

  students: {
    fields: {
      userId: REF('users', { required: true }),
      studentId: S({ required: true, unique: true }),
      rollNo: S({ required: true }),
      departmentId: REF('departments', { required: true }),
      courseId: REF('courses', { required: true }),
      semester: N({ default: 1, min: 1, max: 12 }),
      section: S({ default: 'A' }),
      academicYearId: REF('academicYears'),
      admissionYear: N(),
      batch: S(),
      dob: D(),
      gender: S({ enum: ['male', 'female', 'other', ''], default: '' }),
      bloodGroup: S(),
      address: S(),
      city: S(),
      state: S(),
      pincode: S(),
      guardianName: S(),
      guardianPhone: S(),
      guardianEmail: S(),
      category: S({ enum: ['general', 'obc', 'sc', 'st', 'ews', ''], default: 'general' }),
      status: S({ enum: ['active', 'inactive', 'alumni', 'graduated', 'suspended'], default: 'active' }),
      cgpa: N({ default: 0 }),
      skills: A(S()),
      documents: A({ type: 'Object' }),
      profilePhoto: S(),
      feeCategory: S({ enum: ['regular', 'scholarship', 'management'], default: 'regular' }),
    },
    indexes: [{ userId: 1 }, { studentId: 1 }, { departmentId: 1, semester: 1 }, { rollNo: 1 }],
  },

  faculty: {
    fields: {
      userId: REF('users', { required: true }),
      employeeId: S({ required: true, unique: true }),
      departmentId: REF('departments', { required: true }),
      designation: S({ default: 'Assistant Professor' }),
      qualification: S(),
      specialization: S(),
      dateOfJoining: D(),
      experienceYears: N({ default: 0 }),
      employmentType: S({ enum: ['permanent', 'contract', 'visiting', 'guest'], default: 'permanent' }),
      status: S({ enum: ['active', 'on_leave', 'inactive', 'retired'], default: 'active' }),
      officeRoom: S(),
      achievements: A({ type: 'Object' }),
    },
    indexes: [{ userId: 1 }, { employeeId: 1 }, { departmentId: 1 }],
  },

  leaveRequests: {
    fields: {
      facultyId: REF('faculty', { required: true }),
      userId: REF('users'),
      departmentId: REF('departments'),
      type: S({ enum: ['casual', 'medical', 'earned', 'duty', 'other'], default: 'casual' }),
      fromDate: D({ required: true }),
      toDate: D({ required: true }),
      reason: S({ required: true }),
      status: S({ enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending' }),
      reviewedBy: REF('users'),
      reviewRemarks: S(),
      reviewedAt: D(),
    },
    indexes: [{ facultyId: 1 }, { status: 1 }],
  },

  attendance: {
    fields: {
      subjectId: REF('subjects', { required: true }),
      facultyId: REF('faculty', { required: true }),
      departmentId: REF('departments', { required: true }),
      courseId: REF('courses', { required: true }),
      semester: N({ required: true }),
      section: S({ default: 'A' }),
      date: D({ required: true }),
      period: N({ default: 1 }),
      topic: S(),
      conducted: N({ default: 1 }),
      records: A({ type: 'Object' }),
      edited: B({ default: false }),
      editHistory: A({ type: 'Object' }),
      locked: B({ default: false }),
    },
    indexes: [{ subjectId: 1, date: 1 }, { facultyId: 1 }, { date: 1 }, { departmentId: 1 }],
  },

  attendanceCorrections: {
    fields: {
      attendanceId: REF('attendance'),
      studentId: REF('students', { required: true }),
      requestedBy: REF('users', { required: true }),
      subjectId: REF('subjects'),
      requestedStatus: S({ enum: ['present', 'absent'], default: 'present' }),
      reason: S({ required: true }),
      status: S({ enum: ['pending', 'approved', 'rejected'], default: 'pending' }),
      reviewedBy: REF('users'),
      reviewRemarks: S(),
      resolvedAt: D(),
    },
    indexes: [{ studentId: 1 }, { status: 1 }],
  },

  assignments: {
    fields: {
      title: S({ required: true }),
      description: S(),
      subjectId: REF('subjects', { required: true }),
      departmentId: REF('departments'),
      courseId: REF('courses'),
      semester: N(),
      section: S({ default: 'A' }),
      facultyId: REF('faculty'),
      dueDate: D({ required: true }),
      maxMarks: N({ default: 20 }),
      attachments: A({ type: 'Object' }),
      status: S({ enum: ['published', 'closed', 'draft'], default: 'published' }),
    },
    indexes: [{ subjectId: 1 }, { facultyId: 1 }, { dueDate: 1 }],
  },

  submissions: {
    fields: {
      assignmentId: REF('assignments', { required: true }),
      studentId: REF('students', { required: true }),
      submittedAt: D(),
      textAnswer: S(),
      files: A({ type: 'Object' }),
      status: S({ enum: ['pending', 'submitted', 'evaluated', 'late', 'rejected'], default: 'submitted' }),
      lateByDays: N({ default: 0 }),
      marks: N(),
      feedback: S(),
      evaluatedBy: REF('faculty'),
      evaluatedAt: D(),
    },
    indexes: [{ assignmentId: 1, studentId: 1 }, { studentId: 1 }, { status: 1 }],
  },

  examinations: {
    fields: {
      name: S({ required: true }),
      type: S({ enum: ['internal', 'semester', 'practical', 'model'], default: 'internal' }),
      departmentId: REF('departments'),
      courseId: REF('courses'),
      semester: N({ required: true }),
      academicYearId: REF('academicYears'),
      startDate: D(),
      endDate: D(),
      schedule: A({ type: 'Object' }),
      status: S({ enum: ['scheduled', 'ongoing', 'completed', 'cancelled'], default: 'scheduled' }),
      published: B({ default: false }),
      publishedAt: D(),
      createdBy: REF('users'),
    },
    indexes: [{ courseId: 1, semester: 1 }, { status: 1 }],
  },

  results: {
    fields: {
      examinationId: REF('examinations', { required: true }),
      studentId: REF('students', { required: true }),
      subjectId: REF('subjects', { required: true }),
      marksObtained: N({ default: 0 }),
      maxMarks: N({ default: 100 }),
      passMarks: N({ default: 40 }),
      grade: S(),
      gradePoint: N({ default: 0 }),
      status: S({ enum: ['entered', 'verified', 'published', 'rejected'], default: 'entered' }),
      enteredBy: REF('users'),
      verifiedBy: REF('users'),
      verifiedAt: D(),
      publishedAt: D(),
      remarks: S(),
    },
    indexes: [{ examinationId: 1, studentId: 1, subjectId: 1 }, { studentId: 1 }],
  },

  timetables: {
    fields: {
      departmentId: REF('departments', { required: true }),
      courseId: REF('courses', { required: true }),
      semester: N({ required: true }),
      section: S({ default: 'A' }),
      day: S({ required: true, enum: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] }),
      period: N({ required: true, min: 1, max: 8 }),
      startTime: S({ required: true }),
      endTime: S({ required: true }),
      subjectId: REF('subjects', { required: true }),
      facultyId: REF('faculty', { required: true }),
      room: S({ required: true }),
      academicYearId: REF('academicYears'),
    },
    indexes: [{ departmentId: 1, semester: 1, day: 1 }, { facultyId: 1, day: 1 }, { room: 1, day: 1 }],
  },

  notices: {
    fields: {
      title: S({ required: true }),
      body: S({ required: true }),
      audience: A(S(), { default: ['all'] }),
      category: S({ enum: ['general', 'academic', 'examination', 'event', 'placement', 'holiday', 'urgent'], default: 'general' }),
      priority: S({ enum: ['low', 'normal', 'high', 'urgent'], default: 'normal' }),
      publishedBy: REF('users'),
      pinned: B({ default: false }),
      attachments: A({ type: 'Object' }),
      expiresAt: D(),
    },
    indexes: [{ createdAt: -1 }, { category: 1 }],
  },

  notifications: {
    fields: {
      userId: REF('users', { required: true }),
      title: S({ required: true }),
      message: S({ required: true }),
      type: S({ default: 'info' }),
      link: S(),
      read: B({ default: false }),
      readAt: D(),
    },
    indexes: [{ userId: 1, read: 1 }, { createdAt: -1 }],
  },

  grievances: {
    fields: {
      ticketNo: S({ required: true, unique: true }),
      studentId: REF('students'),
      userId: REF('users'),
      category: S({
        enum: ['bonafide', 'examination', 'fees', 'scholarship', 'id_card', 'attendance', 'academic', 'technical', 'other'],
        default: 'other',
      }),
      subject: S({ required: true }),
      description: S({ required: true }),
      departmentId: REF('departments'),
      priority: S({ enum: ['low', 'medium', 'high', 'urgent'], default: 'medium' }),
      status: S({ enum: ['submitted', 'assigned', 'under_review', 'resolved', 'rejected'], default: 'submitted' }),
      assignedTo: REF('users'),
      remarks: A({ type: 'Object' }),
      attachments: A({ type: 'Object' }),
      resolvedAt: D(),
    },
    indexes: [{ ticketNo: 1 }, { status: 1 }, { studentId: 1 }, { assignedTo: 1 }],
  },

  companies: {
    fields: {
      name: S({ required: true }),
      industry: S(),
      website: S(),
      hrName: S(),
      hrEmail: S(),
      hrPhone: S(),
      location: S(),
      description: S(),
      status: S({ enum: ['active', 'blacklisted', 'inactive'], default: 'active' }),
    },
    indexes: [{ name: 1 }],
  },

  jobs: {
    fields: {
      companyId: REF('companies', { required: true }),
      title: S({ required: true }),
      type: S({ enum: ['job', 'internship'], default: 'job' }),
      description: S(),
      role: S(),
      location: S(),
      package: S(),
      stipend: S(),
      openings: N({ default: 1 }),
      requirements: A(S()),
      minCgpa: N({ default: 0 }),
      eligibleDepartments: A(S()),
      eligibleSemesters: A(N()),
      deadline: D({ required: true }),
      driveDate: D(),
      status: S({ enum: ['open', 'closed', 'completed', 'cancelled'], default: 'open' }),
      postedBy: REF('users'),
    },
    indexes: [{ companyId: 1 }, { status: 1 }, { deadline: 1 }],
  },

  applications: {
    fields: {
      jobId: REF('jobs', { required: true }),
      studentId: REF('students', { required: true }),
      status: S({ enum: ['applied', 'shortlisted', 'interview', 'selected', 'rejected', 'withdrawn'], default: 'applied' }),
      coverNote: S(),
      resumeUrl: S(),
      interview: { type: 'Object', default: {} },
      timeline: A({ type: 'Object' }),
    },
    indexes: [{ jobId: 1, studentId: 1 }, { studentId: 1 }, { status: 1 }],
  },

  certifications: {
    fields: {
      studentId: REF('students'),
      title: S({ required: true }),
      type: S({ enum: ['academic', 'competition', 'internship', 'volunteering', 'certificate', 'sports', 'cultural'], default: 'certificate' }),
      issuer: S(),
      date: D(),
      description: S(),
      fileUrl: S(),
      eventId: REF('events'),
      verified: B({ default: false }),
    },
    indexes: [{ studentId: 1 }],
  },

  scholarships: {
    fields: {
      name: S({ required: true }),
      provider: S({ enum: ['government', 'institutional', 'private', 'ngo'], default: 'government' }),
      amount: N({ default: 0 }),
      eligibility: S(),
      description: S(),
      requiredDocuments: A(S()),
      deadline: D({ required: true }),
      applyUrl: S(),
      status: S({ enum: ['open', 'closed'], default: 'open' }),
    },
    indexes: [{ deadline: 1 }, { status: 1 }],
  },

  scholarshipApplications: {
    fields: {
      scholarshipId: REF('scholarships', { required: true }),
      studentId: REF('students', { required: true }),
      status: S({ enum: ['submitted', 'under_verification', 'approved', 'rejected', 'disbursed'], default: 'submitted' }),
      documents: A({ type: 'Object' }),
      remarks: S(),
      verifiedBy: REF('users'),
      verifiedAt: D(),
    },
    indexes: [{ scholarshipId: 1, studentId: 1 }, { status: 1 }],
  },

  events: {
    fields: {
      title: S({ required: true }),
      type: S({ enum: ['workshop', 'seminar', 'cultural', 'sports', 'nss', 'ncc', 'conference', 'other'], default: 'other' }),
      description: S(),
      startDate: D({ required: true }),
      endDate: D(),
      venue: S(),
      capacity: N({ default: 0 }),
      registrationDeadline: D(),
      volunteersNeeded: N({ default: 0 }),
      organizer: S(),
      status: S({ enum: ['upcoming', 'ongoing', 'completed', 'cancelled'], default: 'upcoming' }),
      createdBy: REF('users'),
    },
    indexes: [{ startDate: 1 }, { status: 1 }],
  },

  eventRegistrations: {
    fields: {
      eventId: REF('events', { required: true }),
      studentId: REF('students', { required: true }),
      role: S({ enum: ['participant', 'volunteer'], default: 'participant' }),
      attended: B({ default: false }),
      certificateIssued: B({ default: false }),
      feedback: { type: 'Object', default: {} },
    },
    indexes: [{ eventId: 1, studentId: 1 }, { studentId: 1 }],
  },

  libraryBooks: {
    fields: {
      title: S({ required: true }),
      author: S(),
      isbn: S(),
      publisher: S(),
      edition: S(),
      category: S(),
      year: N(),
      shelf: S(),
      copiesTotal: N({ default: 1, min: 0 }),
      copiesAvailable: N({ default: 1, min: 0 }),
      type: S({ enum: ['book', 'journal', 'reference'], default: 'book' }),
    },
    indexes: [{ title: 1 }, { isbn: 1 }, { category: 1 }],
  },

  libraryTransactions: {
    fields: {
      bookId: REF('libraryBooks', { required: true }),
      userId: REF('users', { required: true }),
      studentId: REF('students'),
      issueDate: D({ required: true }),
      dueDate: D({ required: true }),
      returnDate: D(),
      fine: N({ default: 0 }),
      status: S({ enum: ['issued', 'returned', 'overdue'], default: 'issued' }),
      issuedBy: REF('users'),
      receivedBy: REF('users'),
      renewals: N({ default: 0 }),
    },
    indexes: [{ bookId: 1 }, { userId: 1 }, { status: 1 }],
  },

  feeStructures: {
    fields: {
      courseId: REF('courses', { required: true }),
      departmentId: REF('departments'),
      semester: N({ required: true }),
      academicYearId: REF('academicYears'),
      name: S({ required: true }),
      items: A({ type: 'Object' }),
      totalAmount: N({ default: 0 }),
      dueDate: D(),
      isActive: B({ default: true }),
    },
    indexes: [{ courseId: 1, semester: 1 }],
  },

  feeRecords: {
    fields: {
      studentId: REF('students', { required: true }),
      academicYearId: REF('academicYears'),
      semester: N(),
      items: A({ type: 'Object' }),
      totalAmount: N({ default: 0 }),
      paidAmount: N({ default: 0 }),
      dueDate: D(),
      status: S({ enum: ['pending', 'partial', 'paid'], default: 'pending' }),
      payments: A({ type: 'Object' }),
      reminders: A({ type: 'Object' }),
    },
    indexes: [{ studentId: 1 }, { status: 1 }],
  },

  iqacRecords: {
    fields: {
      departmentId: REF('departments'),
      category: S({
        enum: [
          'research', 'workshop', 'seminar', 'extension', 'faculty_achievement',
          'student_achievement', 'student_progression', 'placement', 'documentation', 'feedback', 'other',
        ],
        default: 'documentation',
      }),
      title: S({ required: true }),
      description: S(),
      academicYearId: REF('academicYears'),
      date: D(),
      supportingDocuments: A({ type: 'Object' }),
      metrics: { type: 'Object', default: {} },
      submittedBy: REF('users'),
      status: S({ enum: ['draft', 'submitted', 'verified', 'rejected'], default: 'submitted' }),
      verifiedBy: REF('users'),
      verifiedAt: D(),
    },
    indexes: [{ departmentId: 1, category: 1 }, { academicYearId: 1 }],
  },

  feedbacks: {
    fields: {
      studentId: REF('students'),
      respondentId: REF('users'),
      departmentId: REF('departments'),
      category: S({ enum: ['faculty', 'course', 'facility', 'administration', 'institution'], default: 'institution' }),
      subjectId: REF('subjects'),
      facultyId: REF('faculty'),
      rating: N({ min: 1, max: 5, default: 4 }),
      comments: S(),
      anonymous: B({ default: false }),
      academicYearId: REF('academicYears'),
    },
    indexes: [{ departmentId: 1 }, { category: 1 }],
  },

  aptitudeQuestions: {
    fields: {
      question: S({ required: true }),
      options: A(S()),
      correctIndex: N({ default: 0 }),
      difficulty: S({ enum: ['easy', 'medium', 'hard'], default: 'medium' }),
      category: S({ enum: ['quantitative', 'logical', 'verbal', 'technical'], default: 'quantitative' }),
      explanation: S(),
    },
    indexes: [{ category: 1 }],
  },

  quizAttempts: {
    fields: {
      userId: REF('users', { required: true }),
      category: S({ default: 'quantitative' }),
      score: N({ default: 0 }),
      total: N({ default: 0 }),
      answers: A({ type: 'Object' }),
      durationSec: N({ default: 0 }),
    },
    indexes: [{ userId: 1 }],
  },

  chatHistory: {
    fields: {
      userId: REF('users', { required: true }),
      title: S({ default: 'New conversation' }),
      messages: A({ type: 'Object' }),
      model: S(),
    },
    indexes: [{ userId: 1 }],
  },

  auditLogs: {
    fields: {
      userId: REF('users'),
      userName: S(),
      role: S(),
      action: S({ required: true }),
      resource: S(),
      resourceId: S(),
      description: S(),
      meta: { type: 'Object', default: {} },
      ip: S(),
      userAgent: S(),
      status: N({ default: 200 }),
    },
    indexes: [{ createdAt: -1 }, { userId: 1 }, { resource: 1 }],
  },

  institutionSettings: {
    fields: {
      key: S({ required: true, unique: true, default: 'institution' }),
      name: S({ default: 'Smart Management System' }),
      code: S({ default: 'SMS' }),
      tagline: S({ default: 'Smarter Campus. Better Management. Brighter Future.' }),
      address: S(),
      phone: S(),
      email: S(),
      website: S(),
      academicYearId: REF('academicYears'),
      attendanceThreshold: N({ default: 75 }),
      riskThresholds: { type: 'Object', default: {} },
      gradingScale: A({ type: 'Object' }),
      passPercentage: N({ default: 40 }),
      finePerDay: N({ default: 2 }),
      libraryLoanDays: N({ default: 14 }),
      maxBooksPerUser: N({ default: 3 }),
      lateSubmissionPenaltyPerDay: N({ default: 0 }),
      allowSelfRegistration: B({ default: true }),
      maxSemesters: N({ default: 8 }),
    },
    indexes: [{ key: 1 }],
  },
};

module.exports = { collections };
