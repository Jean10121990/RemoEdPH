/**
 * Public teacher label: first name only.
 * HR and payroll keep the legal name on their own screens.
 */
function firstWord(value) {
  const s = String(value || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.split(' ')[0];
}

function publicTeacherLabel(t, fallback = 'Teacher') {
  if (!t || typeof t !== 'object') {
    return firstWord(fallback) || 'Teacher';
  }
  const first = firstWord(t.firstName);
  if (first) return first;
  const nick = firstWord(t.nickname);
  if (nick) return nick;
  const full = firstWord(t.fullname || t.fullName || t.name || t.displayName);
  if (full) return full;
  const user = firstWord(t.username);
  if (user && user.indexOf('@') === -1) return user;
  return firstWord(fallback) || 'Teacher';
}

module.exports = { publicTeacherLabel, firstWord };
