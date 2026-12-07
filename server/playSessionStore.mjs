const DAY_MS = 24 * 60 * 60 * 1000;
const ALLOWED_DAYS = new Set([7, 30, 90]);

function safeName(value) {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim().slice(0, 24)
    : "Jugador";
}

function safeGame(value) {
  return typeof value === "string" && /^[a-z0-9_.-]{1,32}$/i.test(value)
    ? value.slice(0, 32)
    : "rocksoup";
}

function dateKey(timestamp) {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function median(values) {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[middle];
  }
  return Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function emptyStats(days, since, now) {
  return {
    days,
    since,
    until: now,
    sessions: 0,
    uniquePlayers: 0,
    totalMs: 0,
    avgMs: 0,
    medianMs: 0,
    byDay: [],
    byGame: [],
    topPlayers: [],
  };
}

export function aggregatePlaySessions(rows, { days = 7, since, now = Date.now() } = {}) {
  const safeDays = ALLOWED_DAYS.has(Number(days)) ? Number(days) : 7;
  const rangeStart = since ?? now - safeDays * DAY_MS;
  const list = Array.isArray(rows) ? rows : [];
  const unique = new Set();
  const dayMap = new Map();
  const gameMap = new Map();
  const playerMap = new Map();
  const durations = [];

  for (const row of list) {
    const connectedAt = Number(row.connected_at) || 0;
    const disconnectedAt = Number(row.disconnected_at) || 0;
    const endedAt = disconnectedAt > 0 ? disconnectedAt : Math.max(connectedAt, now);
    const duration = disconnectedAt > 0
      ? Math.max(0, Number(row.duration_ms) || disconnectedAt - connectedAt)
      : Math.max(0, now - connectedAt);
    const userId = row.user_id ? Number(row.user_id) : null;
    const name = safeName(row.player_name);
    const game = safeGame(row.game);
    const uniqueKey = userId ? `u:${userId}` : `n:${name}`;
    unique.add(uniqueKey);
    durations.push(duration);

    const day = dateKey(connectedAt);
    const dayEntry = dayMap.get(day) ?? {
      date: day,
      sessions: 0,
      unique: new Set(),
      totalMs: 0,
    };
    dayEntry.sessions += 1;
    dayEntry.unique.add(uniqueKey);
    dayEntry.totalMs += duration;
    dayMap.set(day, dayEntry);

    const gameEntry = gameMap.get(game) ?? {
      game,
      sessions: 0,
      unique: new Set(),
      totalMs: 0,
    };
    gameEntry.sessions += 1;
    gameEntry.unique.add(uniqueKey);
    gameEntry.totalMs += duration;
    gameMap.set(game, gameEntry);

    const playerEntry = playerMap.get(uniqueKey) ?? {
      userId,
      name,
      sessions: 0,
      totalMs: 0,
      byGame: {},
      firstAt: connectedAt || endedAt,
      lastAt: endedAt,
      lastGame: game,
    };
    playerEntry.sessions += 1;
    playerEntry.totalMs += duration;
    playerEntry.byGame[game] = (playerEntry.byGame[game] || 0) + duration;
    if (connectedAt && (!playerEntry.firstAt || connectedAt < playerEntry.firstAt)) {
      playerEntry.firstAt = connectedAt;
    }
    if (endedAt && endedAt >= (playerEntry.lastAt || 0)) {
      playerEntry.lastAt = endedAt;
      playerEntry.lastGame = game;
    }
    playerMap.set(uniqueKey, playerEntry);
  }

  const totalMs = durations.reduce((sum, value) => sum + value, 0);

  return {
    days: safeDays,
    since: rangeStart,
    until: now,
    sessions: list.length,
    uniquePlayers: unique.size,
    totalMs,
    avgMs: list.length > 0 ? Math.round(totalMs / list.length) : 0,
    medianMs: median(durations),
    byDay: [...dayMap.values()]
      .map((entry) => ({
        date: entry.date,
        sessions: entry.sessions,
        uniquePlayers: entry.unique.size,
        totalMs: entry.totalMs,
        avgMs: entry.sessions > 0 ? Math.round(entry.totalMs / entry.sessions) : 0,
      }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    byGame: [...gameMap.values()]
      .map((entry) => ({
        game: entry.game,
        sessions: entry.sessions,
        uniquePlayers: entry.unique.size,
        totalMs: entry.totalMs,
        avgMs: entry.sessions > 0 ? Math.round(entry.totalMs / entry.sessions) : 0,
      }))
      .sort((a, b) => b.totalMs - a.totalMs),
    topPlayers: [...playerMap.values()]
      .sort((a, b) => b.totalMs - a.totalMs)
      .slice(0, 10),
  };
}

export function createPlaySessionStore({ db, logger = console } = {}) {
  async function start({
    userId = null,
    playerName,
    game = "rocksoup",
    clientKey = null,
    now = Date.now(),
  } = {}) {
    if (!db?.isAvailable()) {
      return null;
    }
    try {
      const result = await db.execute(
        `INSERT INTO play_sessions
           (user_id, game, client_key, player_name, connected_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          userId ? Number(userId) : null,
          safeGame(game),
          clientKey ? String(clientKey).slice(0, 64) : null,
          safeName(playerName),
          now,
          now,
        ],
      );
      return Number(result.insertId) || null;
    } catch (error) {
      logger.warn?.(`[PLAY] No se pudo iniciar la sesión: ${error.message}`);
      return null;
    }
  }

  async function touch(sessionId, now = Date.now(), clientKey = null) {
    if (!sessionId || !db?.isAvailable()) {
      return false;
    }
    try {
      const filter = clientKey ? " AND client_key = ?" : "";
      const params = clientKey
        ? [now, Number(sessionId), String(clientKey).slice(0, 64)]
        : [now, Number(sessionId)];
      const result = await db.execute(
        `UPDATE play_sessions SET last_seen_at = ?
         WHERE id = ? AND disconnected_at IS NULL${filter}`,
        params,
      );
      return Number(result.affectedRows) > 0;
    } catch (error) {
      logger.warn?.(`[PLAY] No se pudo actualizar la sesión: ${error.message}`);
      return false;
    }
  }

  async function finish(sessionId, now = Date.now(), clientKey = null) {
    if (!sessionId || !db?.isAvailable()) {
      return false;
    }
    try {
      const filter = clientKey ? " AND client_key = ?" : "";
      const params = clientKey
        ? [now, now, Number(sessionId), String(clientKey).slice(0, 64)]
        : [now, now, Number(sessionId)];
      const result = await db.execute(
        `UPDATE play_sessions
         SET disconnected_at = ?, duration_ms = GREATEST(0, ? - connected_at)
         WHERE id = ? AND disconnected_at IS NULL${filter}`,
        params,
      );
      return Number(result.affectedRows) > 0;
    } catch (error) {
      logger.warn?.(`[PLAY] No se pudo cerrar la sesión: ${error.message}`);
      return false;
    }
  }

  async function closeStale({ now = Date.now(), staleAfterMs = 2 * 60 * 1000 } = {}) {
    if (!db?.isAvailable()) {
      return 0;
    }
    try {
      const result = await db.execute(
        `UPDATE play_sessions
         SET disconnected_at = last_seen_at,
             duration_ms = GREATEST(0, last_seen_at - connected_at)
         WHERE disconnected_at IS NULL AND last_seen_at < ?`,
        [now - staleAfterMs],
      );
      return Number(result.affectedRows) || 0;
    } catch (error) {
      logger.warn?.(`[PLAY] No se pudieron cerrar sesiones viejas: ${error.message}`);
      return 0;
    }
  }

  async function rangeStats({ days = 7, game = null, now = Date.now() } = {}) {
    const safeDays = ALLOWED_DAYS.has(Number(days)) ? Number(days) : 7;
    const since = now - safeDays * DAY_MS;
    if (!db?.isAvailable()) {
      return emptyStats(safeDays, since, now);
    }
    const filterGame =
      typeof game === "string" && game.length > 0 ? safeGame(game) : null;
    try {
      const rows = await db.query(
        `SELECT id, user_id, game, player_name, connected_at, last_seen_at,
                disconnected_at, duration_ms
         FROM play_sessions
         WHERE connected_at >= ?${filterGame ? " AND game = ?" : ""}
         ORDER BY connected_at ASC`,
        filterGame ? [since, filterGame] : [since],
      );
      return aggregatePlaySessions(rows, { days: safeDays, since, now });
    } catch (error) {
      logger.warn?.(`[PLAY] No se pudieron leer las sesiones: ${error.message}`);
      return emptyStats(safeDays, since, now);
    }
  }

  async function userStats({ days = 7, now = Date.now(), limit = 500 } = {}) {
    const safeDays = ALLOWED_DAYS.has(Number(days)) ? Number(days) : 7;
    const since = now - safeDays * DAY_MS;
    const safeLimit = Math.min(1000, Math.max(1, Math.floor(limit) || 500));
    if (!db?.isAvailable()) {
      return [];
    }
    try {
      const [userRows, gameRows] = await Promise.all([
        db.query(
          `SELECT u.id AS user_id, u.email, u.display_name,
                  w.drac_coins, w.prestige,
                  COALESCE(SUM(CASE
                    WHEN p.id IS NULL THEN 0
                    WHEN p.disconnected_at IS NOT NULL
                      THEN COALESCE(p.duration_ms,
                                    GREATEST(0, p.disconnected_at - p.connected_at))
                    ELSE GREATEST(0, ? - p.connected_at)
                  END), 0) AS total_ms,
                  COUNT(p.id) AS sessions
           FROM users u
           LEFT JOIN economy_wallets w ON w.user_id = u.id
           LEFT JOIN play_sessions p
             ON p.user_id = u.id AND p.connected_at >= ?
           GROUP BY u.id, u.email, u.display_name, w.drac_coins, w.prestige
           ORDER BY total_ms DESC, u.id ASC
           LIMIT ${safeLimit}`,
          [now, since],
        ),
        db.query(
          `SELECT user_id, game, COUNT(*) AS sessions,
                  SUM(CASE
                    WHEN disconnected_at IS NOT NULL
                      THEN COALESCE(duration_ms,
                                    GREATEST(0, disconnected_at - connected_at))
                    ELSE GREATEST(0, ? - connected_at)
                  END) AS total_ms
           FROM play_sessions
           WHERE connected_at >= ? AND user_id IS NOT NULL
           GROUP BY user_id, game`,
          [now, since],
        ),
      ]);

      const gamesByUser = new Map();
      for (const row of gameRows) {
        const userId = Number(row.user_id);
        if (!userId) {
          continue;
        }
        const entry = gamesByUser.get(userId) ?? {};
        entry[safeGame(row.game)] = {
          sessions: Number(row.sessions) || 0,
          totalMs: Math.max(0, Number(row.total_ms) || 0),
        };
        gamesByUser.set(userId, entry);
      }

      return userRows.map((row) => ({
        userId: Number(row.user_id),
        email: row.email ?? null,
        displayName: safeName(row.display_name),
        dracCoins: Number(row.drac_coins) || 0,
        prestige: Number(row.prestige) || 0,
        sessions: Number(row.sessions) || 0,
        totalMs: Math.max(0, Number(row.total_ms) || 0),
        byGame: gamesByUser.get(Number(row.user_id)) ?? {},
      }));
    } catch (error) {
      logger.warn?.(`[PLAY] No se pudieron leer los jugadores: ${error.message}`);
      return [];
    }
  }

  return {
    start,
    touch,
    finish,
    closeStale,
    rangeStats,
    userStats,
  };
}
