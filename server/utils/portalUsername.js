'use strict';

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** First name, or the email when the person has no first name. */
function portalUsername({ firstName, name, email } = {}) {
  const first = String(firstName || '').trim()
    || String(name || '').trim().split(/\s+/).filter(Boolean)[0]
    || '';
  if (first) return first;
  return String(email || '').trim();
}

/** Prefer the first name. Use the email when that first name is already a username. */
async function availablePortalUsername(Model, person) {
  const email = String((person && person.email) || '').trim();
  const first = portalUsername(person || {});
  const options = [];
  if (first) options.push(first);
  if (email && email.toLowerCase() !== first.toLowerCase()) options.push(email);
  for (const candidate of options) {
    const taken = await Model.findOne({
      username: new RegExp('^' + escapeRegex(candidate) + '$', 'i'),
    }).select('_id').lean();
    if (!taken) return candidate;
  }
  return email || first;
}

module.exports = {
  portalUsername,
  availablePortalUsername,
};
