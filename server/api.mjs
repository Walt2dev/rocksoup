import { randomUUID } from "node:crypto";

import {
  clearSessionCookie,
  sessionCookie,
  sessionTokenFromRequest,
} from "./authStore.mjs";
import { grantsAreEmpty, mergeGrants } from "./grants.mjs";
import { isPrivateHostname } from "../js/net/wsUrl.js";

const MAX_LOGIN_BODY = 16 * 1024;
const HIKLAND_GAMES = new Set([
  "hikland.aventura",
  "hikland.rally",
  "hikland.clasicos",
  "hikland.multijugador",
  "hikland.taller",
]);
const DEFAULT_HIKLAND_ORIGINS = [
  "https://hikland.xyz",
  "https://www.hikland.xyz",
];

function hiklandGame(value) {
  return HIKLAND_GAMES.has(value) ? value : "hikland.aventura";
}

function sendJson(res, status, data, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(data));
}

function methodNotAllowed(res, allow) {
  res.writeHead(405, { Allow: allow });
  res.end();
}

function originFrom(value) {
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function originList(value) {
  return String(value ?? "")
    .split(",")
    .map((entry) => originFrom(entry.trim()))
    .filter(Boolean);
}

function isAllowedOrigin(origin, req, env) {
  if (!origin) {
    return true;
  }
  const publicOrigin =
    originFrom(env.PUBLIC_BASE_URL) ??
    originFrom(`https://${env.PUBLIC_HOST ?? ""}`);
  if (publicOrigin && origin === publicOrigin) {
    return true;
  }
  const configuredOrigins = originList(env.HIKLAND_ORIGINS);
  const hiklandOrigins =
    configuredOrigins.length > 0 ? configuredOrigins : DEFAULT_HIKLAND_ORIGINS;
  if (hiklandOrigins.includes(origin)) {
    return true;
  }
  try {
    const parsed = new URL(origin);
    if (parsed.host === req.headers.host) {
      return true;
    }
    if (isPrivateHostname(parsed.hostname)) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function requestIsSecure(req, env) {
  const proto = String(req.headers["x-forwarded-proto"] ?? "").toLowerCase();
  if (proto === "https") {
    return true;
  }
  if (req.socket?.encrypted) {
    return true;
  }
  return String(env.PUBLIC_BASE_URL ?? "").startsWith("https://");
}

export function createApiHandler({
  db,
  authStore,
  accountStore,
  economyStore,
  mailer = null,
  rankingStore = null,
  clanStore = null,
  playSessionStore = null,
  env = process.env,
  logger = console,
  readRequestBody,
}) {
  function applyCors(req, res) {
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin, req, env)) {
      return false;
    }
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, Accept",
      );
      res.setHeader("Access-Control-Max-Age", "600");
    }
    return true;
  }

  async function readJson(req, limit = 1024 * 1024) {
    const raw = await readRequestBody(req, limit);
    if (!raw) {
      return {};
    }
    try {
      return JSON.parse(raw);
    } catch {
      const error = new Error("JSON inválido");
      error.status = 400;
      throw error;
    }
  }

  async function requireUser(req, { allowMissing = false } = {}) {
    const token = sessionTokenFromRequest(req);
    const user = token ? await authStore.resolveSession(token) : null;
    if (!user && !allowMissing) {
      const error = new Error("Inicia sesión para continuar");
      error.status = 401;
      throw error;
    }
    return { user, token };
  }

  async function authMe(req, res) {
    const { user } = await requireUser(req, { allowMissing: true });
    if (!user) {
      sendJson(res, 200, { user: null });
      return;
    }
    await economyStore.ensureWallet(user.id).catch(() => {});
    sendJson(res, 200, { user });
  }

  async function accountSummary(req, res) {
    const { user } = await requireUser(req);
    const [summary, economy] = await Promise.all([
      accountStore.summary(user.id),
      economyStore.summary(user.id),
    ]);
    sendJson(res, 200, {
      user,
      ...summary,
      wallet: economy.wallet,
      contracts: economy.contracts,
      transactions: economy.transactions,
      economyEnabled: true,
    });
  }

  async function listWorlds(req, res) {
    const { user } = await requireUser(req);
    const summary = await accountStore.summary(user.id);
    sendJson(res, 200, summary);
  }

  async function createWorld(req, res) {
    const { user } = await requireUser(req);
    const body = await readJson(req, 8 * 1024 * 1024);
    const world = await accountStore.createWorld(user.id, {
      name: body.name,
      seed: body.seed,
      mode: body.mode,
      payload: body.payload,
      lore: body.lore,
    });
    sendJson(res, 201, { world });
  }

  async function loadWorld(req, res, worldId) {
    const { user } = await requireUser(req);
    await economyStore.ensureWallet(user.id).catch(() => {});

    const claim = await economyStore.claimDueContractGrants(user.id);
    const pending = await accountStore.takePendingGrants(user.id, { worldId });
    const grants = mergeGrants(claim.grants, pending);

    if (!grantsAreEmpty(grants)) {
      await economyStore.applyGrantBundle(user.id, grants, { worldId });
    }

    const world = await accountStore.getWorld(user.id, worldId);
    if (!world) {
      sendJson(res, 404, { error: "Mundo no encontrado" });
      return;
    }

    sendJson(res, 200, {
      world,
      grants,
      subscriptionPeriods: claim.periods,
    });
  }

  async function saveWorld(req, res, worldId) {
    const { user } = await requireUser(req);
    const body = await readJson(req, 8 * 1024 * 1024);
    const world = await accountStore.saveWorld(user.id, worldId, {
      payload: body.payload,
      lore: body.lore,
      name: body.name,
      expectedVersion: body.version,
    });
    sendJson(res, 200, { world });
  }

  async function deleteWorld(req, res, worldId) {
    const { user } = await requireUser(req);
    const deleted = await accountStore.deleteWorld(user.id, worldId);
    if (!deleted) {
      sendJson(res, 404, { error: "Mundo no encontrado" });
      return;
    }
    sendJson(res, 200, { ok: true });
  }

  async function resolvedWorldId(res, user, value) {
    const worldId = value ? String(value) : null;
    if (!worldId) {
      return null;
    }
    const world = await accountStore.getWorld(user.id, worldId);
    if (!world) {
      sendJson(res, 404, { error: "Mundo no encontrado" });
      return undefined;
    }
    return worldId;
  }

  async function storeProducts(req, res) {
    sendJson(res, 200, {
      products: economyStore.listProducts(),
      config: economyStore.config(),
    });
  }

  async function storePurchase(req, res) {
    const { user } = await requireUser(req);
    const body = await readJson(req);
    const worldId = await resolvedWorldId(res, user, body.worldId);
    if (worldId === undefined) {
      return;
    }
    const result = await economyStore.purchase(user.id, body.productId, {
      worldId,
    });
    sendJson(res, 201, result);
  }

  async function economySummary(req, res) {
    const { user } = await requireUser(req);
    const summary = await economyStore.summary(user.id);
    sendJson(res, 200, { ...summary, economyEnabled: true });
  }

  async function economyEarn(req, res) {
    const { user } = await requireUser(req);
    const body = await readJson(req);
    const worldId = await resolvedWorldId(res, user, body.worldId);
    if (worldId === undefined) {
      return;
    }
    const result = await economyStore.award(user.id, body.kind, {
      refId: body.refId ? String(body.refId).slice(0, 96) : "",
      worldId,
    });
    sendJson(res, 200, result);
  }

  async function economyDaily(req, res) {
    const { user } = await requireUser(req);
    const body = await readJson(req);
    const worldId = await resolvedWorldId(res, user, body.worldId);
    if (worldId === undefined) {
      return;
    }
    const result = await economyStore.claimDaily(user.id, { worldId });
    sendJson(res, 200, result);
  }

  return async function handleApi(req, res, url, pathname) {
    if (!pathname.startsWith("/api/")) {
      return false;
    }

    applyCors(req, res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return true;
    }

    try {
      if (pathname === "/api/health" && req.method === "GET") {
        sendJson(res, 200, {
          ok: true,
          build: "2026-12-07-admin-stats-games",
          db: db.isAvailable(),
          auth: authStore.isConfigured,
          economy: { enabled: true, db: db.isAvailable() },
          mail: { configured: mailer?.isConfigured === true },
        });
        return true;
      }

      if (pathname === "/api/auth/config" && req.method === "GET") {
        sendJson(res, 200, {
          googleClientId: authStore.googleClientId || null,
          authConfigured: authStore.isConfigured,
          passwordAuthAvailable: authStore.passwordAuthAvailable === true,
          dbConfigured: db.isAvailable(),
          economy: { enabled: true, db: db.isAvailable() },
          mail: mailer?.publicConfig?.() ?? null,
          publicBaseUrl: env.PUBLIC_BASE_URL ?? null,
        });
        return true;
      }

      if (pathname === "/api/auth/register" && req.method === "POST") {
        const body = await readJson(req, MAX_LOGIN_BODY);
        const { user, token } = await authStore.registerWithPassword(
          {
            email: body.email,
            password: body.password,
            name: body.name,
            ref: body.ref,
          },
          { userAgent: req.headers["user-agent"] ?? "" },
        );
        const welcome = mailer?.sendWelcome?.(user);
        welcome
          ?.then((result) => {
            if (!result?.ok) {
              logger.warn?.(
                `[MAIL] No se pudo enviar la bienvenida: ${result?.error}`,
              );
            }
          })
          .catch((error) => {
            logger.warn?.(
              `[MAIL] No se pudo enviar la bienvenida: ${error.message}`,
            );
          });
        res.setHeader(
          "Set-Cookie",
          sessionCookie(token, { secure: requestIsSecure(req, env) }),
        );
        sendJson(res, 201, { user, token });
        return true;
      }

      if (pathname === "/api/auth/login" && req.method === "POST") {
        const body = await readJson(req, MAX_LOGIN_BODY);
        const { user, token } = await authStore.loginWithPassword(
          body.email,
          body.password,
          { userAgent: req.headers["user-agent"] ?? "" },
        );
        res.setHeader(
          "Set-Cookie",
          sessionCookie(token, { secure: requestIsSecure(req, env) }),
        );
        sendJson(res, 200, { user, token });
        return true;
      }

      if (pathname === "/api/auth/google" && req.method === "POST") {
        if (!db.isAvailable()) {
          sendJson(res, 503, { error: "La base de datos no está configurada" });
          return true;
        }
        const body = await readJson(req, MAX_LOGIN_BODY);
        const { user, token } = await authStore.loginWithGoogle(body.credential, {
          userAgent: req.headers["user-agent"] ?? "",
        });
        await economyStore.ensureWallet(user.id).catch(() => {});
        res.setHeader(
          "Set-Cookie",
          sessionCookie(token, { secure: requestIsSecure(req, env) }),
        );
        sendJson(res, 200, { user, token });
        return true;
      }

      if (pathname === "/api/auth/me" && req.method === "GET") {
        await authMe(req, res);
        return true;
      }

      if (pathname === "/api/auth/logout" && req.method === "POST") {
        const token = sessionTokenFromRequest(req);
        await authStore.logout(token);
        res.setHeader(
          "Set-Cookie",
          clearSessionCookie({ secure: requestIsSecure(req, env) }),
        );
        sendJson(res, 200, { ok: true });
        return true;
      }

      if (pathname === "/api/auth/link-guest" && req.method === "POST") {
        const { user } = await requireUser(req);
        const body = await readJson(req);
        await authStore.linkGuestToken(body.guestToken, user.id);
        sendJson(res, 200, { ok: true });
        return true;
      }

      if (pathname === "/api/account" && req.method === "GET") {
        await accountSummary(req, res);
        return true;
      }

      if (pathname === "/api/worlds" && req.method === "GET") {
        await listWorlds(req, res);
        return true;
      }

      if (pathname === "/api/worlds" && req.method === "POST") {
        await createWorld(req, res);
        return true;
      }

      const worldMatch = pathname.match(/^\/api\/worlds\/([^/]+)$/);
      if (worldMatch) {
        const worldId = decodeURIComponent(worldMatch[1]);
        if (req.method === "GET") {
          await loadWorld(req, res, worldId);
          return true;
        }
        if (req.method === "PUT") {
          await saveWorld(req, res, worldId);
          return true;
        }
        if (req.method === "DELETE") {
          await deleteWorld(req, res, worldId);
          return true;
        }
        methodNotAllowed(res, "GET, PUT, DELETE");
        return true;
      }

      if (pathname === "/api/store/products" && req.method === "GET") {
        await storeProducts(req, res);
        return true;
      }

      if (pathname === "/api/store/config" && req.method === "GET") {
        sendJson(res, 200, economyStore.config());
        return true;
      }

      if (pathname === "/api/store/purchase" && req.method === "POST") {
        await storePurchase(req, res);
        return true;
      }

      if (pathname === "/api/economy/wallet" && req.method === "GET") {
        await economySummary(req, res);
        return true;
      }

      if (pathname === "/api/economy/summary" && req.method === "GET") {
        await economySummary(req, res);
        return true;
      }

      if (pathname === "/api/economy/earn" && req.method === "POST") {
        await economyEarn(req, res);
        return true;
      }

      if (pathname === "/api/economy/daily" && req.method === "POST") {
        await economyDaily(req, res);
        return true;
      }

      if (pathname === "/api/economy/hikland/import" && req.method === "POST") {
        const { user } = await requireUser(req);
        const body = await readJson(req, 8 * 1024);
        const result = await economyStore.importHiklandBalance(user.id, {
          balance: body.balance,
        });
        sendJson(res, 200, result);
        return true;
      }

      if (pathname === "/api/economy/hikland/sync" && req.method === "POST") {
        const { user } = await requireUser(req);
        const body = await readJson(req, 256 * 1024);
        const result = await economyStore.syncHiklandEvents(
          user.id,
          body.events,
        );
        sendJson(res, 200, result);
        return true;
      }

      if (pathname === "/api/hikland/session/start" && req.method === "POST") {
        if (!playSessionStore) {
          sendJson(res, 503, { error: "Sesiones de juego no disponibles" });
          return true;
        }
        const { user } = await requireUser(req, { allowMissing: true });
        const body = await readJson(req, 8 * 1024);
        const game = hiklandGame(body.game);
        const sessionKey = randomUUID();
        const sessionId = await playSessionStore.start({
          userId: user?.id ?? null,
          playerName:
            body.playerName || user?.displayName || user?.email || "Invitado",
          game,
          clientKey: sessionKey,
        });
        sendJson(res, 201, { sessionId, sessionKey, game });
        return true;
      }

      if (
        pathname === "/api/hikland/session/heartbeat" &&
        req.method === "POST"
      ) {
        if (!playSessionStore) {
          sendJson(res, 503, { error: "Sesiones de juego no disponibles" });
          return true;
        }
        const body = await readJson(req, 8 * 1024);
        const sessionKey =
          typeof body.sessionKey === "string" ? body.sessionKey : "";
        if (!sessionKey) {
          sendJson(res, 400, { error: "sessionKey requerido" });
          return true;
        }
        const ok = await playSessionStore.touch(
          Number(body.sessionId) || null,
          Date.now(),
          sessionKey,
        );
        sendJson(res, 200, { ok });
        return true;
      }

      if (pathname === "/api/hikland/session/end" && req.method === "POST") {
        if (!playSessionStore) {
          sendJson(res, 503, { error: "Sesiones de juego no disponibles" });
          return true;
        }
        const body = await readJson(req, 8 * 1024);
        const sessionKey =
          typeof body.sessionKey === "string" ? body.sessionKey : "";
        if (!sessionKey) {
          sendJson(res, 400, { error: "sessionKey requerido" });
          return true;
        }
        const ok = await playSessionStore.finish(
          Number(body.sessionId) || null,
          Date.now(),
          sessionKey,
        );
        sendJson(res, 200, { ok });
        return true;
      }

      if (pathname === "/api/ranking" && req.method === "GET") {
        const limit = Number(url.searchParams.get("limit")) || 50;
        sendJson(res, 200, {
          ranking: rankingStore ? await rankingStore.top(limit) : [],
        });
        return true;
      }

      if (pathname === "/api/ranking/me" && req.method === "GET") {
        const { user } = await requireUser(req);
        sendJson(
          res,
          200,
          rankingStore ? await rankingStore.rankOf(user.id) : null,
        );
        return true;
      }

      if (pathname === "/api/clans" && req.method === "GET") {
        sendJson(res, 200, { clans: clanStore ? await clanStore.listClans() : [] });
        return true;
      }

      if (pathname === "/api/clans" && req.method === "POST") {
        const { user } = await requireUser(req);
        const body = await readJson(req);
        const clan = await clanStore.createClan(user.id, {
          name: body.name,
          tag: body.tag,
          description: body.description,
        });
        sendJson(res, 201, { clan });
        return true;
      }

      if (pathname === "/api/clans/me" && req.method === "GET") {
        const { user } = await requireUser(req);
        sendJson(res, 200, { clan: clanStore ? await clanStore.myClan(user.id) : null });
        return true;
      }

      if (pathname === "/api/clans/eligibility" && req.method === "GET") {
        const { user } = await requireUser(req);
        sendJson(res, 200, await clanStore.eligibility(user.id));
        return true;
      }

      if (pathname === "/api/clans/request" && req.method === "POST") {
        const { user } = await requireUser(req);
        const body = await readJson(req);
        await clanStore.requestJoin(user.id, String(body.clanId ?? ""));
        sendJson(res, 200, { ok: true });
        return true;
      }

      if (pathname === "/api/clans/requests" && req.method === "GET") {
        const { user } = await requireUser(req);
        sendJson(res, 200, { requests: await clanStore.listRequests(user.id) });
        return true;
      }

      if (pathname === "/api/clans/requests/accept" && req.method === "POST") {
        const { user } = await requireUser(req);
        const body = await readJson(req);
        await clanStore.acceptRequest(user.id, Number(body.userId));
        sendJson(res, 200, { ok: true });
        return true;
      }

      if (pathname === "/api/clans/requests/decline" && req.method === "POST") {
        const { user } = await requireUser(req);
        const body = await readJson(req);
        await clanStore.declineRequest(user.id, Number(body.userId));
        sendJson(res, 200, { ok: true });
        return true;
      }

      if (pathname === "/api/clans/invite" && req.method === "POST") {
        const { user } = await requireUser(req);
        const body = await readJson(req);
        const clanId = body.clanId
          ? String(body.clanId)
          : await clanStore.clanIdOf(user.id);
        if (!clanId) {
          sendJson(res, 403, { error: "No perteneces a ningún clan." });
          return true;
        }
        const result = await clanStore.invite(clanId, user.id, {
          userId: body.userId,
          email: body.email,
          username: body.username,
        });
        sendJson(res, 200, { ok: true, userId: result.userId });
        return true;
      }

      if (pathname === "/api/clans/accept" && req.method === "POST") {
        const { user } = await requireUser(req);
        const body = await readJson(req);
        const clan = await clanStore.acceptInvite(user.id, String(body.clanId ?? ""));
        sendJson(res, 200, { clan });
        return true;
      }

      if (pathname === "/api/clans/decline" && req.method === "POST") {
        const { user } = await requireUser(req);
        const body = await readJson(req);
        await clanStore.declineInvite(user.id, String(body.clanId ?? ""));
        sendJson(res, 200, { ok: true });
        return true;
      }

      if (pathname === "/api/clans/leave" && req.method === "POST") {
        const { user } = await requireUser(req);
        await clanStore.leaveClan(user.id);
        sendJson(res, 200, { ok: true });
        return true;
      }

      if (pathname === "/api/clans/kick" && req.method === "POST") {
        const { user } = await requireUser(req);
        const body = await readJson(req);
        await clanStore.kick(String(body.clanId ?? ""), user.id, Number(body.userId));
        sendJson(res, 200, { ok: true });
        return true;
      }

      if (pathname === "/api/clans/relation" && req.method === "POST") {
        const { user } = await requireUser(req);
        const body = await readJson(req);
        const result = await clanStore.setRelation(
          user.id,
          String(body.clanId ?? ""),
          String(body.action ?? ""),
        );
        sendJson(res, 200, result);
        return true;
      }

      const clanMatch = pathname.match(/^\/api\/clans\/([^/]+)$/);
      if (clanMatch && req.method === "GET") {
        const clan = clanStore
          ? await clanStore.clanDetail(decodeURIComponent(clanMatch[1]))
          : null;
        if (!clan) {
          sendJson(res, 404, { error: "Clan no encontrado" });
          return true;
        }
        sendJson(res, 200, { clan });
        return true;
      }

      sendJson(res, 404, { error: "Ruta no encontrada" });
      return true;
    } catch (error) {
      const status = Number(error.status) || 500;
      if (status >= 500) {
        logger.warn?.(`[API] ${req.method} ${pathname}: ${error.message}`);
      }
      sendJson(res, status, {
        error: error.message || "Error interno",
        code: error.code ?? null,
        ...(error.currentVersion ? { currentVersion: error.currentVersion } : {}),
        ...(error.capacity ? { capacity: error.capacity } : {}),
      });
      return true;
    }
  };
}
