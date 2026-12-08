// A recurring charge's description for one occurrence: a month and year written in the template
// ("Monthly lease payment - December 2026", or "Dec 2026") becomes the occurrence's own month,
// in the same style. Templates without a month/year are used as-is.

const FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December'];
const SHORT = FULL.map(m => m.slice(0, 3));
const PATTERN = new RegExp(`\\b(${FULL.join('|')}|${SHORT.join('|')}|Sept)\\.?(,?\\s+)(\\d{4})\\b`, 'gi');

// pg returns DATE columns as a Date at local midnight; strings are 'YYYY-MM-DD…'.
function yearMonth(date) {
  if (date instanceof Date) return [date.getFullYear(), date.getMonth()];
  const m = /^(\d{4})-(\d{2})/.exec(String(date));
  return m ? [Number(m[1]), Number(m[2]) - 1] : null;
}

function describeOccurrence(template, dueDate) {
  const ym = yearMonth(dueDate);
  if (!template || !ym) return template;
  const [year, month] = ym;
  return template.replace(PATTERN, (match, name, sep) => {
    const isFull = FULL.some(m => m.toLowerCase() === name.toLowerCase()); // "May" counts as full
    const short = !isFull;
    const label = short ? SHORT[month] + (match.includes('.') ? '.' : '') : FULL[month];
    return `${label}${sep}${year}`;
  });
}

module.exports = { describeOccurrence };
