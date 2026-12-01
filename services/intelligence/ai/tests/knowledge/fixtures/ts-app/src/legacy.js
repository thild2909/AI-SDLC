const fs = require('fs');
const { join } = require("path");

function helper(p) {
  return fs.readFileSync(join(__dirname, p), 'utf8');
}

module.exports = { helper };
exports.other = () => 1;
