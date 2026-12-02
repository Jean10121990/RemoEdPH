/**
 * Teacher onboarding checklist.
 * Opening slots requires profile + training portal.
 * HR also sees skills (grammar and vocabulary) and personality.
 */
const TrainingCourse = require('../models/TrainingCourse');

const PROFILE_FIELDS = [
  'firstName',
  'lastName',
  'nickname',
  'birthday',
  'hireDate',
  'gender',
  'language',
  'hobbies',
  'address',
  'contact',
  'email',
  'username',
  'emergencyContact',
];

const READINESS_SELECT = PROFILE_FIELDS.concat([
  'trainingProgress',
  'assessmentTests.grammar.completedAt',
  'assessmentTests.vocabulary.completedAt',
  'assessmentTests.personality.completedAt',
]).join(' ');

function filled(value) {
  if (value == null) return false;
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  return String(value).trim().length > 0;
}

function profileComplete(teacher) {
  if (!teacher) return false;
  return PROFILE_FIELDS.every((key) => filled(teacher[key]));
}

function skillsComplete(teacher) {
  const tests = teacher && teacher.assessmentTests;
  if (!tests) return false;
  return !!(tests.grammar && tests.grammar.completedAt) && !!(tests.vocabulary && tests.vocabulary.completedAt);
}

function personalityComplete(teacher) {
  const personality = teacher && teacher.assessmentTests && teacher.assessmentTests.personality;
  return !!(personality && personality.completedAt);
}

function trainingComplete(teacher, courseIds) {
  const ids = Array.isArray(courseIds) ? courseIds.map((id) => String(id)) : [];
  if (!ids.length) return false;
  const progress = (teacher && teacher.trainingProgress) || [];
  return ids.every((id) => {
    const row = progress.find((item) => item && String(item.courseId) === id);
    if (!row) return false;
    return row.status === 'completed' || Number(row.progress) >= 100;
  });
}

function teacherChecklist(teacher, courseIds) {
  const profile = profileComplete(teacher);
  const training = trainingComplete(teacher, courseIds);
  return {
    profile,
    training,
    skills: skillsComplete(teacher),
    personality: personalityComplete(teacher),
    canOpenSlots: profile && training,
  };
}

async function publishedTrainingCourseIds() {
  const rows = await TrainingCourse.find({ published: true }).select('_id').lean();
  return rows.map((row) => String(row._id));
}

module.exports = {
  teacherChecklist,
  publishedTrainingCourseIds,
  READINESS_SELECT,
};
