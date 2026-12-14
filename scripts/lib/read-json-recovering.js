'use strict';
// Shared JSON reader that survives leftover git conflict markers.
//
// A bad merge or `git stash pop` can leave `<<<<<<<` / `=======` / `>>>>>>>` blocks in the
// data files. A plain JSON.parse then throws and the sync silently skips the repo forever.
// Recovery keeps the first ("Updated upstream" / HEAD) side of every block, which is the
// same rule build-dashboard-data.js and sync-github-traffic.js already use.
const fs = require('fs');

const resolveGitConflictMarkers = (text) => {
  if (!text.includes('<<<<<<< ') || !text.includes('>>>>>>> ')) return text;
  const lines = text.split('\n');
  const out = [];
  let state = 'normal';
  for (const line of lines) {
    if (state === 'normal' && line.startsWith('<<<<<<< ')) { state = 'keep'; continue; }
    if (state === 'keep' && line.startsWith('=======')) { state = 'drop'; continue; }
    if (state === 'drop' && line.startsWith('>>>>>>> ')) { state = 'normal'; continue; }
    if (state !== 'drop') out.push(line);
  }
  return out.join('\n');
};

// Returns { parsed, recovered }. `recovered` is true when markers had to be stripped, so the
// caller can force a rewrite of the file. Throws if the file is still invalid afterwards.
const readJsonRecovering = (filePath) => {
  const raw = fs.readFileSync(filePath, 'utf8');
  try {
    return { parsed: JSON.parse(raw), recovered: false };
  } catch (err) {
    if (!(raw.includes('<<<<<<< ') && raw.includes('=======') && raw.includes('>>>>>>> '))) throw err;
    try {
      const parsed = JSON.parse(resolveGitConflictMarkers(raw));
      console.warn(`Recovered git conflict markers in ${filePath}`);
      return { parsed, recovered: true };
    } catch (recoveryErr) {
      throw new Error(`Failed to recover conflicted JSON ${filePath}: ${recoveryErr.message}`);
    }
  }
};

module.exports = { readJsonRecovering, resolveGitConflictMarkers };
