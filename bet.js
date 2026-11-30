const express = require('express');
const router = express.Router();
const { createClient } = require('@libsql/client');

const ADMIN_PASS = process.env.BET_ADMIN_PASS || 'admin123';

const db = createClient({
  url: process.env.BET_TURSO_URL || process.env.TURSO_DATABASE_URL || 'file:bet.db',
  authToken: process.env.BET_TURSO_TOKEN || process.env.TURSO_AUTH_TOKEN || undefined
});

let initPromise = null;

function ensureInit() {
  if (!initPromise) {
    initPromise = (async () => {
      await db.execute(`
        CREATE TABLE IF NOT EXISTS bet_users (
          username TEXT PRIMARY KEY,
          balance INTEGER NOT NULL DEFAULT 0,
          safe_clicks INTEGER NOT NULL DEFAULT -1,
          mine_rules TEXT NOT NULL DEFAULT '{}',
          active_game TEXT DEFAULT NULL,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await db.execute({
        sql: `INSERT OR IGNORE INTO bet_users (username, balance, safe_clicks, mine_rules, active_game)
              VALUES (?, ?, ?, ?, ?)`,
        args: ['player1', 10000, -1, '{}', null]
      });
    })().catch(err => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

function parseUserRow(row) {
  if (!row) return null;
  let mineRules = {};
  let activeGame = null;
  try {
    mineRules = row.mine_rules ? JSON.parse(row.mine_rules) : {};
  } catch (e) {
    mineRules = {};
  }
  try {
    activeGame = row.active_game ? JSON.parse(row.active_game) : null;
  } catch (e) {
    activeGame = null;
  }
  return {
    username: String(row.username),
    balance: Number(row.balance || 0),
    safeClicks: Number(row.safe_clicks !== undefined && row.safe_clicks !== null ? row.safe_clicks : -1),
    mineRules,
    activeGame
  };
}

async function getUser(username) {
  await ensureInit();
  const rs = await db.execute({
    sql: 'SELECT username, balance, safe_clicks, mine_rules, active_game FROM bet_users WHERE username = ?',
    args: [username]
  });
  return rs.rows.length ? parseUserRow(rs.rows[0]) : null;
}

async function saveUser(user) {
  await ensureInit();
  await db.execute({
    sql: `UPDATE bet_users
          SET balance = ?, safe_clicks = ?, mine_rules = ?, active_game = ?, updated_at = CURRENT_TIMESTAMP
          WHERE username = ?`,
    args: [
      Math.max(0, Math.floor(Number(user.balance) || 0)),
      Math.floor(Number(user.safeClicks)),
      JSON.stringify(user.mineRules || {}),
      user.activeGame ? JSON.stringify(user.activeGame) : null,
      user.username
    ]
  });
}

async function createUserRecord(username, balance = 0) {
  await ensureInit();
  await db.execute({
    sql: `INSERT INTO bet_users (username, balance, safe_clicks, mine_rules, active_game)
          VALUES (?, ?, -1, '{}', NULL)`,
    args: [username, Math.max(0, Math.floor(Number(balance) || 0))]
  });
  return getUser(username);
}

function calcMultiplier(openedCount, mines) {
  if (openedCount <= 0) return 1;
  let mult = 0.98;
  for (let i = 0; i < openedCount; i++) {
    mult *= (25 - i) / (25 - mines - i);
  }
  return Math.floor(mult * 100) / 100;
}

function generateRemainingMines(opened, totalMines, explodedIndex = null) {
  const mines = explodedIndex !== null ? [explodedIndex] : [];
  const available = [];
  for (let i = 0; i < 25; i++) {
    if (!opened.includes(i) && i !== explodedIndex) available.push(i);
  }
  for (let i = available.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [available[i], available[j]] = [available[j], available[i]];
  }
  const needed = totalMines - mines.length;
  return mines.concat(available.slice(0, Math.max(0, needed)));
}

function getEffectiveRule(user, minesCount) {
  const key = String(minesCount);
  if (user.mineRules && user.mineRules[key] !== undefined && user.mineRules[key] !== null) {
    const specific = Number(user.mineRules[key]);
    if (!Number.isNaN(specific) && specific >= -1) return specific;
  }
  return typeof user.safeClicks === 'number' ? user.safeClicks : -1;
}

function requireAdmin(req, res, next) {
  if (req.headers['x-admin-password'] !== ADMIN_PASS) {
    return res.status(401).json({ error: 'Admin Password မှားနေပါတယ်' });
  }
  next();
}

// ==================== PLAYER APIs (/api/bet/...) ====================

router.post('/login', async (req, res) => {
  try {
    const username = String(req.body.username || '').trim().toLowerCase();
    if (!username || username.length < 2) {
      return res.status(400).json({ error: 'Username အနည်းဆုံး ၂ လုံးထည့်ပါ' });
    }
    let u = await getUser(username);
    if (!u) {
      u = await createUserRecord(username, 0);
    }
    res.json({ username: u.username, balance: u.balance, activeGame: u.activeGame });
  } catch (err) {
    console.error('Bet Login Error:', err);
    res.status(500).json({ error: 'Database ချိတ်ဆက်မှု အမှားဖြစ်နေပါတယ်' });
  }
});

router.get('/user/:username', async (req, res) => {
  try {
    const username = req.params.username.toLowerCase();
    const u = await getUser(username);
    if (!u) return res.status(404).json({ error: 'User မတွေ့ပါ' });
    res.json({ username: u.username, balance: u.balance, activeGame: u.activeGame });
  } catch (err) {
    console.error('Bet User Error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/game/start', async (req, res) => {
  try {
    const username = String(req.body.username || '').toLowerCase();
    const bet = Math.floor(Number(req.body.bet));
    const mines = Math.floor(Number(req.body.mines));

    const u = await getUser(username);
    if (!u) return res.status(404).json({ error: 'User မတွေ့ပါ' });
    if (u.activeGame) return res.status(400).json({ error: 'လက်ရှိပွဲ မပြီးသေးပါ' });
    if (!bet || bet < 100) return res.status(400).json({ error: 'အနည်းဆုံး 100 MMK ထိုးရပါမယ်' });
    if (bet > u.balance) return res.status(400).json({ error: 'လက်ကျန်ငွေ မလုံလောက်ပါ' });
    if (mines < 1 || mines > 24) return res.status(400).json({ error: 'Mines အရေအတွက် 1 မှ 24 အတွင်းရွေးပါ' });

    u.balance -= bet;
    u.activeGame = { bet, mines, opened: [], multiplier: 1, currentWin: 0 };
    await saveUser(u);

    res.json({ balance: u.balance, activeGame: u.activeGame });
  } catch (err) {
    console.error('Bet Start Error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/game/click', async (req, res) => {
  try {
    const username = String(req.body.username || '').toLowerCase();
    const cellIndex = Number(req.body.cellIndex);

    const u = await getUser(username);
    if (!u || !u.activeGame) return res.status(400).json({ error: 'ကစားနေတဲ့ပွဲ မရှိပါ' });

    const game = u.activeGame;
    if (cellIndex < 0 || cellIndex > 24 || game.opened.includes(cellIndex)) {
      return res.status(400).json({ error: 'ဒီအကွက်ကို နှိပ်ပြီးသားပါ' });
    }

    const maxGems = 25 - game.mines;
    const remainingCells = 25 - game.opened.length;
    const rule = getEffectiveRule(u, game.mines);
    let isMine = false;

    if (rule >= 0) {
      isMine = game.opened.length >= rule;
    } else {
      isMine = Math.random() < (game.mines / remainingCells);
    }

    if (isMine) {
      const minePositions = generateRemainingMines(game.opened, game.mines, cellIndex);
      const opened = [...game.opened];
      u.activeGame = null;
      await saveUser(u);

      return res.json({
        hitMine: true,
        explodedIndex: cellIndex,
        opened,
        minePositions,
        balance: u.balance
      });
    }

    game.opened.push(cellIndex);
    game.multiplier = calcMultiplier(game.opened.length, game.mines);
    game.currentWin = Math.floor(game.bet * game.multiplier);

    if (game.opened.length >= maxGems) {
      const winnings = game.currentWin;
      const minePositions = generateRemainingMines(game.opened, game.mines, null);
      const opened = [...game.opened];
      u.balance += winnings;
      u.activeGame = null;
      await saveUser(u);

      return res.json({
        hitMine: false,
        autoWin: true,
        winnings,
        multiplier: game.multiplier,
        opened,
        minePositions,
        balance: u.balance
      });
    }

    await saveUser(u);
    res.json({ hitMine: false, autoWin: false, activeGame: game, balance: u.balance });
  } catch (err) {
    console.error('Bet Click Error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/game/cashout', async (req, res) => {
  try {
    const username = String(req.body.username || '').toLowerCase();
    const u = await getUser(username);
    if (!u || !u.activeGame) return res.status(400).json({ error: 'ကစားနေတဲ့ပွဲ မရှိပါ' });

    const game = u.activeGame;
    if (game.opened.length === 0) {
      return res.status(400).json({ error: 'အနည်းဆုံး ၁ ကွက် ဖွင့်ရပါမယ်' });
    }

    const winnings = game.currentWin;
    const minePositions = generateRemainingMines(game.opened, game.mines, null);
    const opened = [...game.opened];
    const multiplier = game.multiplier;

    u.balance += winnings;
    u.activeGame = null;
    await saveUser(u);

    res.json({ winnings, multiplier, opened, minePositions, balance: u.balance });
  } catch (err) {
    console.error('Bet Cashout Error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ==================== ADMIN APIs (/api/bet/admin/...) ====================

router.get('/admin/users', requireAdmin, async (req, res) => {
  try {
    await ensureInit();
    const rs = await db.execute(
      'SELECT username, balance, safe_clicks, mine_rules, active_game FROM bet_users ORDER BY updated_at DESC'
    );
    const users = rs.rows.map(parseUserRow);
    res.json({ users });
  } catch (err) {
    console.error('Bet Admin Users Error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

router.post('/admin/create-user', requireAdmin, async (req, res) => {
  try {
    const username = String(req.body.username || '').trim().toLowerCase();
    const balance = Math.max(0, Math.floor(Number(req.body.balance) || 0));
    if (!username || username.length < 2) {
      return res.status(400).json({ error: 'Username အနည်းဆုံး ၂ လုံးထည့်ပါ' });
    }
    const existing = await getUser(username);
    if (existing) return res.status(400).json({ error: 'ဒီ Username ရှိပြီးသားပါ' });

    const user = await createUserRecord(username, balance);
    res.json({ ok: true, user });
  } catch (err) {
    console.error('Bet Create User Error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

router.post('/admin/balance', requireAdmin, async (req, res) => {
  try {
    const username = String(req.body.username || '').toLowerCase();
    const amount = Math.floor(Number(req.body.amount) || 0);
    const mode = req.body.mode;

    const u = await getUser(username);
    if (!u) return res.status(404).json({ error: 'User မတွေ့ပါ' });

    if (mode === 'add') u.balance += amount;
    else if (mode === 'sub') u.balance = Math.max(0, u.balance - amount);
    else if (mode === 'set') u.balance = Math.max(0, amount);

    await saveUser(u);
    res.json({ ok: true, balance: u.balance });
  } catch (err) {
    console.error('Bet Balance Error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

router.post('/admin/rig', requireAdmin, async (req, res) => {
  try {
    const username = String(req.body.username || '').toLowerCase();
    const safeClicks = Number(req.body.safeClicks);

    const u = await getUser(username);
    if (!u) return res.status(404).json({ error: 'User မတွေ့ပါ' });

    u.safeClicks = Number.isNaN(safeClicks) ? -1 : Math.min(24, Math.max(-1, Math.floor(safeClicks)));
    await saveUser(u);
    res.json({ ok: true, safeClicks: u.safeClicks });
  } catch (err) {
    console.error('Bet Rig Error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

router.post('/admin/mine-rules', requireAdmin, async (req, res) => {
  try {
    const username = String(req.body.username || '').toLowerCase();
    const incoming = req.body.mineRules || {};

    const u = await getUser(username);
    if (!u) return res.status(404).json({ error: 'User မတွေ့ပါ' });

    const cleaned = {};
    for (let m = 1; m <= 20; m++) {
      const val = incoming[String(m)];
      if (val !== undefined && val !== null && val !== '' && Number(val) >= -1) {
        cleaned[String(m)] = Math.min(24, Math.max(-1, Math.floor(Number(val))));
      }
    }

    u.mineRules = cleaned;
    await saveUser(u);
    res.json({ ok: true, mineRules: u.mineRules });
  } catch (err) {
    console.error('Bet Mine Rules Error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

router.post('/admin/delete-user', requireAdmin, async (req, res) => {
  try {
    await ensureInit();
    const username = String(req.body.username || '').toLowerCase();
    await db.execute({ sql: 'DELETE FROM bet_users WHERE username = ?', args: [username] });
    res.json({ ok: true });
  } catch (err) {
    console.error('Bet Delete Error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

module.exports = router;