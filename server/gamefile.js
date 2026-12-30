'use strict';
/* Где лежит игра. Регистр папки на Linux важен, поэтому поддерживаются game/ и Game/.
   Если копий несколько, берётся та, где есть аккаунты: старая копия не подменит новую. */
const fs = require('fs');
const path = require('path');

function findGameFile(root, override) {
  if (override) return path.resolve(root, override);
  const found = ['game/index.html', 'Game/index.html', 'index.html']
    .map(f => path.join(root, f)).filter(f => fs.existsSync(f));
  const withAccounts = found.find(f => fs.readFileSync(f, 'utf8').includes("json('pit_acc')"));
  return withAccounts || found[0] || path.join(root, 'game/index.html');
}

module.exports = { findGameFile };
