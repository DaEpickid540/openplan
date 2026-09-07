// quickadd.js — the shorthand the task form's title field understands.
//
// "Lab writeup #Chem ~45m !" is one keystroke path to a high-priority,
// 45-minute Chemistry task, without reaching for four separate fields.
//
// The form applies this when the title loses focus, so the tokens visibly move
// into the fields they set rather than being silently swallowed on save. That
// matters: shorthand that edits state you cannot see is indistinguishable from
// the app mangling your title.

const COURSE_RE  = /(?:^|\s)#([^\s#]+)/;
const MINUTES_RE = /(?:^|\s)~(\d+(?:\.\d+)?)(h|hr|hrs|m|min|mins)?\b/i;

/** Splits raw input into { title, course, minutes, priority }.
 *  Unknown text is left in the title untouched — a stray # or ~ should never
 *  eat part of what you typed. */
export function parseQuickAdd(raw) {
  let text = String(raw || '');
  let course = '';
  let minutes = 0;
  let priority = 'normal';

  const courseMatch = text.match(COURSE_RE);
  if (courseMatch) {
    course = courseMatch[1];
    text = text.replace(courseMatch[0], ' ');
  }

  const minMatch = text.match(MINUTES_RE);
  if (minMatch) {
    const n = parseFloat(minMatch[1]);
    const unit = (minMatch[2] || 'm').toLowerCase();
    minutes = Math.round(unit.startsWith('h') ? n * 60 : n);
    text = text.replace(minMatch[0], ' ');
  }

  // Priority markers only count as markers when they stand alone or trail the
  // line, so "Fix bug!" keeps its exclamation mark and "Fix bug !" does not.
  if (/(^|\s)!!?(\s|$)/.test(text))      { priority = 'high'; text = text.replace(/(^|\s)!!?(\s|$)/, ' '); }
  else if (/(^|\s)\?(\s|$)/.test(text))  { priority = 'low';  text = text.replace(/(^|\s)\?(\s|$)/, ' '); }

  return {
    title: text.replace(/\s+/g, ' ').trim(),
    course,
    minutes,
    priority,
  };
}
