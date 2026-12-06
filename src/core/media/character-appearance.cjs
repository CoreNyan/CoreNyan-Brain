'use strict';
const fs = require('node:fs');
const path = require('node:path');
const file = path.resolve(__dirname, '../../../skills/04-corenyan-system/corenyan-appearance.md');
function read() {
  const text = fs.readFileSync(file, 'utf8').trim();
  if (!text || text.length > 6000) {
    throw Error('CHARACTER_APPEARANCE_INVALID');
  }
  return text;
}
module.exports = { read };
