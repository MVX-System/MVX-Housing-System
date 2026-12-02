import {registerExternalWaterImportAdminReviewRoute} from './src/utils/externalWaterImportAdminReviewRoute.mjs';
import { registerExternalWaterImportPrepareRoute } from './src/utils/externalWaterImportPrepareRoute.mjs';
import { registerExternalWaterImportRoutes } from './src/utils/externalWaterImportServer.mjs';
export default {
  async fetch(request, env, ctx) {
    return await App.handle(request, env);
  },

  // Stage 2I-SR12:
  // Daily retention housekeeping is executed only by Cloudflare Cron.
  // It is intentionally not tied to normal user requests.
  async scheduled(controller, env, ctx) {
    // PR-9K.2C: fail-closed maintenance gate for Cron.
    ctx.waitUntil((async () => {
      let maintenance;

      try {
        maintenance =
          await SystemOperationsControl.getState(env);
      } catch (error) {
        App.logError(
          "cron_maintenance_check_failed",
          error
        );
        return;
      }

      if (maintenance.maintenance_enabled) {
        return;
      }

      const tasks = [
        (async () => {
          try {
            const result =
              await SecurityHousekeeping.run(env);

            if (!result?.ok) {
              App.logError(
                "security_housekeeping_incomplete",
                new Error("Retention housekeeping incomplete")
              );
            }
          } catch (error) {
            App.logError(
              "security_housekeeping_cron_failed",
              error
            );
          }
        })(),
        (async () => {
          try {
            const generation =
              await ensureAutomaticWaterReportingPeriods(env);

            if (!generation.ok) {
              throw new Error(
                "water_period_generation_incomplete: " +
                JSON.stringify(generation.results)
              );
            }

            const syncResult =
              await syncWaterReportingPeriodStatuses(env);

            if (!syncResult.ok || syncResult.skipped) {
              throw new Error(
                "water_period_sync_incomplete: " +
                (syncResult.reason || "unknown")
              );
            }
          } catch (error) {
            App.logError(
              "water_period_cron_failed",
              error
            );
          }
        })(),
      ];

      await Promise.allSettled(tasks);
    })());
  }
};

// =========================
// APP CORE
// =========================
class App {
static async handle(request, env) {
  const url = new URL(request.url);
  const cors = this.cors(request, env);

  try {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    const ctx = { request, env, url, cors };

    const route = await Router.match(ctx);

    if (!route) {
      return this.json({ error: "not found" }, 404, cors);
    }

    // Stage 2I-SR14F-D5B-2D:
    // Independent maintenance gate stored in OPS_DB.
    //
    // During a controlled restore, all potentially mutating HTTP methods
    // are blocked before their route handlers can touch Main D1, PII D1,
    // R2, sessions, notifications, or other production state.
    //
    // Read-only GET/HEAD requests remain available so administrators can
    // inspect status while the restore is in progress.
    //
    // Fail-safe behavior: if OPS_DB is unavailable while evaluating a
    // mutating request, reject the mutation rather than risk writes during
    // an uncertain restore state.
    const maintenanceDecision =
      await SystemOperationsControl.checkMutationAllowed(
        ctx
      );

    if (!maintenanceDecision.allowed) {
      return this.json(
        {
          error:
            maintenanceDecision.error ||
            "maintenance_mode",
          maintenance: true,
          reason:
            maintenanceDecision.reason ||
            "controlled_restore",
          restore_execution_id:
            maintenanceDecision.restore_execution_id ||
            null,
        },
        maintenanceDecision.status || 503,
        cors
      );
    }

    try {
      const result = await route.handler(ctx);

      // Stage 2I-SR6:
      // Admin handlers historically return "forbidden" for both
      // authentication failure and insufficient role.
      // Resolve the distinction centrally, and only on failed
      // admin requests, so successful requests are unaffected.
      if (
        this.isAdminProtectedPath(
          url.pathname
        )
      ) {
        const isForbiddenResponse =
          result instanceof Response &&
          result.status === 403;

        const isForbiddenObject =
          !(result instanceof Response) &&
          result &&
          typeof result === "object" &&
          !Array.isArray(result) &&
          result.error === "forbidden";

        if (
          isForbiddenResponse ||
          isForbiddenObject
        ) {
          const authenticatedUser =
            await Auth.user(ctx);

          if (!authenticatedUser) {
            return this.json(
              {
                error: "unauthorized"
              },
              401,
              cors
            );
          }
        }
      }

      // If handler returned a Response, preserve it as-is.
      if (result instanceof Response) return result;

      return this.json(
        result,
        this.statusForResult(result),
        cors
      );

    } catch (e) {
      const requestId =
        this.requestId(request);

      this.logError(
        "route_error",
        e,
        {
          path: url.pathname,
          request_id: requestId,
        }
      );

      return this.json(
        {
          error: "route_error",
          request_id: requestId,
        },
        500,
        cors
      );
    }

  } catch (e) {
    const requestId =
      this.requestId(request);

    this.logError(
      "fatal_error",
      e,
      {
        request_id: requestId,
      }
    );

    return this.json(
      {
        error: "internal_error",
        request_id: requestId,
      },
      500,
      cors
    );
  }
}

  static requestId(
    request
  ) {
    return (
      request?.headers?.get(
        "cf-ray"
      ) ||
      crypto.randomUUID()
    );
  }

  static logError(
    event,
    error,
    details = {}
  ) {
    console.error(
      JSON.stringify({
        event:
          String(event || "error"),
        error_name:
          String(
            error?.name ||
            "Error"
          ),
        ...details,
      })
    );
  }

  static isAdminProtectedPath(
    pathname
  ) {
    return (
      String(pathname || "")
        .startsWith(
          "/api/admin/"
        ) ||
      pathname ===
        "/api/apartments/full"
    );
  }

  // =========================
  // RESPONSE
  // Stage 2I-SR6:
  // - authentication failures use HTTP 401
  // - authorization failures use HTTP 403
  // - API JSON responses are non-cacheable and hardened
  // =========================
  static statusForResult(data) {
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      !data.error
    ) {
      return 200;
    }

    if (data.error === "unauthorized") {
      return 401;
    }

    if (data.error === "forbidden") {
      return 403;
    }

    if (data.error === "rate_limited") {
      return 429;
    }

    if (data.error === "login_crash") {
      return 500;
    }

    // Preserve existing application semantics for all other
    // business errors during SR6. They can be classified
    // separately without changing frontend behavior in bulk.
    return 200;
  }

  static json(data, status, cors) {
    const headers = {
      "Content-Type":
        "application/json; charset=utf-8",
      "Cache-Control":
        "no-store",
      "X-Content-Type-Options":
        "nosniff",
      "Referrer-Policy":
        "no-referrer",
      "X-Frame-Options":
        "DENY",
      ...cors,
    };

    if (status === 401) {
      headers["WWW-Authenticate"] =
        'Bearer realm="MVX API"';
    }

    if (
      status === 429 &&
      data &&
      typeof data === "object" &&
      Number.isFinite(
        Number(
          data.retry_after_seconds
        )
      )
    ) {
      headers["Retry-After"] =
        String(
          Math.max(
            1,
            Math.ceil(
              Number(
                data.retry_after_seconds
              )
            )
          )
        );
    }

    return new Response(
      JSON.stringify(data),
      {
        status,
        headers,
      }
    );
  }

  static cors(request, env) {
    const environment =
      String(env?.MVX_ENVIRONMENT || "")
        .trim()
        .toLowerCase();

    const allowedOrigins =
      environment === "test"
        ? new Set([
            "https://mvx-housing-system-test.pages.dev",
            "http://localhost:5173",
            "http://127.0.0.1:5173",
          ])
        : environment === "demo"
          ? new Set([
              "https://mvx-housing-system-demo.pages.dev",
              "http://localhost:5173",
              "http://127.0.0.1:5173",
            ])
          : environment === "production"
            ? new Set([
                "https://mvx-housing-system.pages.dev",
                "https://mvx-housing-system-migration.pages.dev",
                "http://localhost:5173",
                "http://127.0.0.1:5173",
              ])
            : new Set();

    const origin =
      request?.headers?.get("Origin") || "";

    const headers = {
      "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Vary": "Origin",
    };

    if (allowedOrigins.has(origin)) {
      headers["Access-Control-Allow-Origin"] = origin;
    }

    return headers;
  }
}

// =========================
// PII CRYPTO COMPATIBILITY LAYER
// Stage 2: helpers only. No existing application flow uses these yet.
// =========================
class PiiCrypto {
  static VERSION = "v1";

  static normalizeEmail(value) {
    return String(value || "")
      .trim()
      .toLowerCase();
  }

  static bytesToBase64Url(bytes) {
    let binary = "";

    for (let index = 0; index < bytes.length; index += 1) {
      binary += String.fromCharCode(bytes[index]);
    }

    return btoa(binary)
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  }

  static base64UrlToBytes(value) {
    const normalized = String(value || "")
      .replace(/-/g, "+")
      .replace(/_/g, "/");

    const padding =
      "=".repeat((4 - (normalized.length % 4)) % 4);

    const binary = atob(normalized + padding);

    return Uint8Array.from(
      binary,
      (character) => character.charCodeAt(0)
    );
  }

  static base64ToBytes(value) {
    const normalized = String(value || "")
      .trim()
      .replace(/\s+/g, "");

    if (!normalized) {
      throw new Error("missing_crypto_key");
    }

    const binary = atob(normalized);

    return Uint8Array.from(
      binary,
      (character) => character.charCodeAt(0)
    );
  }

  static async importEncryptionKey(secret) {
    const keyBytes = this.base64ToBytes(secret);

    if (keyBytes.byteLength !== 32) {
      throw new Error("invalid_pii_encryption_key_length");
    }

    return await crypto.subtle.importKey(
      "raw",
      keyBytes,
      {
        name: "AES-GCM",
      },
      false,
      [
        "encrypt",
        "decrypt",
      ]
    );
  }

  static async importHmacKey(secret) {
    const keyBytes = this.base64ToBytes(secret);

    if (keyBytes.byteLength !== 32) {
      throw new Error("invalid_pii_hmac_key_length");
    }

    return await crypto.subtle.importKey(
      "raw",
      keyBytes,
      {
        name: "HMAC",
        hash: "SHA-256",
      },
      false,
      [
        "sign",
        "verify",
      ]
    );
  }

  static async encryptText(value, env) {
    if (value === null || value === undefined) {
      return null;
    }

    if (!env?.PII_ENCRYPTION_KEY) {
      throw new Error("missing_pii_encryption_key");
    }

    const plaintext =
      new TextEncoder().encode(String(value));

    const iv =
      crypto.getRandomValues(
        new Uint8Array(12)
      );

    const key =
      await this.importEncryptionKey(
        env.PII_ENCRYPTION_KEY
      );

    const ciphertext =
      new Uint8Array(
        await crypto.subtle.encrypt(
          {
            name: "AES-GCM",
            iv,
            tagLength: 128,
          },
          key,
          plaintext
        )
      );

    return [
      this.VERSION,
      this.bytesToBase64Url(iv),
      this.bytesToBase64Url(ciphertext),
    ].join(".");
  }

  static async decryptText(payload, env) {
    if (payload === null || payload === undefined) {
      return null;
    }

    if (!env?.PII_ENCRYPTION_KEY) {
      throw new Error("missing_pii_encryption_key");
    }

    const parts = String(payload).split(".");

    if (
      parts.length !== 3 ||
      parts[0] !== this.VERSION
    ) {
      throw new Error("invalid_pii_ciphertext_format");
    }

    const iv =
      this.base64UrlToBytes(parts[1]);

    if (iv.byteLength !== 12) {
      throw new Error("invalid_pii_iv_length");
    }

    const ciphertext =
      this.base64UrlToBytes(parts[2]);

    const key =
      await this.importEncryptionKey(
        env.PII_ENCRYPTION_KEY
      );

    const plaintext =
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv,
          tagLength: 128,
        },
        key,
        ciphertext
      );

    return new TextDecoder().decode(plaintext);
  }

  static async emailHmac(email, env) {
    if (!env?.PII_HMAC_KEY) {
      throw new Error("missing_pii_hmac_key");
    }

    const normalized =
      this.normalizeEmail(email);

    if (!normalized) {
      return null;
    }

    const key =
      await this.importHmacKey(
        env.PII_HMAC_KEY
      );

    const signature =
      new Uint8Array(
        await crypto.subtle.sign(
          "HMAC",
          key,
          new TextEncoder().encode(normalized)
        )
      );

    return [
      this.VERSION,
      this.bytesToBase64Url(signature),
    ].join(".");
  }

  static async searchTokenHmac(
    field,
    token,
    env
  ) {
    if (!env?.PII_HMAC_KEY) {
      throw new Error(
        "missing_pii_hmac_key"
      );
    }

    const normalizedField =
      String(field || "")
        .trim()
        .toLowerCase();

    const normalizedToken =
      String(token || "");

    if (
      !normalizedField ||
      !normalizedToken
    ) {
      return null;
    }

    const key =
      await this.importHmacKey(
        env.PII_HMAC_KEY
      );

    const signature =
      new Uint8Array(
        await crypto.subtle.sign(
          "HMAC",
          key,
          new TextEncoder().encode(
            `pii-search:${normalizedField}:${normalizedToken}`
          )
        )
      );

    return [
      this.VERSION,
      this.bytesToBase64Url(signature),
    ].join(".");
  }
}


// =========================
// PII SEARCH TOKEN INDEX
// Stage 2I-5A3B:
// Derived HMAC bigram tokens only.
// No plaintext PII is stored in the search index.
// =========================
class PiiSearch {
  static normalizeText(value) {
    return String(value ?? "")
      .normalize("NFKC")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ");
  }

  static normalizePhone(value) {
    return String(value ?? "")
      .replace(/\D+/g, "");
  }

  static bigrams(value) {
    const normalized =
      String(value || "");

    if (normalized.length < 2) {
      return [];
    }

    const tokens =
      new Set();

    for (
      let index = 0;
      index < normalized.length - 1;
      index += 1
    ) {
      tokens.add(
        normalized.slice(
          index,
          index + 2
        )
      );
    }

    return Array.from(tokens);
  }

  static async buildUserTokens(
    {
      firstName,
      lastName,
      email,
      phone,
    },
    env
  ) {
    const name =
      this.normalizeText(
        [
          firstName,
          lastName,
        ]
          .filter(Boolean)
          .join(" ")
      );

    const normalizedEmail =
      PiiCrypto.normalizeEmail(
        email
      );

    const normalizedPhone =
      this.normalizePhone(
        phone
      );

    const sourceByField = {
      name,
      email:
        normalizedEmail,
      phone:
        normalizedPhone,
    };

    const entries = [];

    for (
      const [
        field,
        source,
      ] of Object.entries(
        sourceByField
      )
    ) {
      for (
        const token of
          this.bigrams(source)
      ) {
        const tokenHmac =
          await PiiCrypto.searchTokenHmac(
            field,
            token,
            env
          );

        if (tokenHmac) {
          entries.push({
            field,
            tokenHmac,
          });
        }
      }
    }

    return entries;
  }

  // =========================
  // Stage 2I-5A3C:
  // HMAC search lookup.
  // Query plaintext exists only in Worker memory.
  // PII_DB receives deterministic HMAC bigrams only.
  // =========================
  static normalizeSearchQuery(value) {
    const query =
      String(value ?? "").trim();

    if (!query) {
      return {
        ok: false,
        error: "missing_search_query",
      };
    }

    if (query.length > 128) {
      return {
        ok: false,
        error: "search_query_too_long",
      };
    }

    const text =
      this.normalizeText(query);

    const email =
      PiiCrypto.normalizeEmail(
        query
      );

    const phoneLike =
      /^[+\d\s().-]+$/.test(
        query
      );

    const phone =
      phoneLike
        ? this.normalizePhone(
            query
          )
        : "";

    const usable =
      Math.max(
        text.length,
        email.length,
        phone.length
      ) >= 2;

    if (!usable) {
      return {
        ok: false,
        error: "search_query_too_short",
      };
    }

    return {
      ok: true,
      raw: query,
      text,
      email,
      phone,
      phoneLike,
    };
  }

  static async findCandidateUserIds(
    query,
    env
  ) {
    if (!env?.PII_DB) {
      throw new Error(
        "missing_pii_database"
      );
    }

    const normalized =
      this.normalizeSearchQuery(
        query
      );

    if (!normalized.ok) {
      return normalized;
    }

    const sourceByField = {
      name:
        normalized.text,
      email:
        normalized.email,
      phone:
        normalized.phoneLike
          ? normalized.phone
          : "",
    };

    const candidateIds =
      new Set();

    for (
      const [
        field,
        source,
      ] of Object.entries(
        sourceByField
      )
    ) {
      const tokens =
        this.bigrams(source);

      if (tokens.length === 0) {
        continue;
      }

      const tokenHmacs = [];

      for (const token of tokens) {
        const tokenHmac =
          await PiiCrypto.searchTokenHmac(
            field,
            token,
            env
          );

        if (tokenHmac) {
          tokenHmacs.push(
            tokenHmac
          );
        }
      }

      if (tokenHmacs.length === 0) {
        continue;
      }

      const placeholders =
        tokenHmacs
          .map(() => "?")
          .join(", ");

      const result =
        await env.PII_DB.prepare(`
          SELECT user_id
          FROM pii_search_tokens
          WHERE field = ?
            AND token_hmac IN (
              ${placeholders}
            )
          GROUP BY user_id
          HAVING COUNT(
            DISTINCT token_hmac
          ) = ?
          ORDER BY user_id
          LIMIT 100
        `)
          .bind(
            field,
            ...tokenHmacs,
            tokenHmacs.length
          )
          .all();

      for (
        const row of
        result.results || []
      ) {
        const userId =
          Number(row.user_id);

        if (
          Number.isInteger(userId) &&
          userId > 0
        ) {
          candidateIds.add(
            userId
          );
        }
      }
    }

    return {
      ok: true,
      normalized,
      user_ids:
        Array.from(
          candidateIds
        ),
    };
  }

  static matchesPlaintext(
    pii,
    normalized
  ) {
    const name =
      this.normalizeText(
        [
          pii?.first_name,
          pii?.last_name,
        ]
          .filter(Boolean)
          .join(" ")
      );

    const email =
      PiiCrypto.normalizeEmail(
        pii?.email
      );

    const phone =
      this.normalizePhone(
        pii?.phone
      );

    const nameMatch =
      normalized.text.length >= 2 &&
      name.includes(
        normalized.text
      );

    const emailMatch =
      normalized.email.length >= 2 &&
      email.includes(
        normalized.email
      );

    const phoneMatch =
      normalized.phoneLike &&
      normalized.phone.length >= 2 &&
      phone.includes(
        normalized.phone
      );

    return (
      nameMatch ||
      emailMatch ||
      phoneMatch
    );
  }
}

// =========================
// PII STORE - DUAL READ SUPPORT
// Stage 2C: reads encrypted PII from PII_DB.
// Callers may fall back to Main D1 while migration is being verified.
// =========================
class PiiStore {
  static async getUserPii(userId, env) {
    if (!env?.PII_DB) {
      return null;
    }

    const row =
      await env.PII_DB.prepare(`
        SELECT
          user_id,
          first_name_enc,
          last_name_enc,
          email_enc,
          phone_enc
        FROM user_pii
        WHERE user_id = ?
      `)
        .bind(userId)
        .first();

    if (!row) {
      return null;
    }

    return {
      user_id: row.user_id,
      first_name:
        await PiiCrypto.decryptText(
          row.first_name_enc,
          env
        ),
      last_name:
        await PiiCrypto.decryptText(
          row.last_name_enc,
          env
        ),
      email:
        await PiiCrypto.decryptText(
          row.email_enc,
          env
        ),
      phone:
        row.phone_enc === null
          ? null
          : await PiiCrypto.decryptText(
              row.phone_enc,
              env
            ),
    };
  }

  static async getUsersPii(
    userIds,
    env
  ) {
    if (!env?.PII_DB) {
      return new Map();
    }

    const ids =
      Array.from(
        new Set(
          (Array.isArray(userIds)
            ? userIds
            : []
          )
            .map(Number)
            .filter(
              (value) =>
                Number.isInteger(value) &&
                value > 0
            )
        )
      );

    if (ids.length === 0) {
      return new Map();
    }

    const placeholders =
      ids
        .map(() => "?")
        .join(", ");

    const result =
      await env.PII_DB.prepare(`
        SELECT
          user_id,
          first_name_enc,
          last_name_enc,
          email_enc,
          phone_enc
        FROM user_pii
        WHERE user_id IN (
          ${placeholders}
        )
      `)
        .bind(...ids)
        .all();

    const piiMap =
      new Map();

    for (
      const row of
        result.results || []
    ) {
      piiMap.set(
        Number(row.user_id),
        {
          user_id:
            Number(row.user_id),

          first_name:
            await PiiCrypto.decryptText(
              row.first_name_enc,
              env
            ),

          last_name:
            await PiiCrypto.decryptText(
              row.last_name_enc,
              env
            ),

          email:
            await PiiCrypto.decryptText(
              row.email_enc,
              env
            ),

          phone:
            row.phone_enc === null
              ? null
              : await PiiCrypto.decryptText(
                  row.phone_enc,
                  env
                ),
        }
      );
    }

    return piiMap;
  }

  // Stage 2H-1:
  // Resolve email uniqueness through deterministic HMAC in PII_DB.
  // Plaintext email is never required in Main D1.
  static async findUserIdByEmail(
    email,
    env
  ) {
    if (!env?.PII_DB) {
      throw new Error(
        "missing_pii_database"
      );
    }

    const emailHmac =
      await PiiCrypto.emailHmac(
        email,
        env
      );

    if (!emailHmac) {
      return null;
    }

    const row =
      await env.PII_DB.prepare(`
        SELECT user_id
        FROM user_pii
        WHERE email_hmac = ?
        LIMIT 1
      `)
        .bind(emailHmac)
        .first();

    if (!row) {
      return null;
    }

    const userId =
      Number(row.user_id);

    return Number.isInteger(userId)
      && userId > 0
      ? userId
      : null;
  }

  // Stage 2H-1:
  // Stores encrypted PII only in the dedicated PII database.
  static async upsertUserPii(
    {
      userId,
      firstName,
      lastName,
      email,
      phone,
      createdAt = null,
      updatedAt = null,
    },
    env
  ) {
    if (!env?.PII_DB) {
      throw new Error(
        "missing_pii_database"
      );
    }

    const normalizedUserId =
      Number(userId);

    if (
      !Number.isInteger(
        normalizedUserId
      ) ||
      normalizedUserId <= 0
    ) {
      throw new Error(
        "invalid_pii_user_id"
      );
    }

    const normalizedFirstName =
      String(
        firstName ?? ""
      ).trim();

    const normalizedLastName =
      String(
        lastName ?? ""
      ).trim();

    const normalizedEmail =
      PiiCrypto.normalizeEmail(
        email
      );

    const normalizedPhone =
      String(
        phone ?? ""
      ).trim();

    if (
      !normalizedFirstName ||
      !normalizedLastName ||
      !normalizedEmail
    ) {
      throw new Error(
        "missing_required_pii_fields"
      );
    }

    const firstNameEnc =
      await PiiCrypto.encryptText(
        normalizedFirstName,
        env
      );

    const lastNameEnc =
      await PiiCrypto.encryptText(
        normalizedLastName,
        env
      );

    const emailEnc =
      await PiiCrypto.encryptText(
        normalizedEmail,
        env
      );

    const phoneEnc =
      normalizedPhone
        ? await PiiCrypto.encryptText(
            normalizedPhone,
            env
          )
        : null;

    const emailHmac =
      await PiiCrypto.emailHmac(
        normalizedEmail,
        env
      );

    const nowIso =
      updatedAt ||
      new Date().toISOString();

    const createdIso =
      createdAt ||
      nowIso;

    const searchTokens =
      await PiiSearch.buildUserTokens(
        {
          firstName:
            normalizedFirstName,
          lastName:
            normalizedLastName,
          email:
            normalizedEmail,
          phone:
            normalizedPhone,
        },
        env
      );

    const statements = [
      env.PII_DB.prepare(`
        INSERT INTO user_pii (
          user_id,
          first_name_enc,
          last_name_enc,
          email_enc,
          phone_enc,
          email_hmac,
          created_at,
          updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          first_name_enc =
            excluded.first_name_enc,
          last_name_enc =
            excluded.last_name_enc,
          email_enc =
            excluded.email_enc,
          phone_enc =
            excluded.phone_enc,
          email_hmac =
            excluded.email_hmac,
          updated_at =
            excluded.updated_at
      `)
        .bind(
          normalizedUserId,
          firstNameEnc,
          lastNameEnc,
          emailEnc,
          phoneEnc,
          emailHmac,
          createdIso,
          nowIso
        ),

      env.PII_DB.prepare(`
        DELETE FROM pii_search_tokens
        WHERE user_id = ?
      `)
        .bind(
          normalizedUserId
        ),

      ...searchTokens.map(
        ({
          field,
          tokenHmac,
        }) =>
          env.PII_DB.prepare(`
            INSERT INTO pii_search_tokens (
              user_id,
              field,
              token_hmac
            )
            VALUES (?, ?, ?)
          `)
            .bind(
              normalizedUserId,
              field,
              tokenHmac
            )
      ),
    ];

    await env.PII_DB.batch(
      statements
    );

    return {
      ok: true,
      user_id:
        normalizedUserId,
    };
  }
}

// =========================
// SYSTEM OPERATIONS CONTROL
// Stage 2I-SR14F-D5B-2D
// =========================
class SystemOperationsControl {
  static isMutationMethod(method) {
    const normalized =
      String(method || "")
        .trim()
        .toUpperCase();

    return ![
      "GET",
      "HEAD",
      "OPTIONS"
    ].includes(normalized);
  }

  static async getState(env) {
    if (!env?.OPS_DB) {
      throw new Error(
        "OPS_DB binding is not configured"
      );
    }

    const row =
      await env.OPS_DB.prepare(`
        SELECT
          maintenance_enabled,
          maintenance_reason,
          restore_execution_id,
          enabled_at,
          disabled_at,
          updated_at
        FROM system_operations_control
        WHERE id = 1
        LIMIT 1
      `).first();

    if (!row) {
      throw new Error(
        "system_operations_control singleton is missing"
      );
    }

    return {
      maintenance_enabled:
        Number(
          row.maintenance_enabled
        ) === 1,
      maintenance_reason:
        row.maintenance_reason || null,
      restore_execution_id:
        row.restore_execution_id == null
          ? null
          : Number(
              row.restore_execution_id
            ),
      enabled_at:
        row.enabled_at || null,
      disabled_at:
        row.disabled_at || null,
      updated_at:
        row.updated_at || null,
    };
  }

  static async checkMutationAllowed(ctx) {
    if (
      !this.isMutationMethod(
        ctx?.request?.method
      )
    ) {
      return {
        allowed: true,
      };
    }

    try {
      const state =
        await this.getState(
          ctx.env
        );

      if (
        !state.maintenance_enabled
      ) {
        return {
          allowed: true,
        };
      }

      // Stage 2I-SR14F-D5B-2H / D5B-2I:
      // Protected rollback dispatch and non-destructive reconciliation must
      // remain reachable while controlled-restore maintenance is active.
      // Both routes perform their own strict OPS_DB authorization checks.
      const maintenanceExemptRollbackPaths =
        new Set([
          "/api/admin/restore/rollback/dispatch",
          "/api/admin/restore/rollback/reconcile",
          "/api/admin/restore/rollback/release-uncertain",
          "/api/admin/restore/rollback/safe-control-reset",
          "/api/admin/restore/rollback/retry/authorize",
          "/api/admin/restore/rollback/retry/dispatch",
        ]);

      if (
        maintenanceExemptRollbackPaths.has(
          ctx?.url?.pathname
        )
      ) {
        return {
          allowed: true,
          maintenance_override: true,
          restore_execution_id:
            state.restore_execution_id,
        };
      }

      return {
        allowed: false,
        status: 503,
        error:
          "maintenance_mode",
        reason:
          state.maintenance_reason ||
          "controlled_restore",
        restore_execution_id:
          state.restore_execution_id,
      };
    } catch (error) {
      App.logError(
        "maintenance_gate_check_failed",
        error,
        {
          path:
            ctx?.url?.pathname ||
            null,
          method:
            ctx?.request?.method ||
            null,
        }
      );

      return {
        allowed: false,
        status: 503,
        error:
          "maintenance_gate_unavailable",
        reason:
          "operations_control_unavailable",
        restore_execution_id:
          null,
      };
    }
  }
}

// =========================
// RESTORE ROLLBACK STATUS
// Stage 2I-SR14F-D5B-2G / D5B-2I
//
// Read-only projection of the independent OPS_DB restore journal.
// Raw Time Travel bookmarks are deliberately NOT returned to the frontend.
// =========================
async function getRestoreRollbackStatus(
  env
) {
  if (!env?.OPS_DB) {
    return {
      configured: false,
      available: false,
      error:
        "ops_database_not_configured",
      restore_execution_id: null,
      restore_status: null,
      rollback_status: null,
      rollback_required: false,
      rollback_action_enabled: false,
      previous_bookmarks: {
        main_available: false,
        pii_available: false,
        both_available: false,
      },
      rollback_github_run_id: null,
      rollback_started_at: null,
      rollback_completed_at: null,
      recovery: {
        classification:
          "healthy",
        stale: false,
        destructive_progress_detected:
          false,
        manual_review_required:
          false,
        reset_allowed:
          false,
        retry_allowed:
          false,
        age_minutes: null,
        checked_at: null,
        last_reconcile_status: null,
        last_reconcile_checked_at: null,
        release_uncertain_enabled: false,
        last_recovery_action: null,
        last_recovery_action_at: null,
        last_recovery_action_by: null,
        progress: {
          main: null,
          pii: null,
          schema: null,
          verify: null,
          stage: "not_started",
        },
        github: {
          checked: false,
          configured: false,
          found: false,
          run_id: null,
          status: null,
          conclusion: null,
          updated_at: null,
          error: null,
        },
        actions: {
          safe_control_reset_possible:
            false,
          manual_reconcile_possible:
            false,
          retry_prohibited:
            false,
          retry_authorization: {
            authorized_at: null,
            authorized_by: null,
            expires_at: null,
            active: false,
            expired: false,
            attempt: 0,
            previous_github_run_id: null,
            consumed_at: null,
            dispatch_requested_at: null,
            dispatch_enabled: false,
          },
        },
      },
    };
  }

  try {
    const row =
      await env.OPS_DB.prepare(`
        SELECT
          restore_execution_id,
          status,
          rollback_status,
          main_previous_bookmark,
          pii_previous_bookmark,
          rollback_github_run_id,
          rollback_started_at,
          rollback_completed_at,
          rollback_dispatch_requested_at,
          rollback_recovery_status,
          rollback_recovery_checked_at,
          rollback_recovery_action,
          rollback_recovery_action_at,
          rollback_recovery_action_by,
          rollback_retry_authorized_at,
          rollback_retry_authorized_by,
          rollback_retry_authorization_expires_at,
          rollback_retry_attempt,
          previous_rollback_github_run_id,
          rollback_retry_consumed_at,
          rollback_retry_dispatch_requested_at,
          main_rollback_bookmark,
          pii_rollback_bookmark,
          main_rollback_status,
          pii_rollback_status,
          rollback_schema_status,
          rollback_verify_status
        FROM restore_execution_journal
        WHERE
          restore_github_run_id IS NOT NULL
          OR main_restore_status IS NOT NULL
          OR pii_restore_status IS NOT NULL
          OR rollback_status IS NOT NULL
        ORDER BY id DESC
        LIMIT 1
      `).first();

    if (!row) {
      return {
        configured: true,
        available: false,
        error: null,
        restore_execution_id: null,
        restore_status: null,
        rollback_status: null,
        rollback_required: false,
        rollback_action_enabled: false,
        previous_bookmarks: {
          main_available: false,
          pii_available: false,
          both_available: false,
        },
        rollback_github_run_id: null,
        rollback_started_at: null,
        rollback_completed_at: null,
        recovery: {
          classification:
            "healthy",
          stale: false,
          destructive_progress_detected:
            false,
          manual_review_required:
            false,
          reset_allowed:
            false,
          retry_allowed:
            false,
          age_minutes: null,
          checked_at: null,
        },
      };
    }

    const restoreExecutionId =
      normalizePositiveInteger(
        row.restore_execution_id
      );

    const restoreStatus =
      row.status
        ? String(row.status)
        : null;

    const rollbackStatus =
      row.rollback_status
        ? String(
            row.rollback_status
          )
        : null;

    const mainPreviousAvailable =
      Boolean(
        row.main_previous_bookmark
      );

    const piiPreviousAvailable =
      Boolean(
        row.pii_previous_bookmark
      );

    const bothPreviousAvailable =
      mainPreviousAvailable &&
      piiPreviousAvailable;

    const rollbackRequired =
      restoreStatus ===
        "rollback_required" &&
      [
        "required",
        "dispatching",
        "running",
        "failed",
      ].includes(
        rollbackStatus
      );

    const rollbackAlreadyDispatched =
      Boolean(
        row.rollback_github_run_id
      );

    const destructiveProgressDetected =
      Boolean(
        row.main_rollback_bookmark ||
        row.pii_rollback_bookmark
      );

    const recoveryReferenceAt =
      row.rollback_started_at ||
      row.rollback_dispatch_requested_at ||
      null;

    const recoveryReferenceMs =
      recoveryReferenceAt
        ? Date.parse(
            recoveryReferenceAt
          )
        : NaN;

    const ageMinutes =
      Number.isFinite(
        recoveryReferenceMs
      )
        ? Math.max(
            0,
            Math.floor(
              (
                Date.now() -
                recoveryReferenceMs
              ) /
              60000
            )
          )
        : null;

    const mainRollbackStatus =
      row.main_rollback_status
        ? String(
            row.main_rollback_status
          )
        : null;

    const piiRollbackStatus =
      row.pii_rollback_status
        ? String(
            row.pii_rollback_status
          )
        : null;

    const rollbackSchemaStatus =
      row.rollback_schema_status
        ? String(
            row.rollback_schema_status
          )
        : null;

    const rollbackVerifyStatus =
      row.rollback_verify_status
        ? String(
            row.rollback_verify_status
          )
        : null;

    let recoveryStage =
      "not_started";

    if (
      rollbackVerifyStatus
    ) {
      recoveryStage =
        "verify";
    } else if (
      rollbackSchemaStatus
    ) {
      recoveryStage =
        "schema";
    } else if (
      piiRollbackStatus
    ) {
      recoveryStage =
        "pii";
    } else if (
      mainRollbackStatus
    ) {
      recoveryStage =
        "main";
    }

    let recoveryClassification =
      "healthy";

    let recoveryStale = false;
    let manualReviewRequired = false;
    let resetAllowed = false;
    let retryAllowed = false;

    if (
      rollbackStatus ===
        "dispatching"
    ) {
      recoveryStale =
        ageMinutes !== null &&
        ageMinutes >=
          ROLLBACK_DISPATCH_STALE_MINUTES;

      recoveryClassification =
        recoveryStale
          ? "dispatch_uncertain"
          : "dispatching";

      manualReviewRequired =
        recoveryStale;
    } else if (
      rollbackStatus ===
        "running"
    ) {
      recoveryStale =
        ageMinutes !== null &&
        ageMinutes >=
          ROLLBACK_RUNNING_STALE_MINUTES;

      if (!recoveryStale) {
        recoveryClassification =
          "running";
      } else if (
        rollbackVerifyStatus ===
          "running"
      ) {
        recoveryClassification =
          "running_stale_verify";
      } else if (
        rollbackSchemaStatus ===
          "running"
      ) {
        recoveryClassification =
          "running_stale_schema";
      } else if (
        piiRollbackStatus ===
          "running"
      ) {
        recoveryClassification =
          "running_stale_pii";
      } else if (
        mainRollbackStatus ===
          "running"
      ) {
        recoveryClassification =
          "running_stale_main";
      } else {
        recoveryClassification =
          "running_stale_unknown_stage";
      }

      manualReviewRequired =
        recoveryStale;
    } else if (
      rollbackStatus ===
        "failed"
    ) {
      if (
        rollbackVerifyStatus ===
          "failed"
      ) {
        recoveryClassification =
          "failed_verify";
      } else if (
        rollbackSchemaStatus ===
          "failed"
      ) {
        recoveryClassification =
          "failed_schema";
      } else if (
        piiRollbackStatus ===
          "failed"
      ) {
        recoveryClassification =
          "failed_pii";
      } else if (
        mainRollbackStatus ===
          "failed"
      ) {
        recoveryClassification =
          "failed_main";
      } else if (
        destructiveProgressDetected
      ) {
        recoveryClassification =
          "failed_after_destructive_progress";
      } else {
        recoveryClassification =
          "failed_pre_destructive";
      }

      manualReviewRequired = true;
    } else if (
      rollbackStatus ===
        "required"
    ) {
      recoveryClassification =
        "ready";
    } else if (
      rollbackStatus ===
        "success" ||
      restoreStatus ===
        "rolled_back"
    ) {
      recoveryClassification =
        "completed";
    }

    const recoveryCheckedAt =
      new Date().toISOString();

    const releaseUncertainEnabled =
      Boolean(
        restoreStatus ===
          "rollback_required" &&
        rollbackStatus ===
          "dispatching" &&
        recoveryStale &&
        !rollbackAlreadyDispatched &&
        !destructiveProgressDetected &&
        row.rollback_recovery_status ===
          "github_run_not_found"
      );

    let githubCorrelation = {
      checked: false,
      configured: false,
      found: false,
      run_id:
        normalizePositiveInteger(
          row.rollback_github_run_id
        ) || null,
      status: null,
      conclusion: null,
      updated_at: null,
      error: null,
    };

    const shouldCheckGithubRun =
      Boolean(
        githubCorrelation.run_id
      ) &&
      (
        rollbackStatus ===
          "running" ||
        rollbackStatus ===
          "failed"
      );

    if (shouldCheckGithubRun) {
      const githubLookup =
        await getGitHubRollbackRunById(
          env,
          githubCorrelation.run_id
        );

      githubCorrelation = {
        ...githubCorrelation,
        checked: true,
        configured:
          githubLookup.configured,
        found:
          githubLookup.found,
        error:
          githubLookup.error,
      };

      if (
        githubLookup.found &&
        githubLookup.run
      ) {
        const runStatus =
          githubLookup.run.status
            ? String(
                githubLookup.run.status
              )
            : null;

        const runConclusion =
          githubLookup.run.conclusion
            ? String(
                githubLookup.run.conclusion
              )
            : null;

        githubCorrelation.status =
          runStatus;

        githubCorrelation.conclusion =
          runConclusion;

        githubCorrelation.updated_at =
          githubLookup.run.updated_at
            ? String(
                githubLookup.run.updated_at
              )
            : null;

        const githubActive =
          [
            "queued",
            "waiting",
            "pending",
            "requested",
            "in_progress",
          ].includes(
            runStatus
          );

        if (
          rollbackStatus ===
            "running"
        ) {
          if (
            githubActive &&
            recoveryStale
          ) {
            recoveryClassification =
              "running_stale_github_active";
            manualReviewRequired =
              false;
          } else if (
            runStatus ===
              "completed"
          ) {
            recoveryClassification =
              runConclusion ===
                "success"
                ? "running_but_github_completed_success"
                : "running_but_github_completed_failure";
            manualReviewRequired =
              true;
          }
        } else if (
          rollbackStatus ===
            "failed"
        ) {
          if (githubActive) {
            recoveryClassification =
              "failed_but_github_still_active";
          } else if (
            runStatus ===
              "completed"
          ) {
            recoveryClassification =
              runConclusion ===
                "success"
                ? "failed_but_github_completed_success"
                : "failed_github_completed_failure";
          }

          manualReviewRequired =
            true;
        }
      } else if (
        githubCorrelation.checked &&
        githubCorrelation.configured &&
        !githubCorrelation.found &&
        !githubCorrelation.error
      ) {
        recoveryClassification =
          rollbackStatus ===
            "running"
            ? "running_github_run_not_found"
            : "failed_github_run_not_found";
        manualReviewRequired =
          true;
      } else if (
        githubCorrelation.error
      ) {
        recoveryClassification =
          rollbackStatus ===
            "running"
            ? (
                recoveryStale
                  ? "running_stale_github_lookup_error"
                  : "running_github_lookup_error"
              )
            : "failed_github_lookup_error";

        if (
          rollbackStatus ===
            "failed" ||
          recoveryStale
        ) {
          manualReviewRequired =
            true;
        }
      }
    }

    const githubCompleted =
      Boolean(
        githubCorrelation.checked &&
        githubCorrelation.configured &&
        githubCorrelation.found &&
        githubCorrelation.status ===
          "completed"
      );

    const githubCompletedSuccess =
      Boolean(
        githubCompleted &&
        githubCorrelation.conclusion ===
          "success"
      );

    const githubCompletedFailure =
      Boolean(
        githubCompleted &&
        githubCorrelation.conclusion &&
        githubCorrelation.conclusion !==
          "success"
      );

    const noRollbackStageStarted =
      !mainRollbackStatus &&
      !piiRollbackStatus &&
      !rollbackSchemaStatus &&
      !rollbackVerifyStatus &&
      !destructiveProgressDetected;

    const manualReconcilePossible =
      Boolean(
        (
          rollbackStatus ===
            "running" ||
          rollbackStatus ===
            "failed"
        ) &&
        githubCompleted
      );

    const safeControlResetPossible =
      Boolean(
        (
          rollbackStatus ===
            "running" ||
          rollbackStatus ===
            "failed"
        ) &&
        githubCompletedFailure &&
        noRollbackStageStarted
      );

    const safeControlResetRecorded =
      String(
        row.rollback_recovery_action ||
        ""
      ) === "safe_control_reset";

    const retryAuthorizedAt =
      row.rollback_retry_authorized_at
        ? String(
            row.rollback_retry_authorized_at
          )
        : null;

    const retryAuthorizationExpiresAt =
      row.rollback_retry_authorization_expires_at
        ? String(
            row.rollback_retry_authorization_expires_at
          )
        : null;

    const retryAttempt =
      Number.isFinite(
        Number(
          row.rollback_retry_attempt
        )
      )
        ? Number(
            row.rollback_retry_attempt
          )
        : 0;

    const retryAuthorizationExpiresMs =
      retryAuthorizationExpiresAt
        ? Date.parse(
            retryAuthorizationExpiresAt
          )
        : NaN;

    const retryAuthorizationActive =
      Boolean(
        safeControlResetRecorded &&
        retryAuthorizedAt &&
        retryAuthorizationExpiresAt &&
        Number.isFinite(
          retryAuthorizationExpiresMs
        ) &&
        retryAuthorizationExpiresMs >
          Date.now() &&
        retryAttempt === 0
      );

    const retryAuthorizationExpired =
      Boolean(
        retryAuthorizedAt &&
        retryAuthorizationExpiresAt &&
        Number.isFinite(
          retryAuthorizationExpiresMs
        ) &&
        retryAuthorizationExpiresMs <=
          Date.now()
      );

    const retryConsumedAt =
      row.rollback_retry_consumed_at
        ? String(
            row.rollback_retry_consumed_at
          )
        : null;

    const retryDispatchRequestedAt =
      row.rollback_retry_dispatch_requested_at
        ? String(
            row.rollback_retry_dispatch_requested_at
          )
        : null;

    const retryDispatchEnabled =
      Boolean(
        retryAuthorizationActive &&
        !retryConsumedAt &&
        retryAttempt === 0 &&
        rollbackStatus ===
          "required" &&
        safeControlResetRecorded &&
        !destructiveProgressDetected
      );

    const retryProhibited =
      Boolean(
        rollbackStatus ===
          "running" ||
        rollbackStatus ===
          "failed" ||
        destructiveProgressDetected ||
        githubCompletedSuccess ||
        (
          safeControlResetRecorded &&
          !retryAuthorizationActive
        ) ||
        retryAttempt >= 1 ||
        Boolean(retryConsumedAt)
      );

    return {
      configured: true,
      available: true,
      error: null,
      restore_execution_id:
        restoreExecutionId,
      restore_status:
        restoreStatus,
      rollback_status:
        rollbackStatus,
      rollback_required:
        rollbackRequired,
      rollback_action_enabled:
        Boolean(
          restoreExecutionId &&
          restoreStatus ===
            "rollback_required" &&
          rollbackStatus ===
            "required" &&
          bothPreviousAvailable &&
          !rollbackAlreadyDispatched &&
          !safeControlResetRecorded
        ),
      previous_bookmarks: {
        main_available:
          mainPreviousAvailable,
        pii_available:
          piiPreviousAvailable,
        both_available:
          bothPreviousAvailable,
      },
      rollback_github_run_id:
        row.rollback_github_run_id ||
        null,
      rollback_started_at:
        row.rollback_started_at ||
        null,
      rollback_completed_at:
        row.rollback_completed_at ||
        null,
      recovery: {
        classification:
          recoveryClassification,
        stale:
          recoveryStale,
        destructive_progress_detected:
          destructiveProgressDetected,
        manual_review_required:
          manualReviewRequired,
        reset_allowed:
          resetAllowed,
        retry_allowed:
          retryAllowed,
        age_minutes:
          ageMinutes,
        checked_at:
          recoveryCheckedAt,
        last_reconcile_status:
          row.rollback_recovery_status ||
          null,
        last_reconcile_checked_at:
          row.rollback_recovery_checked_at ||
          null,
        release_uncertain_enabled:
          releaseUncertainEnabled,
        last_recovery_action:
          row.rollback_recovery_action ||
          null,
        last_recovery_action_at:
          row.rollback_recovery_action_at ||
          null,
        last_recovery_action_by:
          normalizePositiveInteger(
            row.rollback_recovery_action_by
          ) || null,
        progress: {
          main:
            mainRollbackStatus,
          pii:
            piiRollbackStatus,
          schema:
            rollbackSchemaStatus,
          verify:
            rollbackVerifyStatus,
          stage:
            recoveryStage,
        },
        github:
          githubCorrelation,
        actions: {
          safe_control_reset_possible:
            safeControlResetPossible,
          manual_reconcile_possible:
            manualReconcilePossible,
          retry_prohibited:
            retryProhibited,
          retry_authorization: {
            authorized_at:
              retryAuthorizedAt,
            authorized_by:
              normalizePositiveInteger(
                row.rollback_retry_authorized_by
              ) || null,
            expires_at:
              retryAuthorizationExpiresAt,
            active:
              retryAuthorizationActive,
            expired:
              retryAuthorizationExpired,
            attempt:
              retryAttempt,
            previous_github_run_id:
              row.previous_rollback_github_run_id
                ? String(
                    row.previous_rollback_github_run_id
                  )
                : null,
            consumed_at:
              retryConsumedAt,
            dispatch_requested_at:
              retryDispatchRequestedAt,
            dispatch_enabled:
              retryDispatchEnabled,
          },
        },
      },
    };
  } catch (error) {
    App.logError(
      "restore_rollback_status_failed",
      error,
      {}
    );

    return {
      configured: true,
      available: false,
      error:
        "rollback_status_unavailable",
      restore_execution_id: null,
      restore_status: null,
      rollback_status: null,
      rollback_required: false,
      rollback_action_enabled: false,
      previous_bookmarks: {
        main_available: false,
        pii_available: false,
        both_available: false,
      },
      rollback_github_run_id: null,
      rollback_started_at: null,
      rollback_completed_at: null,
      recovery: {
        classification:
          "healthy",
        stale: false,
        destructive_progress_detected:
          false,
        manual_review_required:
          false,
        reset_allowed:
          false,
        retry_allowed:
          false,
        age_minutes: null,
        checked_at: null,
        last_reconcile_status: null,
        last_reconcile_checked_at: null,
        release_uncertain_enabled: false,
        last_recovery_action: null,
        last_recovery_action_at: null,
        last_recovery_action_by: null,
        progress: {
          main: null,
          pii: null,
          schema: null,
          verify: null,
          stage: "not_started",
        },
        github: {
          checked: false,
          configured: false,
          found: false,
          run_id: null,
          status: null,
          conclusion: null,
          updated_at: null,
          error: null,
        },
        actions: {
          safe_control_reset_possible:
            false,
          manual_reconcile_possible:
            false,
          retry_prohibited:
            false,
          retry_authorization: {
            authorized_at: null,
            authorized_by: null,
            expires_at: null,
            active: false,
            expired: false,
            attempt: 0,
            previous_github_run_id: null,
            consumed_at: null,
            dispatch_requested_at: null,
            dispatch_enabled: false,
          },
        },
      },
    };
  }
}


// =========================
// ROUTER
// =========================

// =========================
// PII ACCESS AUDIT
// Stage 2I-3B: infrastructure only.
// Routes are not connected to audit yet.
// =========================
class PiiAudit {
  static normalizePositiveInteger(
    value,
    { allowNull = false } = {}
  ) {
    if (
      allowNull &&
      (value === null || value === undefined)
    ) {
      return null;
    }

    const normalized = Number(value);

    if (
      !Number.isInteger(normalized) ||
      normalized <= 0
    ) {
      throw new Error(
        "invalid_pii_audit_integer"
      );
    }

    return normalized;
  }

  static normalizeFields(value) {
    const fields =
      Array.isArray(value)
        ? value
        : String(value || "")
            .split(",");

    const normalized =
      Array.from(
        new Set(
          fields
            .map(
              (field) =>
                String(field || "")
                  .trim()
            )
            .filter(Boolean)
        )
      );

    if (normalized.length === 0) {
      throw new Error(
        "missing_pii_audit_fields"
      );
    }

    return normalized.join(",");
  }

  static normalizeText(
    value,
    errorCode
  ) {
    const normalized =
      String(value || "").trim();

    if (!normalized) {
      throw new Error(errorCode);
    }

    return normalized;
  }

  static async record(
    {
      actorUserId,
      subjectUserId = null,
      action,
      endpoint,
      fields,
      subjectCount = null,
    },
    env
  ) {
    if (!env?.PII_DB) {
      throw new Error(
        "missing_pii_database"
      );
    }

    const normalizedActorUserId =
      this.normalizePositiveInteger(
        actorUserId
      );

    const normalizedSubjectUserId =
      this.normalizePositiveInteger(
        subjectUserId,
        {
          allowNull: true,
        }
      );

    const normalizedAction =
      this.normalizeText(
        action,
        "missing_pii_audit_action"
      );

    const normalizedEndpoint =
      this.normalizeText(
        endpoint,
        "missing_pii_audit_endpoint"
      );

    const normalizedFields =
      this.normalizeFields(fields);

    let normalizedSubjectCount = null;

    if (
      subjectCount !== null &&
      subjectCount !== undefined
    ) {
      normalizedSubjectCount =
        Number(subjectCount);

      if (
        !Number.isInteger(
          normalizedSubjectCount
        ) ||
        normalizedSubjectCount < 0
      ) {
        throw new Error(
          "invalid_pii_audit_subject_count"
        );
      }
    }

    const result =
      await env.PII_DB.prepare(`
        INSERT INTO pii_access_audit (
          actor_user_id,
          subject_user_id,
          action,
          endpoint,
          fields,
          subject_count
        )
        VALUES (?, ?, ?, ?, ?, ?)
      `)
        .bind(
          normalizedActorUserId,
          normalizedSubjectUserId,
          normalizedAction,
          normalizedEndpoint,
          normalizedFields,
          normalizedSubjectCount
        )
        .run();

    return {
      ok: true,
      audit_id:
        result?.meta?.last_row_id ??
        null,
    };
  }
}


// =========================
// SECURITY AUDIT LOG
// Stage 2I-SR11:
// Main-D1 audit trail for authentication and critical state changes.
// Never store passwords, JWTs, raw IP addresses, PII, announcement text,
// meter serial numbers, source notes, or other free-form sensitive content.
// =========================
class SecurityAudit {
  static FORBIDDEN_DETAIL_KEY =
    /(password|token|secret|email|phone|first_name|last_name|personal_code|ip|endpoint|content|title|serial|source_note|reason)/i;

  static normalizeText(
    value,
    {
      allowNull = true,
      maxLength = 160,
    } = {}
  ) {
    if (
      value === null ||
      value === undefined ||
      value === ""
    ) {
      if (allowNull) {
        return null;
      }

      throw new Error(
        "missing_security_audit_text"
      );
    }

    const normalized =
      String(value).trim();

    if (
      !normalized ||
      normalized.length >
        maxLength
    ) {
      throw new Error(
        "invalid_security_audit_text"
      );
    }

    return normalized;
  }

  static sanitizeDetails(
    details
  ) {
    if (
      details === null ||
      details === undefined
    ) {
      return null;
    }

    const walk = (
      value,
      depth = 0
    ) => {
      if (depth > 4) {
        throw new Error(
          "security_audit_details_too_deep"
        );
      }

      if (
        value === null ||
        typeof value ===
          "boolean" ||
        typeof value ===
          "string" ||
        typeof value ===
          "number"
      ) {
        return value;
      }

      if (Array.isArray(value)) {
        if (value.length > 64) {
          throw new Error(
            "security_audit_details_too_large"
          );
        }

        return value.map(
          (item) =>
            walk(
              item,
              depth + 1
            )
        );
      }

      if (
        typeof value === "object"
      ) {
        const result = {};

        for (
          const [
            key,
            item,
          ] of Object.entries(
            value
          )
        ) {
          if (
            this.FORBIDDEN_DETAIL_KEY
              .test(key)
          ) {
            throw new Error(
              "forbidden_security_audit_detail"
            );
          }

          result[key] =
            walk(
              item,
              depth + 1
            );
        }

        return result;
      }

      throw new Error(
        "invalid_security_audit_detail"
      );
    };

    const serialized =
      JSON.stringify(
        walk(details)
      );

    if (
      serialized.length > 2000
    ) {
      throw new Error(
        "security_audit_details_too_large"
      );
    }

    return serialized;
  }

  static async record(
    ctx,
    {
      actorUserId = null,
      action,
      targetType = null,
      targetId = null,
      result = "success",
      details = null,
    }
  ) {
    const normalizedActorUserId =
      actorUserId === null ||
      actorUserId === undefined
        ? null
        : normalizePositiveInteger(
            actorUserId
          );

    if (
      actorUserId !== null &&
      actorUserId !== undefined &&
      !normalizedActorUserId
    ) {
      throw new Error(
        "invalid_security_audit_actor"
      );
    }

    const normalizedAction =
      this.normalizeText(
        action,
        {
          allowNull: false,
          maxLength: 120,
        }
      );

    const normalizedTargetType =
      this.normalizeText(
        targetType,
        {
          allowNull: true,
          maxLength: 80,
        }
      );

    const normalizedTargetId =
      this.normalizeText(
        targetId,
        {
          allowNull: true,
          maxLength: 128,
        }
      );

    const normalizedResult =
      this.normalizeText(
        result,
        {
          allowNull: false,
          maxLength: 40,
        }
      );

    const endpoint =
      this.normalizeText(
        ctx?.url?.pathname,
        {
          allowNull: true,
          maxLength: 240,
        }
      );

    const requestId =
      App.requestId(
        ctx?.request
      );

    const resultRow =
      await ctx.env.DB.prepare(`
        INSERT INTO security_audit_log (
          actor_user_id,
          action,
          target_type,
          target_id,
          endpoint,
          result,
          request_id,
          details
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
        .bind(
          normalizedActorUserId,
          normalizedAction,
          normalizedTargetType,
          normalizedTargetId,
          endpoint,
          normalizedResult,
          requestId,
          this.sanitizeDetails(
            details
          )
        )
        .run();

    return {
      ok: true,
      audit_id:
        resultRow?.meta
          ?.last_row_id ??
        null,
    };
  }

  static async recordSafe(
    ctx,
    entry
  ) {
    try {
      return await this.record(
        ctx,
        entry
      );
    } catch (error) {
      App.logError(
        "security_audit_write_error",
        error,
        {
          action:
            String(
              entry?.action || ""
            ).slice(0, 120),
          request_id:
            App.requestId(
              ctx?.request
            ),
        }
      );

      return {
        ok: false
      };
    }
  }
}


// =========================
// SECURITY / DATA RETENTION HOUSEKEEPING
// Stage 2I-SR12
//
// Retention policy:
// - security_rate_limits: 7 days
// - expired/revoked auth_sessions: 30 days
// - push_deliveries: 180 days
// - inactive push_subscriptions: 180 days, only when no delivery rows remain
// - security_audit_log: 730 days
// - pii_access_audit: 730 days
//
// No cleanup is performed from user-facing HTTP requests.
// =========================
class SecurityHousekeeping {
  static async runStep(
    name,
    operation
  ) {
    try {
      const result =
        await operation();

      return {
        name,
        ok: true,
        changes:
          Number(
            result?.meta?.changes ||
            0
          ),
      };
    } catch (error) {
      App.logError(
        "retention_cleanup_error",
        error,
        {
          cleanup_step:
            String(name).slice(
              0,
              80
            ),
        }
      );

      return {
        name,
        ok: false,
        changes: 0,
      };
    }
  }

  static async run(env) {
    const results = [];

    // Short-lived abuse-protection artifacts use Unix epoch seconds.
    results.push(
      await this.runStep(
        "security_rate_limits",
        () =>
          env.DB.prepare(`
            DELETE FROM security_rate_limits
            WHERE updated_at <
              CAST(
                strftime(
                  '%s',
                  'now',
                  '-7 days'
                )
                AS INTEGER
              )
          `).run()
      )
    );

    // Keep expired/revoked server-side sessions for 30 days
    // for short-term operational troubleshooting, then remove them.
    results.push(
      await this.runStep(
        "auth_sessions",
        () =>
          env.DB.prepare(`
            DELETE FROM auth_sessions
            WHERE
              (
                revoked_at IS NOT NULL
                AND datetime(revoked_at) <
                  datetime(
                    'now',
                    '-30 days'
                  )
              )
              OR
              (
                datetime(expires_at) <
                  datetime(
                    'now',
                    '-30 days'
                  )
              )
          `).run()
      )
    );

    // Delivery history must be removed before stale subscriptions
    // because push_deliveries has a NO ACTION FK to push_subscriptions.
    results.push(
      await this.runStep(
        "push_deliveries",
        () =>
          env.DB.prepare(`
            DELETE FROM push_deliveries
            WHERE datetime(created_at) <
              datetime(
                'now',
                '-180 days'
              )
          `).run()
      )
    );

    // Remove only inactive subscriptions that are old enough and
    // no longer referenced by any remaining delivery history.
    results.push(
      await this.runStep(
        "push_subscriptions",
        () =>
          env.DB.prepare(`
            DELETE FROM push_subscriptions
            WHERE is_active = 0
              AND datetime(updated_at) <
                datetime(
                  'now',
                  '-180 days'
                )
              AND NOT EXISTS (
                SELECT 1
                FROM push_deliveries pd
                WHERE
                  pd.subscription_id =
                    push_subscriptions.id
              )
          `).run()
      )
    );

    // Security/admin audit trail: 24 months (730 days).
    results.push(
      await this.runStep(
        "security_audit_log",
        () =>
          env.DB.prepare(`
            DELETE FROM security_audit_log
            WHERE datetime(created_at) <
              datetime(
                'now',
                '-730 days'
              )
          `).run()
      )
    );

    // PII access audit is kept separately in PII_DB,
    // with the same 24-month retention period.
    if (env.PII_DB) {
      results.push(
        await this.runStep(
          "pii_access_audit",
          () =>
            env.PII_DB.prepare(`
              DELETE FROM pii_access_audit
              WHERE datetime(created_at) <
                datetime(
                  'now',
                  '-730 days'
                )
            `).run()
        )
      );
    }

    return {
      ok:
        results.every(
          (item) => item.ok
        ),
      results,
    };
  }
}

class Router {
  static routes = [];

  static register(method, path, handler, guards = []) {
    this.routes.push({ method, path, handler, guards });
  }

  static async match(ctx) {
    const { request, url } = ctx;

    for (const r of this.routes) {
      if (r.method !== request.method) continue;
      if (r.path !== url.pathname) continue;

      // guards
    for (const g of r.guards) {

      const ok = await g(ctx);

      if (!ok) {

        return {
          handler: async () => ({
            error: "forbidden"
          })
        };

      }
    }

      return r;
    }

    return null;
  }
}

// =========================
// AUTH MIDDLEWARE
// Stage 2I-SR2:
// - strict Bearer parsing
// - JWT signature + lifetime validation
// - live user status and role revalidation from Main D1
// =========================
const Auth = {
  async user(ctx) {
    const authHeader =
      String(
        ctx.request.headers.get(
          "Authorization"
        ) || ""
      ).trim();

    const match =
      authHeader.match(
        /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/
      );

    if (!match) {
      return null;
    }

    const token = match[1];

    const tokenPayload =
      await verifyJWT(
        token,
        ctx.env.JWT_SECRET
      );

    if (!tokenPayload) {
      return null;
    }

    const userId =
      Number(
        tokenPayload.user_id
      );

    if (
      !Number.isInteger(userId) ||
      userId <= 0
    ) {
      return null;
    }

    const sessionId =
      String(
        tokenPayload.session_id || ""
      ).trim();

    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        sessionId
      )
    ) {
      return null;
    }

    const session =
      await ctx.env.DB.prepare(`
        SELECT
          session_id,
          user_id,
          expires_at,
          revoked_at
        FROM auth_sessions
        WHERE session_id = ?
          AND user_id = ?
        LIMIT 1
      `)
        .bind(
          sessionId,
          userId
        )
        .first();

    if (
      !session ||
      session.revoked_at ||
      !session.expires_at ||
      Date.parse(
        session.expires_at
      ) <= Date.now()
    ) {
      return null;
    }

    const user =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          nick,
          is_active
        FROM users
        WHERE id = ?
        LIMIT 1
      `)
        .bind(userId)
        .first();

    if (
      !user ||
      Number(user.is_active) !== 1
    ) {
      return null;
    }

    const rolesResult =
      await ctx.env.DB.prepare(`
        SELECT r.name
        FROM roles r
        JOIN user_roles ur
          ON ur.role_id = r.id
        WHERE ur.user_id = ?
        ORDER BY r.name
      `)
        .bind(userId)
        .all();

    return {
      user_id:
        Number(user.id),
      nick:
        user.nick || null,
      roles:
        (rolesResult.results || [])
          .map(
            (row) =>
              String(
                row.name || ""
              ).trim()
          )
          .filter(Boolean),
      iat:
        tokenPayload.iat,
      exp:
        tokenPayload.exp,
      session_id:
        sessionId,
    };
  },

  async requireUser(ctx) {
    const u = await Auth.user(ctx);
    return u || null;
  },

  isFullAdmin(user) {
    return Boolean(
      user?.roles?.includes(
        "admin"
      )
    );
  },

  isBoardReadOnly(user) {
    return Boolean(
      user?.roles?.includes(
        "board_member"
      ) &&
      !user?.roles?.includes(
        "admin"
      )
    );
  },

  async requireAdminReader(ctx) {
    const u = await Auth.user(ctx);

    if (!u) {
      return null;
    }

    if (
      !u.roles?.includes(
        "admin"
      ) &&
      !u.roles?.includes(
        "board_member"
      )
    ) {
      return null;
    }

    return u;
  },

  async requireAdmin(ctx) {
    const u = await Auth.user(ctx);

    if (!u) {
      return null;
    }

    if (
      !Auth.isFullAdmin(
        u
      )
    ) {
      return null;
    }

    return u;
  },
};

// =========================
// TEST FINDINGS REGISTER
// PR-6K.1C
//
// Shared backend contract only.
//
// IMPORTANT:
// - no route is registered in this block;
// - every future Findings endpoint must call isTestEnvironment();
// - author identity always comes from Auth.user()/requireUser();
// - findings metadata is stored only in OPS_DB;
// - screenshots use only FINDING_SCREENSHOTS;
// - no PROD or DEMO fallback is permitted.
// =========================

const TEST_FINDING_TYPES =
  new Set([
    "bug",
    "usability_ux",
    "text_translation",
    "documentation",
    "suggestion",
  ]);

const TEST_FINDING_STATUSES =
  new Set([
    "NEW",
    "NEEDS_INFO",
    "HOLD",
    "APPROVED",
    "IN_PROGRESS",
    "READY_FOR_RETEST",
    "VERIFIED",
    "CLOSED",
  ]);

const TEST_FINDING_LANGUAGES =
  new Set([
    "lv",
    "en",
    "ru",
  ]);

const TEST_FINDING_MODES =
  new Set([
    "resident",
    "admin",
  ]);

const TEST_FINDING_RETEST_OUTCOMES =
  new Set([
    "PASS",
    "FAIL",
  ]);

const TEST_FINDING_CLOSE_REASON_CODES =
  new Set([
    "duplicate",
    "expected_behaviour",
    "not_reproduced",
    "test_data_issue",
    "documentation_issue",
    "wont_fix",
  ]);

const TEST_FINDING_EVENT_TYPES =
  new Set([
    "created",
    "info_added",
    "info_requested",
    "status_changed",
    "retest_assigned",
    "retest_pass",
    "retest_fail",
    "implementation_updated",
  ]);

const TEST_FINDING_ADMIN_TRANSITIONS =
  Object.freeze({
    NEW: new Set([
      "NEEDS_INFO",
      "HOLD",
      "APPROVED",
      "CLOSED",
    ]),

    NEEDS_INFO: new Set([
      "NEW",
      "HOLD",
      "APPROVED",
      "CLOSED",
    ]),

    HOLD: new Set([
      "NEW",
      "NEEDS_INFO",
      "APPROVED",
      "IN_PROGRESS",
      "READY_FOR_RETEST",
      "CLOSED",
    ]),

    APPROVED: new Set([
      "IN_PROGRESS",
      "HOLD",
      "CLOSED",
    ]),

    IN_PROGRESS: new Set([
      "READY_FOR_RETEST",
      "HOLD",
      "CLOSED",
    ]),

    READY_FOR_RETEST: new Set([
      "VERIFIED",
      "HOLD",
      "CLOSED",
    ]),

    VERIFIED: new Set(),

    CLOSED: new Set(),
  });

const TEST_FINDING_SCREENSHOT_MAX_SIZE_BYTES =
  5 * 1024 * 1024;

const TEST_FINDING_SCREENSHOT_MIME_TYPES =
  new Set([
    "image/png",
    "image/jpeg",
    "image/webp",
  ]);

const TEST_FINDING_SCREENSHOT_EXTENSIONS =
  Object.freeze({
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
  });

class TestFindings {

  static environment(
    ctxOrEnv
  ) {

    const env =
      ctxOrEnv?.env ||
      ctxOrEnv ||
      {};

    return String(
      env?.MVX_ENVIRONMENT ||
      ""
    )
      .trim()
      .toLowerCase();
  }

  static isTestEnvironment(
    ctxOrEnv
  ) {

    return (
      this.environment(
        ctxOrEnv
      ) === "test"
    );
  }

  static hasOpsDatabase(
    env
  ) {

    return Boolean(
      env?.OPS_DB &&
      typeof env.OPS_DB.prepare ===
        "function"
    );
  }

  static hasScreenshotStorage(
    env
  ) {

    return Boolean(
      env?.FINDING_SCREENSHOTS &&
      typeof env
        .FINDING_SCREENSHOTS
        .put === "function" &&
      typeof env
        .FINDING_SCREENSHOTS
        .get === "function" &&
      typeof env
        .FINDING_SCREENSHOTS
        .delete === "function"
    );
  }

  static normalizePositiveInteger(
    value
  ) {

    const normalized =
      Number(value);

    return (
      Number.isInteger(
        normalized
      ) &&
      normalized > 0
    )
      ? normalized
      : null;
  }

  static normalizeText(
    value,
    {
      required = false,
      maxLength = 4000,
    } = {}
  ) {

    if (
      value === null ||
      value === undefined
    ) {

      return required
        ? null
        : null;
    }

    const normalized =
      String(value).trim();

    if (!normalized) {
      return required
        ? null
        : null;
    }

    if (
      normalized.length >
      maxLength
    ) {
      return null;
    }

    return normalized;
  }

  static normalizeBooleanFlag(
    value
  ) {

    if (
      value === true ||
      value === 1 ||
      value === "1" ||
      value === "true"
    ) {
      return 1;
    }

    if (
      value === false ||
      value === 0 ||
      value === "0" ||
      value === "false"
    ) {
      return 0;
    }

    return null;
  }

  static normalizeFindingType(
    value
  ) {

    const normalized =
      String(value || "")
        .trim()
        .toLowerCase();

    return TEST_FINDING_TYPES
      .has(normalized)
        ? normalized
        : null;
  }

  static normalizeStatus(
    value
  ) {

    const normalized =
      String(value || "")
        .trim()
        .toUpperCase();

    return TEST_FINDING_STATUSES
      .has(normalized)
        ? normalized
        : null;
  }

  static normalizeLanguage(
    value
  ) {

    const normalized =
      String(value || "")
        .trim()
        .toLowerCase();

    return TEST_FINDING_LANGUAGES
      .has(normalized)
        ? normalized
        : null;
  }

  static normalizeMode(
    value
  ) {

    const normalized =
      String(value || "")
        .trim()
        .toLowerCase();

    return TEST_FINDING_MODES
      .has(normalized)
        ? normalized
        : null;
  }

  static normalizeRetestOutcome(
    value
  ) {

    const normalized =
      String(value || "")
        .trim()
        .toUpperCase();

    return TEST_FINDING_RETEST_OUTCOMES
      .has(normalized)
        ? normalized
        : null;
  }

  static normalizeGithubIssueUrl(
    value
  ) {

    const normalized =
      String(
        value ||
        ""
      ).trim();

    if (
      !normalized ||
      normalized.length >
        1000
    ) {
      return null;
    }

    try {

      const parsed =
        new URL(
          normalized
        );

      const hostname =
        parsed.hostname
          .toLowerCase();

      if (
        parsed.protocol !==
          "https:" ||
        (
          hostname !==
            "github.com" &&
          hostname !==
            "www.github.com"
        ) ||
        parsed.search ||
        parsed.hash
      ) {
        return null;
      }

      const pathname =
        parsed.pathname
          .replace(
            /\/+$/,
            ""
          );

      if (
        !/^\/[^/]+\/[^/]+\/issues\/[1-9][0-9]*$/
          .test(
            pathname
          )
      ) {
        return null;
      }

      return (
        "https://github.com" +
        pathname
      );

    } catch {

      return null;
    }
  }

  static normalizeImplementationRef(
    value
  ) {

    const normalized =
      String(
        value ||
        ""
      ).trim();

    if (
      !normalized ||
      normalized.length >
        1000
    ) {
      return null;
    }

    return normalized;
  }

  static normalizeCloseReasonCode(
    value
  ) {

    const normalized =
      String(value || "")
        .trim()
        .toLowerCase();

    return TEST_FINDING_CLOSE_REASON_CODES
      .has(normalized)
        ? normalized
        : null;
  }

  static normalizeEventType(
    value
  ) {

    const normalized =
      String(value || "")
        .trim()
        .toLowerCase();

    return TEST_FINDING_EVENT_TYPES
      .has(normalized)
        ? normalized
        : null;
  }

  static canUseMode(
    user,
    mode
  ) {

    const normalizedMode =
      this.normalizeMode(
        mode
      );

    if (!normalizedMode) {
      return false;
    }

    const roles =
      this.normalizeRoles(
        user?.roles
      );

    if (
      normalizedMode ===
        "admin"
    ) {
      return roles.includes(
        "admin"
      );
    }

    return (
      roles.includes(
        "resident"
      ) ||
      roles.includes(
        "owner"
      )
    );
  }

  static normalizeRoles(
    roles
  ) {

    if (!Array.isArray(roles)) {
      return [];
    }

    return Array.from(
      new Set(
        roles
          .map(
            (role) =>
              String(
                role || ""
              ).trim()
          )
          .filter(Boolean)
      )
    ).sort();
  }

  static rolesJson(
    user
  ) {

    return JSON.stringify(
      this.normalizeRoles(
        user?.roles
      )
    );
  }

  static parseRolesJson(
    value
  ) {

    try {

      const parsed =
        JSON.parse(
          String(
            value || "[]"
          )
        );

      return this.normalizeRoles(
        parsed
      );

    } catch {

      return [];
    }
  }

  static displayId(
    findingId
  ) {

    const id =
      this.normalizePositiveInteger(
        findingId
      );

    if (!id) {
      return null;
    }

    return (
      "MVX-F-" +
      String(id)
        .padStart(
          4,
          "0"
        )
    );
  }

  static isOwner(
    finding,
    user
  ) {

    const findingUserId =
      this.normalizePositiveInteger(
        finding?.author_user_id
      );

    const currentUserId =
      this.normalizePositiveInteger(
        user?.user_id
      );

    if (
      !findingUserId ||
      !currentUserId ||
      findingUserId !==
        currentUserId
    ) {
      return false;
    }

    const findingNick =
      String(
        finding?.author_nick ||
        ""
      ).trim();

    const currentNick =
      String(
        user?.nick ||
        ""
      ).trim();

    return Boolean(
      findingNick &&
      currentNick &&
      findingNick ===
        currentNick
    );
  }

  static canAdminTransition(
    fromStatus,
    toStatus
  ) {

    const from =
      this.normalizeStatus(
        fromStatus
      );

    const to =
      this.normalizeStatus(
        toStatus
      );

    if (
      !from ||
      !to ||
      from === to
    ) {
      return false;
    }

    return Boolean(
      TEST_FINDING_ADMIN_TRANSITIONS[
        from
      ]?.has(to)
    );
  }

  static canRetestFailReturn(
    fromStatus
  ) {

    return (
      this.normalizeStatus(
        fromStatus
      ) ===
        "READY_FOR_RETEST"
    );
  }

  static requiresReason(
    status
  ) {

    const normalized =
      this.normalizeStatus(
        status
      );

    return (
      normalized === "HOLD" ||
      normalized === "CLOSED"
    );
  }

  static screenshotExtension(
    mimeType
  ) {

    const normalized =
      String(
        mimeType ||
        ""
      )
        .trim()
        .toLowerCase();

    return (
      TEST_FINDING_SCREENSHOT_EXTENSIONS[
        normalized
      ] ||
      null
    );
  }

  static isAllowedScreenshot(
    {
      mimeType,
      sizeBytes,
    } = {}
  ) {

    const normalizedMime =
      String(
        mimeType ||
        ""
      )
        .trim()
        .toLowerCase();

    const normalizedSize =
      Number(sizeBytes);

    return Boolean(
      TEST_FINDING_SCREENSHOT_MIME_TYPES
        .has(normalizedMime) &&
      Number.isInteger(
        normalizedSize
      ) &&
      normalizedSize > 0 &&
      normalizedSize <=
        TEST_FINDING_SCREENSHOT_MAX_SIZE_BYTES
    );
  }

  static matchesScreenshotSignature(
    bytes,
    mimeType
  ) {

    const data =
      bytes instanceof Uint8Array
        ? bytes
        : new Uint8Array(
            bytes ||
            new ArrayBuffer(0)
          );

    const normalizedMime =
      String(
        mimeType ||
        ""
      )
        .trim()
        .toLowerCase();

    if (
      normalizedMime ===
        "image/png"
    ) {

      const signature = [
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a,
      ];

      return (
        data.length >=
          signature.length &&
        signature.every(
          (
            value,
            index
          ) =>
            data[index] ===
              value
        )
      );
    }

    if (
      normalizedMime ===
        "image/jpeg"
    ) {

      return (
        data.length >= 3 &&
        data[0] === 0xff &&
        data[1] === 0xd8 &&
        data[2] === 0xff
      );
    }

    if (
      normalizedMime ===
        "image/webp"
    ) {

      return (
        data.length >= 12 &&

        data[0] === 0x52 &&
        data[1] === 0x49 &&
        data[2] === 0x46 &&
        data[3] === 0x46 &&

        data[8] === 0x57 &&
        data[9] === 0x45 &&
        data[10] === 0x42 &&
        data[11] === 0x50
      );
    }

    return false;
  }

  static screenshotObjectKey(
    {
      findingId,
      mimeType,
    } = {}
  ) {

    const normalizedFindingId =
      this.normalizePositiveInteger(
        findingId
      );

    const extension =
      this.screenshotExtension(
        mimeType
      );

    if (
      !normalizedFindingId ||
      !extension
    ) {
      return null;
    }

    return (
      "findings/" +
      normalizedFindingId +
      "/" +
      crypto.randomUUID() +
      extension
    );
  }

  static screenshotDownloadName(
    findingId,
    mimeType
  ) {

    const normalizedFindingId =
      this.normalizePositiveInteger(
        findingId
      );

    const extension =
      this.screenshotExtension(
        mimeType
      );

    if (
      !normalizedFindingId ||
      !extension
    ) {
      return "finding-screenshot";
    }

    return (
      this.displayId(
        normalizedFindingId
      ) +
      "-screenshot" +
      extension
    );
  }

  static nowIso() {

    return new Date()
      .toISOString();
  }

  static async insertEvent(
    {
      env,
      findingId,
      actor,
      eventType,
      fromStatus = null,
      toStatus = null,
      reasonCode = null,
      comment = null,
    }
  ) {

    if (
      !this.hasOpsDatabase(
        env
      )
    ) {
      return {
        ok: false,
        error:
          "findings_storage_unavailable",
      };
    }

    const normalizedFindingId =
      this.normalizePositiveInteger(
        findingId
      );

    const actorUserId =
      this.normalizePositiveInteger(
        actor?.user_id
      );

    const actorNick =
      String(
        actor?.nick ||
        ""
      ).trim();

    const normalizedEventType =
      this.normalizeEventType(
        eventType
      );

    const normalizedFromStatus =
      fromStatus == null
        ? null
        : this.normalizeStatus(
            fromStatus
          );

    const normalizedToStatus =
      toStatus == null
        ? null
        : this.normalizeStatus(
            toStatus
          );

    if (
      !normalizedFindingId ||
      !actorUserId ||
      !actorNick ||
      !normalizedEventType
    ) {
      return {
        ok: false,
        error:
          "invalid_event_context",
      };
    }

    if (
      fromStatus != null &&
      !normalizedFromStatus
    ) {
      return {
        ok: false,
        error:
          "invalid_event_from_status",
      };
    }

    if (
      toStatus != null &&
      !normalizedToStatus
    ) {
      return {
        ok: false,
        error:
          "invalid_event_to_status",
      };
    }

    if (
      normalizedFromStatus &&
      normalizedToStatus &&
      normalizedFromStatus ===
        normalizedToStatus
    ) {
      return {
        ok: false,
        error:
          "invalid_same_status_event",
      };
    }

    const normalizedComment =
      comment == null
        ? null
        : String(
            comment
          ).trim() ||
          null;

    try {

      const result =
        await env.OPS_DB
          .prepare(`
            INSERT INTO test_finding_events (
              finding_id,
              actor_user_id,
              actor_nick,
              actor_roles_json,
              event_type,
              from_status,
              to_status,
              reason_code,
              comment,
              created_at
            )
            VALUES (
              ?,
              ?,
              ?,
              ?,
              ?,
              ?,
              ?,
              ?,
              ?,
              ?
            )
          `)
          .bind(
            normalizedFindingId,
            actorUserId,
            actorNick,
            this.rolesJson(
              actor
            ),
            normalizedEventType,
            normalizedFromStatus,
            normalizedToStatus,
            reasonCode,
            normalizedComment,
            this.nowIso()
          )
          .run();

      return {
        ok: true,
        id:
          this.normalizePositiveInteger(
            result
              ?.meta
              ?.last_row_id
          ),
      };

    } catch (error) {

      App.logError(
        "test_finding_event_insert_failed",
        error,
        {
          finding_id:
            normalizedFindingId,
          event_type:
            normalizedEventType,
        }
      );

      return {
        ok: false,
        error:
          "finding_event_insert_failed",
      };
    }
  }

  static async applyStatusChange(
    {
      env,
      finding,
      actor,
      toStatus,
      eventType =
        "status_changed",
      reasonCode = null,
      reasonText = null,
      comment = null,
    }
  ) {

    if (
      !this.hasOpsDatabase(
        env
      )
    ) {
      return {
        ok: false,
        error:
          "findings_storage_unavailable",
      };
    }

    const findingId =
      this.normalizePositiveInteger(
        finding?.id
      );

    const fromStatus =
      this.normalizeStatus(
        finding?.status
      );

    const normalizedToStatus =
      this.normalizeStatus(
        toStatus
      );

    const normalizedEventType =
      this.normalizeEventType(
        eventType
      );

    const actorUserId =
      this.normalizePositiveInteger(
        actor?.user_id
      );

    const actorNick =
      String(
        actor?.nick ||
        ""
      ).trim();

    if (
      !findingId ||
      !fromStatus ||
      !normalizedToStatus ||
      !normalizedEventType ||
      !actorUserId ||
      !actorNick
    ) {
      return {
        ok: false,
        error:
          "invalid_status_change_context",
      };
    }

    const actorRolesJson =
      this.rolesJson(
        actor
      );

    const normalizedReasonText =
      reasonText == null
        ? null
        : String(
            reasonText
          ).trim() ||
          null;

    const normalizedComment =
      comment == null
        ? null
        : String(
            comment
          ).trim() ||
          null;

    let eventComment =
      normalizedComment;

    if (
      normalizedReasonText &&
      !normalizedComment
    ) {
      eventComment =
        normalizedReasonText;

    } else if (
      normalizedReasonText &&
      normalizedComment &&
      normalizedReasonText !==
        normalizedComment
    ) {
      eventComment =
        normalizedReasonText +
        "\n\n" +
        normalizedComment;
    }

    const nowIso =
      this.nowIso();

    const previousReasonCode =
      finding
        ?.status_reason_code ||
      null;

    const previousReasonText =
      finding
        ?.status_reason_text ||
      null;

    const previousUpdatedAt =
      finding
        ?.updated_at ||
      nowIso;

    const updateResult =
      await env.OPS_DB
        .prepare(`
          UPDATE test_findings
          SET
            status = ?,
            status_reason_code = ?,
            status_reason_text = ?,
            updated_at = ?
          WHERE id = ?
            AND status = ?
        `)
        .bind(
          normalizedToStatus,
          reasonCode,
          reasonText,
          nowIso,
          findingId,
          fromStatus
        )
        .run();

    const changedRows =
      Number(
        updateResult
          ?.meta
          ?.changes ||
        0
      );

    if (changedRows !== 1) {
      return {
        ok: false,
        error:
          "finding_state_changed",
      };
    }

    try {

      await env.OPS_DB
        .prepare(`
          INSERT INTO test_finding_events (
            finding_id,
            actor_user_id,
            actor_nick,
            actor_roles_json,
            event_type,
            from_status,
            to_status,
            reason_code,
            comment,
            created_at
          )
          VALUES (
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?
          )
        `)
        .bind(
          findingId,
          actorUserId,
          actorNick,
          actorRolesJson,
          normalizedEventType,
          fromStatus,
          normalizedToStatus,
          reasonCode,
          eventComment,
          nowIso
        )
        .run();

    } catch (eventError) {

      let rollbackSucceeded =
        false;

      try {

        const rollbackResult =
          await env.OPS_DB
            .prepare(`
              UPDATE test_findings
              SET
                status = ?,
                status_reason_code = ?,
                status_reason_text = ?,
                updated_at = ?
              WHERE id = ?
                AND status = ?
            `)
            .bind(
              fromStatus,
              previousReasonCode,
              previousReasonText,
              previousUpdatedAt,
              findingId,
              normalizedToStatus
            )
            .run();

        rollbackSucceeded =
          Number(
            rollbackResult
              ?.meta
              ?.changes ||
            0
          ) === 1;

      } catch (rollbackError) {

        App.logError(
          "test_finding_status_rollback_failed",
          rollbackError,
          {
            finding_id:
              findingId,
            from_status:
              fromStatus,
            attempted_status:
              normalizedToStatus,
          }
        );
      }

      App.logError(
        "test_finding_status_event_failed",
        eventError,
        {
          finding_id:
            findingId,
          from_status:
            fromStatus,
          attempted_status:
            normalizedToStatus,
          rollback_succeeded:
            rollbackSucceeded,
        }
      );

      return {
        ok: false,
        error:
          rollbackSucceeded
            ? "finding_status_change_failed"
            : "finding_status_change_inconsistent",
      };
    }

    const refreshed =
      await env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_findings
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          findingId
        )
        .first();

    if (!refreshed) {
      return {
        ok: false,
        error:
          "finding_status_changed_but_reload_failed",
      };
    }

    return {
      ok: true,
      finding:
        this.normalizeFindingRow(
          refreshed
        ),
    };
  }

  static normalizeFindingRow(
    row
  ) {

    if (!row) {
      return null;
    }

    const id =
      this.normalizePositiveInteger(
        row.id
      );

    return {
      id,
      display_id:
        this.displayId(id),

      author_user_id:
        this.normalizePositiveInteger(
          row.author_user_id
        ),

      author_nick:
        row.author_nick ||
        null,

      author_roles:
        this.parseRolesJson(
          row.author_roles_json
        ),

      author_mode:
        row.author_mode ||
        null,

      finding_type:
        row.finding_type ||
        null,

      title:
        row.title ||
        "",

      reproduction_steps:
        row.reproduction_steps ||
        "",

      expected_result:
        row.expected_result ||
        "",

      actual_result:
        row.actual_result ||
        "",

      blocking:
        Number(
          row.blocking
        ) === 1,

      extra_explanation:
        row.extra_explanation ||
        null,

      route:
        row.route ||
        null,

      language:
        row.language ||
        null,

      app_commit_sha:
        row.app_commit_sha ||
        null,

      browser:
        row.browser ||
        null,

      operating_system:
        row.operating_system ||
        null,

      screen_width:
        row.screen_width == null
          ? null
          : Number(
              row.screen_width
            ),

      screen_height:
        row.screen_height == null
          ? null
          : Number(
              row.screen_height
            ),

      environment:
        row.environment ||
        null,

      has_screenshot:
        Boolean(
          row.screenshot_key
        ),

      screenshot_mime_type:
        row.screenshot_mime_type ||
        null,

      screenshot_size_bytes:
        row.screenshot_size_bytes ==
          null
          ? null
          : Number(
              row.screenshot_size_bytes
            ),

      status:
        row.status ||
        null,

      status_reason_code:
        row.status_reason_code ||
        null,

      status_reason_text:
        row.status_reason_text ||
        null,

      github_issue_url:
        row.github_issue_url ||
        null,

      implementation_ref:
        row.implementation_ref ||
        null,

      created_at:
        row.created_at ||
        null,

      updated_at:
        row.updated_at ||
        null,
    };
  }

  static normalizeEventRow(
    row
  ) {

    if (!row) {
      return null;
    }

    return {
      id:
        this.normalizePositiveInteger(
          row.id
        ),

      finding_id:
        this.normalizePositiveInteger(
          row.finding_id
        ),

      actor_user_id:
        row.actor_user_id == null
          ? null
          : this
              .normalizePositiveInteger(
                row.actor_user_id
              ),

      actor_nick:
        row.actor_nick ||
        null,

      actor_roles:
        this.parseRolesJson(
          row.actor_roles_json
        ),

      event_type:
        row.event_type ||
        null,

      from_status:
        row.from_status ||
        null,

      to_status:
        row.to_status ||
        null,

      reason_code:
        row.reason_code ||
        null,

      comment:
        row.comment ||
        null,

      created_at:
        row.created_at ||
        null,
    };
  }

  static normalizeRetestRow(
    row
  ) {

    if (!row) {
      return null;
    }

    return {
      id:
        this.normalizePositiveInteger(
          row.id
        ),

      finding_id:
        this.normalizePositiveInteger(
          row.finding_id
        ),

      assigned_user_id:
        this.normalizePositiveInteger(
          row.assigned_user_id
        ),

      assigned_nick:
        row.assigned_nick ||
        null,

      assigned_by_user_id:
        this.normalizePositiveInteger(
          row.assigned_by_user_id
        ),

      assigned_by_nick:
        row.assigned_by_nick ||
        null,

      outcome:
        row.outcome ||
        null,

      comment:
        row.comment ||
        null,

      assigned_at:
        row.assigned_at ||
        null,

      completed_at:
        row.completed_at ||
        null,
    };
  }

  static normalizeScreenDimension(
    value
  ) {

    if (
      value === null ||
      value === undefined ||
      value === ""
    ) {
      return null;
    }

    const normalized =
      Number(value);

    if (
      !Number.isInteger(
        normalized
      ) ||
      normalized <= 0 ||
      normalized > 100000
    ) {
      return null;
    }

    return normalized;
  }
}

// =========================
// SECURITY RATE LIMITING
// Stage 2I-SR7:
// D1-backed abuse controls for login, password verification,
// and PII-heavy admin reads. Raw IP addresses and login identifiers
// are never persisted; limiter keys are HMAC-SHA256 pseudonyms.
// =========================
class SecurityRateLimit {
  static TABLE_NAME =
    "security_rate_limits";

  static tableReady = false;
  static maintenanceCounter = 0;

  static nowSeconds() {
    return Math.floor(
      Date.now() / 1000
    );
  }

  static clientIp(request) {
    const cloudflareIp =
      String(
        request?.headers?.get(
          "CF-Connecting-IP"
        ) || ""
      ).trim();

    if (cloudflareIp) {
      return cloudflareIp;
    }

    const forwardedFor =
      String(
        request?.headers?.get(
          "X-Forwarded-For"
        ) || ""
      )
        .split(",")[0]
        .trim();

    return forwardedFor ||
      "unknown-client";
  }

  static normalizeLoginIdentifier(
    value
  ) {
    return String(value || "")
      .trim()
      .toLowerCase();
  }

  static async ensureTable(env) {
    if (this.tableReady) {
      return;
    }

    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS security_rate_limits (
        scope TEXT NOT NULL,
        key_hash TEXT NOT NULL,
        window_started_at INTEGER NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        blocked_until INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, key_hash)
      )
    `).run();

    await env.DB.prepare(`
      CREATE INDEX IF NOT EXISTS idx_security_rate_limits_updated_at
      ON security_rate_limits(updated_at)
    `).run();

    this.tableReady = true;
  }

  static async keyHash(
    env,
    scope,
    key
  ) {
    const secret =
      String(
        env?.JWT_SECRET || ""
      );

    if (!secret) {
      throw new Error(
        "missing_rate_limit_secret"
      );
    }

    const cryptoKey =
      await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(
          secret
        ),
        {
          name: "HMAC",
          hash: "SHA-256",
        },
        false,
        ["sign"]
      );

    const signature =
      new Uint8Array(
        await crypto.subtle.sign(
          "HMAC",
          cryptoKey,
          new TextEncoder().encode(
            `mvx-rate-limit:v1:${scope}:${key}`
          )
        )
      );

    return Array.from(
      signature,
      (byte) =>
        byte
          .toString(16)
          .padStart(2, "0")
    ).join("");
  }

  static async maybeCleanup(env) {
    this.maintenanceCounter += 1;

    if (
      this.maintenanceCounter %
        128 !==
      1
    ) {
      return;
    }

    const staleBefore =
      this.nowSeconds() -
      7 * 24 * 60 * 60;

    try {
      await env.DB.prepare(`
        DELETE FROM security_rate_limits
        WHERE updated_at < ?
      `)
        .bind(staleBefore)
        .run();
    } catch (error) {
      console.error(
        "RATE LIMIT CLEANUP ERROR:",
        String(
          error?.message || error
        )
      );
    }
  }

  static async row(
    env,
    scope,
    key
  ) {
    await this.ensureTable(env);

    const keyHash =
      await this.keyHash(
        env,
        scope,
        key
      );

    const row =
      await env.DB.prepare(`
        SELECT
          scope,
          key_hash,
          window_started_at,
          attempt_count,
          blocked_until,
          updated_at
        FROM security_rate_limits
        WHERE scope = ?
          AND key_hash = ?
        LIMIT 1
      `)
        .bind(
          scope,
          keyHash
        )
        .first();

    return {
      keyHash,
      row: row || null,
    };
  }

  static blockedResult(
    blockedUntil
  ) {
    const now =
      this.nowSeconds();

    return {
      allowed: false,
      retry_after_seconds:
        Math.max(
          1,
          Number(blockedUntil || 0) -
            now
        ),
    };
  }

  static async check({
    env,
    scope,
    key,
    windowSeconds,
  }) {
    const now =
      this.nowSeconds();

    const {
      keyHash,
      row,
    } = await this.row(
      env,
      scope,
      key
    );

    await this.maybeCleanup(env);

    if (!row) {
      return {
        allowed: true,
        key_hash: keyHash,
      };
    }

    const blockedUntil =
      Number(
        row.blocked_until || 0
      );

    if (blockedUntil > now) {
      return {
        ...this.blockedResult(
          blockedUntil
        ),
        key_hash: keyHash,
      };
    }

    const windowStartedAt =
      Number(
        row.window_started_at || 0
      );

    if (
      now - windowStartedAt >=
      windowSeconds
    ) {
      return {
        allowed: true,
        key_hash: keyHash,
      };
    }

    return {
      allowed: true,
      key_hash: keyHash,
    };
  }

  static async recordFailure({
    env,
    scope,
    key,
    maxAttempts,
    windowSeconds,
    blockSeconds,
  }) {
    const now =
      this.nowSeconds();

    const {
      keyHash,
      row,
    } = await this.row(
      env,
      scope,
      key
    );

    let windowStartedAt = now;
    let attemptCount = 1;

    if (
      row &&
      now -
        Number(
          row.window_started_at || 0
        ) <
        windowSeconds
    ) {
      windowStartedAt =
        Number(
          row.window_started_at
        );

      attemptCount =
        Number(
          row.attempt_count || 0
        ) + 1;
    }

    const blockedUntil =
      attemptCount >= maxAttempts
        ? now + blockSeconds
        : null;

    await env.DB.prepare(`
      INSERT INTO security_rate_limits (
        scope,
        key_hash,
        window_started_at,
        attempt_count,
        blocked_until,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope, key_hash)
      DO UPDATE SET
        window_started_at =
          excluded.window_started_at,
        attempt_count =
          excluded.attempt_count,
        blocked_until =
          excluded.blocked_until,
        updated_at =
          excluded.updated_at
    `)
      .bind(
        scope,
        keyHash,
        windowStartedAt,
        attemptCount,
        blockedUntil,
        now
      )
      .run();

    await this.maybeCleanup(env);

    if (blockedUntil) {
      return {
        ...this.blockedResult(
          blockedUntil
        ),
        key_hash: keyHash,
      };
    }

    return {
      allowed: true,
      remaining_attempts:
        Math.max(
          0,
          maxAttempts -
            attemptCount
        ),
      key_hash: keyHash,
    };
  }

  static async consume({
    env,
    scope,
    key,
    maxRequests,
    windowSeconds,
    blockSeconds,
  }) {
    const now =
      this.nowSeconds();

    const {
      keyHash,
      row,
    } = await this.row(
      env,
      scope,
      key
    );

    if (
      row &&
      Number(
        row.blocked_until || 0
      ) > now
    ) {
      return {
        ...this.blockedResult(
          row.blocked_until
        ),
        key_hash: keyHash,
      };
    }

    let windowStartedAt = now;
    let attemptCount = 1;

    if (
      row &&
      now -
        Number(
          row.window_started_at || 0
        ) <
        windowSeconds
    ) {
      windowStartedAt =
        Number(
          row.window_started_at
        );

      attemptCount =
        Number(
          row.attempt_count || 0
        ) + 1;
    }

    const exceeded =
      attemptCount > maxRequests;

    const blockedUntil =
      exceeded
        ? now + blockSeconds
        : null;

    await env.DB.prepare(`
      INSERT INTO security_rate_limits (
        scope,
        key_hash,
        window_started_at,
        attempt_count,
        blocked_until,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope, key_hash)
      DO UPDATE SET
        window_started_at =
          excluded.window_started_at,
        attempt_count =
          excluded.attempt_count,
        blocked_until =
          excluded.blocked_until,
        updated_at =
          excluded.updated_at
    `)
      .bind(
        scope,
        keyHash,
        windowStartedAt,
        attemptCount,
        blockedUntil,
        now
      )
      .run();

    await this.maybeCleanup(env);

    if (exceeded) {
      return {
        ...this.blockedResult(
          blockedUntil
        ),
        key_hash: keyHash,
      };
    }

    return {
      allowed: true,
      remaining_requests:
        Math.max(
          0,
          maxRequests -
            attemptCount
        ),
      key_hash: keyHash,
    };
  }

  static async clear({
    env,
    scope,
    key,
  }) {
    await this.ensureTable(env);

    const keyHash =
      await this.keyHash(
        env,
        scope,
        key
      );

    await env.DB.prepare(`
      DELETE FROM security_rate_limits
      WHERE scope = ?
        AND key_hash = ?
    `)
      .bind(
        scope,
        keyHash
      )
      .run();
  }

  static response(result) {
    return {
      error: "rate_limited",
      retry_after_seconds:
        Math.max(
          1,
          Math.ceil(
            Number(
              result?.retry_after_seconds ||
              1
            )
          )
        ),
    };
  }
}

const LOGIN_REQUEST_IP_LIMIT = {
  maxRequests: 60,
  windowSeconds: 60,
  blockSeconds: 5 * 60,
};

const LOGIN_FAILURE_IP_LIMIT = {
  maxAttempts: 30,
  windowSeconds: 15 * 60,
  blockSeconds: 15 * 60,
};

const LOGIN_FAILURE_ACCOUNT_LIMIT = {
  maxAttempts: 10,
  windowSeconds: 15 * 60,
  blockSeconds: 30 * 60,
};

const PASSWORD_CHANGE_FAILURE_LIMIT = {
  maxAttempts: 10,
  windowSeconds: 15 * 60,
  blockSeconds: 30 * 60,
};

const ADMIN_PII_SEARCH_LIMIT = {
  maxRequests: 120,
  windowSeconds: 5 * 60,
  blockSeconds: 5 * 60,
};

const ADMIN_PII_DETAIL_LIMIT = {
  maxRequests: 120,
  windowSeconds: 5 * 60,
  blockSeconds: 5 * 60,
};

// PR-1C.3:
// Administrator-triggered recovery issuance is intentionally rare.
// This limiter protects against accidental or abusive repeated issuance.
const ADMIN_ACCOUNT_RECOVERY_ISSUE_LIMIT = {
  maxRequests: 20,
  windowSeconds: 60 * 60,
  blockSeconds: 60 * 60,
};

// PR-1D.2:
// Public account-recovery reset protection.
// No raw IP address or Nick is stored in D1 because SecurityRateLimit
// persists only HMAC-SHA256 pseudonyms of limiter keys.
//
// The request-IP limiter reduces broad automated probing.
// The account limiter slows repeated guesses against one Nick.
const ACCOUNT_RECOVERY_RESET_REQUEST_IP_LIMIT = {
  maxRequests: 30,
  windowSeconds: 15 * 60,
  blockSeconds: 30 * 60,
};

const ACCOUNT_RECOVERY_RESET_ACCOUNT_LIMIT = {
  maxAttempts: 5,
  windowSeconds: 15 * 60,
  blockSeconds: 30 * 60,
};

// Stage 2I-SR14F-B:
// Protected restore-request creation is deliberately throttled.
// The first limiter caps all request attempts; the second applies
// specifically to failed administrator password confirmation.
const ADMIN_RESTORE_REQUEST_LIMIT = {
  maxRequests: 10,
  windowSeconds: 15 * 60,
  blockSeconds: 30 * 60,
};

const ADMIN_RESTORE_CANCEL_LIMIT = {
  maxRequests: 30,
  windowSeconds: 15 * 60,
  blockSeconds: 15 * 60,
};

// Stage 2I-SR14F-C:
// Preview / validation is read-only with respect to Cloudflare D1,
// MEGA and R2, but it writes a validation record to Main D1.
const ADMIN_RESTORE_VALIDATE_LIMIT = {
  maxRequests: 30,
  windowSeconds: 15 * 60,
  blockSeconds: 15 * 60,
};

// Stage 2I-SR14F-D4:
// Final readiness remains non-destructive, but it persists a signed-off
// pre-restore readiness record in Main D1.
const ADMIN_RESTORE_READINESS_LIMIT = {
  maxRequests: 30,
  windowSeconds: 15 * 60,
  blockSeconds: 15 * 60,
};

// Stage 2I-SR14F-D5A:
// Final execution arming is still non-destructive, but it is a more
// sensitive control surface because it creates a short-lived one-time
// credential for a later restore-execution phase.
const ADMIN_RESTORE_ARM_LIMIT = {
  maxRequests: 10,
  windowSeconds: 15 * 60,
  blockSeconds: 30 * 60,
};

// Stage 2I-SR14F-D5B-1:
// Token verification dry-run. It never consumes an arm and never starts
// a restore, but repeated guesses against an execution token are rate-limited.
const ADMIN_RESTORE_EXECUTION_DRY_RUN_LIMIT = {
  maxRequests: 10,
  windowSeconds: 15 * 60,
  blockSeconds: 30 * 60,
};

// Stage 2I-SR14F-D5B-2B:
// Final control-plane dispatch is deliberately rare and heavily rate-limited.
// The endpoint consumes the arm and creates a durable execution journal entry,
// but the workflow introduced in D5B-2B remains non-destructive.
const ADMIN_RESTORE_EXECUTION_DISPATCH_LIMIT = {
  maxRequests: 5,
  windowSeconds: 30 * 60,
  blockSeconds: 60 * 60,
};

// Stage 2I-SR14F-D5B-2H:
// Rollback dispatch is rarer than restore dispatch and is separately
// rate-limited. The Worker dispatches the protected GitHub workflow only;
// the destructive D1 rollback remains inside that workflow.
const ADMIN_RESTORE_ROLLBACK_DISPATCH_LIMIT = {
  maxRequests: 3,
  windowSeconds: 60 * 60,
  blockSeconds: 60 * 60,
};

// Stage 2I-SR14F-D5B-2I:
// Reconciliation only reads GitHub Actions state and writes diagnostic
// metadata to OPS_DB. It never resets or retries rollback execution.
const ADMIN_RESTORE_ROLLBACK_RECONCILE_LIMIT = {
  maxRequests: 10,
  windowSeconds: 60 * 60,
  blockSeconds: 60 * 60,
};

const ADMIN_RESTORE_ROLLBACK_RELEASE_LIMIT = {
  maxRequests: 3,
  windowSeconds: 60 * 60,
  blockSeconds: 60 * 60,
};

const ADMIN_RESTORE_ROLLBACK_SAFE_RESET_LIMIT = {
  maxRequests: 3,
  windowSeconds: 60 * 60,
  blockSeconds: 60 * 60,
};

const ADMIN_RESTORE_ROLLBACK_RETRY_AUTHORIZE_LIMIT = {
  maxRequests: 3,
  windowSeconds: 60 * 60,
  blockSeconds: 60 * 60,
};

const ADMIN_RESTORE_ROLLBACK_RETRY_DISPATCH_LIMIT = {
  maxRequests: 3,
  windowSeconds: 60 * 60,
  blockSeconds: 60 * 60,
};

const ROLLBACK_RETRY_AUTHORIZATION_TTL_MINUTES = 5;

// Stage 2I-SR14F-D5B-2I:
// Recovery diagnostics are read-only. These thresholds only classify
// potentially stale rollback states; they never reset or retry anything.
const ROLLBACK_DISPATCH_STALE_MINUTES = 10;
const ROLLBACK_RUNNING_STALE_MINUTES = 30;

// PR-3G:
// TEST environment reset dispatch is deliberately rare.
// The destructive operation itself runs only in the protected
// GitHub Actions workflow.
const ADMIN_TEST_ENVIRONMENT_RESET_LIMIT = {
  maxRequests: 3,
  windowSeconds: 60 * 60,
  blockSeconds: 60 * 60,
};

const TEST_ENVIRONMENT_RESET_CONFIRMATION =
  "RESET TEST";

const TEST_ENVIRONMENT_RESET_GITHUB_OWNER =
  "MVX-System";

const TEST_ENVIRONMENT_RESET_GITHUB_REPO =
  "MVX-Housing-System";

const TEST_ENVIRONMENT_RESET_GITHUB_WORKFLOW =
  "mvx-test-reset.yml";


const ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT = {
  maxAttempts: 5,
  windowSeconds: 15 * 60,
  blockSeconds: 30 * 60,
};

// Fixed PBKDF2 record used only to equalize the expensive password
// verification path for unknown Nick values. It is not a user password.
const LOGIN_DUMMY_PASSWORD_HASH =
  "pbkdf2-sha256$100000$TVZYLVNSNy1kdW1teS1zYQ$6c_K89gSqs7ERauFL6LMzb9xFEK0Kozuw_ERyYy3R8U";

// =========================
// INPUT VALIDATION / DATA INTEGRITY
// Stage 2I-SR8
// =========================
const USER_APARTMENT_RELATION_TYPES =
  new Set([
    "owner",
    "resident",
  ]);

function normalizePositiveInteger(
  value
) {
  const normalized =
    Number(value);

  return (
    Number.isInteger(normalized) &&
    normalized > 0
  )
    ? normalized
    : null;
}

function normalizeIntegerInRange(
  value,
  {
    min,
    max,
    fallback = null,
  }
) {
  if (
    value === undefined ||
    value === null ||
    value === ""
  ) {
    return fallback;
  }

  const normalized =
    Number(value);

  if (
    !Number.isInteger(normalized) ||
    normalized < min ||
    normalized > max
  ) {
    return null;
  }

  return normalized;
}

function normalizeFiniteNumberInRange(
  value,
  {
    min,
    max,
    fallback = null,
  }
) {
  if (
    value === undefined ||
    value === null ||
    value === ""
  ) {
    return fallback;
  }

  const normalized =
    Number(value);

  if (
    !Number.isFinite(normalized) ||
    normalized < min ||
    normalized > max
  ) {
    return null;
  }

  return normalized;
}

function normalizeBoundedText(
  value,
  {
    maxLength,
    required = false,
    fallback = "",
  }
) {
  if (
    value === undefined ||
    value === null
  ) {
    return required
      ? null
      : fallback;
  }

  const normalized =
    String(value).trim();

  if (
    required &&
    !normalized
  ) {
    return null;
  }

  if (
    normalized.length >
    maxLength
  ) {
    return null;
  }

  return normalized;
}

function normalizeApartmentPayload(
  body
) {
  const number =
    normalizeBoundedText(
      body?.number,
      {
        maxLength: 32,
        required: true,
      }
    );

  const section =
    normalizeBoundedText(
      body?.section,
      {
        maxLength: 32,
        fallback: "",
      }
    );

  const floor =
    normalizeBoundedText(
      body?.floor,
      {
        maxLength: 32,
        fallback: "",
      }
    );

  const roomCount =
    normalizeIntegerInRange(
      body?.room_count,
      {
        min: 1,
        max: 20,
        fallback: 1,
      }
    );

  // Frontend historically used resident_count.
  // Main D1 column is residents_count.
  const residentsCountSource =
    body?.residents_count ??
    body?.resident_count;

  const residentsCount =
    normalizeIntegerInRange(
      residentsCountSource,
      {
        min: 0,
        max: 50,
        fallback: 0,
      }
    );

  const levelCount =
    normalizeIntegerInRange(
      body?.level_count,
      {
        min: 1,
        max: 10,
        fallback: 1,
      }
    );

  const hotWaterRiserCount =
    normalizeIntegerInRange(
      body?.hot_water_riser_count,
      {
        min: 0,
        max: 20,
        fallback: 0,
      }
    );

  const livingArea =
    normalizeFiniteNumberInRange(
      body?.living_area,
      {
        min: 0,
        max: 10000,
        fallback: 0,
      }
    );

  const nonLivingArea =
    normalizeFiniteNumberInRange(
      body?.non_living_area,
      {
        min: 0,
        max: 10000,
        fallback: 0,
      }
    );

  const heatedArea =
    normalizeFiniteNumberInRange(
      body?.heated_area,
      {
        min: 0,
        max: 10000,
        fallback: 0,
      }
    );

  const alternativeHeatingArea =
    normalizeFiniteNumberInRange(
      body?.alternative_heating_area,
      {
        min: 0,
        max: 10000,
        fallback: 0,
      }
    );

  const landTaxArea =
    normalizeFiniteNumberInRange(
      body?.land_tax_area,
      {
        min: 0,
        max: 10000,
        fallback: 0,
      }
    );

  const notes =
    normalizeBoundedText(
      body?.notes,
      {
        maxLength: 5000,
        fallback: "",
      }
    );

  const invalid =
    [
      number,
      section,
      floor,
      roomCount,
      residentsCount,
      levelCount,
      hotWaterRiserCount,
      livingArea,
      nonLivingArea,
      heatedArea,
      alternativeHeatingArea,
      landTaxArea,
      notes,
    ].some(
      (value) =>
        value === null
    );

  if (invalid) {
    return {
      ok: false,
      error:
        "invalid_apartment_fields",
    };
  }

  return {
    ok: true,
    value: {
      number,
      section,
      floor,
      room_count:
        roomCount,
      residents_count:
        residentsCount,
      living_area:
        livingArea,
      non_living_area:
        nonLivingArea,
      heated_area:
        heatedArea,
      alternative_heating_area:
        alternativeHeatingArea,
      land_tax_area:
        landTaxArea,
      alternative_heating:
        body?.alternative_heating
          ? 1
          : 0,
      hot_water_riser_count:
        hotWaterRiserCount,
      level_count:
        levelCount,
      notes,
    },
  };
}

// =========================
// LOGIN USER LOOKUP
// Stage 2E-3: Nick-only authentication.
// Email is no longer accepted as a login identifier.
// =========================
async function findUserForLogin(env, body) {
  const nickInput =
    String(body?.nick || "").trim();

  if (!nickInput) {
    return null;
  }

  return await env.DB.prepare(`
    SELECT *
    FROM users
    WHERE nick IS NOT NULL
      AND LOWER(nick) = LOWER(?)
      AND is_active = 1
    LIMIT 1
  `)
    .bind(nickInput)
    .first();
}

// =========================
// Stage 2I-SR2:
// Removed unused legacy Service.login() implementation.
// The registered /api/login route below is the single login flow.
// =========================

// =========================
// WATER PERIOD OPENING ANNOUNCEMENTS
// =========================

async function ensureWaterPeriodAnnouncementTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS water_reporting_period_announcements (
      period_id INTEGER PRIMARY KEY,
      announcement_id INTEGER,
      claim_token TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (period_id)
        REFERENCES water_reporting_periods(id),
      FOREIGN KEY (announcement_id)
        REFERENCES announcements(id)
    )
  `).run();
}

function formatWaterPeriodAnnouncementDate(value) {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return String(value || "");
  }

  return new Intl.DateTimeFormat("lv-LV", {
    timeZone: "Europe/Riga",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

async function publishWaterPeriodOpeningAnnouncements(env) {
  await ensureWaterPeriodAnnouncementTable(env);

  const result = await env.DB.prepare(`
    SELECT
      id,
      period_year,
      period_month,
      collection_opens_at,
      collection_closes_at
    FROM water_reporting_periods
    WHERE status = 'open'
      AND datetime('now') >= datetime(collection_opens_at)
      AND datetime('now') <= datetime(collection_closes_at)
      AND NOT EXISTS (
        SELECT 1
        FROM water_reporting_period_announcements link
        WHERE link.period_id = water_reporting_periods.id
      )
    ORDER BY period_year, period_month
  `).all();

  for (const period of result.results || []) {
    const claimToken = crypto.randomUUID();

    const claimResult = await env.DB.prepare(`
      INSERT OR IGNORE INTO water_reporting_period_announcements (
        period_id,
        announcement_id,
        claim_token,
        created_at
      )
      VALUES (?, NULL, ?, ?)
    `)
      .bind(
        period.id,
        claimToken,
        new Date().toISOString()
      )
      .run();

    if (!claimResult.meta?.changes) {
      continue;
    }

    try {
      const closesAt =
        formatWaterPeriodAnnouncementDate(
          period.collection_closes_at
        );

      const title =
        "Water readings / Ūdens skaitītāju rādījumi / Показания воды";

      const content = [
        `Water meter reading collection is open until ${closesAt}.`,
        `Ūdens skaitītāju rādījumu iesniegšana ir atvērta līdz ${closesAt}.`,
        `Приём показаний счётчиков воды открыт до ${closesAt}.`,
      ].join("\n\n");

      const nowIso = new Date().toISOString();

      const insertResult = await env.DB.prepare(`
        INSERT INTO announcements (
          title,
          content,
          status,
          priority,
          publish_from,
          publish_until,
          created_by,
          created_at,
          updated_at,
          published_at
        )
        VALUES (?, ?, 'published', 'important', ?, ?, NULL, ?, ?, ?)
      `)
        .bind(
          title,
          content,
          period.collection_opens_at,
          period.collection_closes_at,
          nowIso,
          nowIso,
          nowIso
        )
        .run();

      const announcementId =
        insertResult.meta.last_row_id;

      await env.DB.batch([
        env.DB.prepare(`
          INSERT INTO announcement_targets (
            announcement_id,
            target_type,
            target_value
          )
          VALUES (?, 'all', NULL)
        `).bind(announcementId),

        env.DB.prepare(`
          UPDATE water_reporting_period_announcements
          SET announcement_id = ?
          WHERE period_id = ?
            AND claim_token = ?
        `).bind(
          announcementId,
          period.id,
          claimToken
        ),
      ]);

    } catch (error) {
      await env.DB.prepare(`
        DELETE FROM water_reporting_period_announcements
        WHERE period_id = ?
          AND claim_token = ?
          AND announcement_id IS NULL
      `)
        .bind(
          period.id,
          claimToken
        )
        .run();

      throw error;
    }
  }
}

// =========================
// WATER REPORTING PERIOD STATUS
// =========================
async function syncWaterReportingPeriodStatuses(
  env
) {
  // PR-9K.2C: prevent implicit D1 writes from HTTP GET
  // while a controlled restore is active.
  let maintenance;

  try {
    maintenance =
      await SystemOperationsControl.getState(env);
  } catch (error) {
    App.logError(
      "water_period_maintenance_check_failed",
      error
    );

    return {
      ok: false,
      skipped: true,
      reason: "maintenance_state_unavailable",
    };
  }

  if (maintenance.maintenance_enabled) {
    return {
      ok: true,
      skipped: true,
      reason: "maintenance_enabled",
    };
  }

  const nowIso =
    new Date().toISOString();

  await env.DB.prepare(`
    UPDATE water_reporting_periods

    SET
      status = 'open',
      opened_at =
        COALESCE(
          opened_at,
          ?
        ),
      updated_at = ?

    WHERE status = 'scheduled'
      AND datetime(?) >=
        datetime(collection_opens_at)
      AND datetime(?) <=
        datetime(collection_closes_at)
  `)
    .bind(
      nowIso,
      nowIso,
      nowIso,
      nowIso
    )
    .run();

  await publishWaterPeriodOpeningAnnouncements(
    env
  );

  await env.DB.prepare(`
    UPDATE water_reporting_periods

    SET
      status = 'closed',
      closed_at =
        COALESCE(
          closed_at,
          ?
        ),
      updated_at = ?

    WHERE status = 'open'
      AND datetime(?) >
        datetime(collection_closes_at)
  `)
    .bind(
      nowIso,
      nowIso,
      nowIso
    )
    .run();

  return {
    ok: true,
    skipped: false,
  };
}

// =========================
// WATER REPORTING SETTINGS
// =========================

const WATER_REPORTING_SETTINGS_ID = 1;
const DEFAULT_WATER_REPORTING_DAYS_BEFORE_MONTH_END = 5;
const DEFAULT_WATER_REPORTING_DAYS_AFTER_MONTH_END = 5;
const DEFAULT_WATER_REPORTING_TIMEZONE = "Europe/Riga";

async function ensureWaterReportingSettingsTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS water_reporting_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      days_before_month_end INTEGER NOT NULL DEFAULT 5,
      days_after_month_end INTEGER NOT NULL DEFAULT 5,
      timezone TEXT NOT NULL DEFAULT 'Europe/Riga',
      updated_by INTEGER,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  await env.DB.prepare(`
    INSERT OR IGNORE INTO water_reporting_settings (
      id,
      days_before_month_end,
      days_after_month_end,
      timezone
    )
    VALUES (?, ?, ?, ?)
  `)
    .bind(
      WATER_REPORTING_SETTINGS_ID,
      DEFAULT_WATER_REPORTING_DAYS_BEFORE_MONTH_END,
      DEFAULT_WATER_REPORTING_DAYS_AFTER_MONTH_END,
      DEFAULT_WATER_REPORTING_TIMEZONE
    )
    .run();
}

async function getWaterReportingSettings(env) {
  await ensureWaterReportingSettingsTable(env);

  return await env.DB.prepare(`
    SELECT
      id,
      days_before_month_end,
      days_after_month_end,
      timezone,
      updated_by,
      created_at,
      updated_at
    FROM water_reporting_settings
    WHERE id = ?
  `)
    .bind(WATER_REPORTING_SETTINGS_ID)
    .first();
}



// =========================
// TEST FINDINGS — TESTER CREATE
// PR-6K.1C.3
//
// TEST only.
// Author identity is derived exclusively from the authenticated session.
// No client-supplied user ID or Nick is accepted.
// Screenshot upload is intentionally handled by a later endpoint.
// =========================

Router.register(
  "POST",
  "/api/test/findings",
  async (ctx) => {

    if (
      !TestFindings
        .isTestEnvironment(
          ctx
        )
    ) {
      return {
        error: "forbidden"
      };
    }

    const user =
      await Auth.requireUser(
        ctx
      );

    if (!user) {
      return {
        error: "unauthorized"
      };
    }

    if (
      !TestFindings
        .hasOpsDatabase(
          ctx.env
        )
    ) {
      return {
        error:
          "findings_storage_unavailable"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => null);

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      return {
        error:
          "invalid_request_body"
      };
    }

    const authorMode =
      TestFindings
        .normalizeMode(
          body.author_mode
        );

    if (
      !authorMode ||
      !TestFindings
        .canUseMode(
          user,
          authorMode
        )
    ) {
      return {
        error:
          "invalid_author_mode"
      };
    }

    const findingType =
      TestFindings
        .normalizeFindingType(
          body.finding_type
        );

    if (!findingType) {
      return {
        error:
          "invalid_finding_type"
      };
    }

    const title =
      TestFindings
        .normalizeText(
          body.title,
          {
            required: true,
            maxLength: 240,
          }
        );

    if (!title) {
      return {
        error:
          "invalid_finding_title"
      };
    }

    const reproductionSteps =
      TestFindings
        .normalizeText(
          body.reproduction_steps,
          {
            required: true,
            maxLength: 8000,
          }
        );

    if (!reproductionSteps) {
      return {
        error:
          "invalid_reproduction_steps"
      };
    }

    const expectedResult =
      TestFindings
        .normalizeText(
          body.expected_result,
          {
            required: true,
            maxLength: 8000,
          }
        );

    if (!expectedResult) {
      return {
        error:
          "invalid_expected_result"
      };
    }

    const actualResult =
      TestFindings
        .normalizeText(
          body.actual_result,
          {
            required: true,
            maxLength: 8000,
          }
        );

    if (!actualResult) {
      return {
        error:
          "invalid_actual_result"
      };
    }

    const blocking =
      TestFindings
        .normalizeBooleanFlag(
          body.blocking
        );

    if (blocking === null) {
      return {
        error:
          "invalid_blocking_flag"
      };
    }

    const extraExplanation =
      body.extra_explanation ===
        null ||
      body.extra_explanation ===
        undefined ||
      String(
        body.extra_explanation
      ).trim() === ""
        ? null
        : TestFindings
            .normalizeText(
              body.extra_explanation,
              {
                maxLength: 8000,
              }
            );

    if (
      body.extra_explanation !==
        null &&
      body.extra_explanation !==
        undefined &&
      String(
        body.extra_explanation
      ).trim() !== "" &&
      !extraExplanation
    ) {
      return {
        error:
          "invalid_extra_explanation"
      };
    }

    const route =
      TestFindings
        .normalizeText(
          body.route,
          {
            required: true,
            maxLength: 500,
          }
        );

    if (!route) {
      return {
        error:
          "invalid_route"
      };
    }

    const language =
      TestFindings
        .normalizeLanguage(
          body.language
        );

    if (!language) {
      return {
        error:
          "invalid_language"
      };
    }

    const appCommitSha =
      TestFindings
        .normalizeText(
          body.app_commit_sha,
          {
            required: true,
            maxLength: 64,
          }
        );

    if (
      !appCommitSha ||
      !/^[0-9a-f]{7,64}$/i
        .test(
          appCommitSha
        )
    ) {
      return {
        error:
          "invalid_app_commit_sha"
      };
    }

    const browser =
      body.browser ===
        null ||
      body.browser ===
        undefined ||
      String(
        body.browser
      ).trim() === ""
        ? null
        : TestFindings
            .normalizeText(
              body.browser,
              {
                maxLength: 500,
              }
            );

    if (
      body.browser !== null &&
      body.browser !== undefined &&
      String(
        body.browser
      ).trim() !== "" &&
      !browser
    ) {
      return {
        error:
          "invalid_browser"
      };
    }

    const operatingSystem =
      body.operating_system ===
        null ||
      body.operating_system ===
        undefined ||
      String(
        body.operating_system
      ).trim() === ""
        ? null
        : TestFindings
            .normalizeText(
              body.operating_system,
              {
                maxLength: 500,
              }
            );

    if (
      body.operating_system !==
        null &&
      body.operating_system !==
        undefined &&
      String(
        body.operating_system
      ).trim() !== "" &&
      !operatingSystem
    ) {
      return {
        error:
          "invalid_operating_system"
      };
    }

    const screenWidth =
      TestFindings
        .normalizeScreenDimension(
          body.screen_width
        );

    const screenHeight =
      TestFindings
        .normalizeScreenDimension(
          body.screen_height
        );

    if (
      body.screen_width !==
        null &&
      body.screen_width !==
        undefined &&
      body.screen_width !== "" &&
      screenWidth === null
    ) {
      return {
        error:
          "invalid_screen_width"
      };
    }

    if (
      body.screen_height !==
        null &&
      body.screen_height !==
        undefined &&
      body.screen_height !== "" &&
      screenHeight === null
    ) {
      return {
        error:
          "invalid_screen_height"
      };
    }

    const authorNick =
      String(
        user.nick ||
        ""
      ).trim();

    if (!authorNick) {
      return {
        error:
          "authenticated_user_nick_missing"
      };
    }

    const authorUserId =
      TestFindings
        .normalizePositiveInteger(
          user.user_id
        );

    if (!authorUserId) {
      return {
        error:
          "authenticated_user_id_invalid"
      };
    }

    const rolesJson =
      TestFindings
        .rolesJson(
          user
        );

    const nowIso =
      TestFindings
        .nowIso();

    const insertResult =
      await ctx.env.OPS_DB
        .prepare(`
          INSERT INTO test_findings (
            author_user_id,
            author_nick,
            author_roles_json,
            author_mode,
            finding_type,
            title,
            reproduction_steps,
            expected_result,
            actual_result,
            blocking,
            extra_explanation,
            route,
            language,
            app_commit_sha,
            browser,
            operating_system,
            screen_width,
            screen_height,
            environment,
            status,
            created_at,
            updated_at
          )
          VALUES (
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            'test',
            'NEW',
            ?,
            ?
          )
        `)
        .bind(
          authorUserId,
          authorNick,
          rolesJson,
          authorMode,
          findingType,
          title,
          reproductionSteps,
          expectedResult,
          actualResult,
          blocking,
          extraExplanation,
          route,
          language,
          appCommitSha,
          browser,
          operatingSystem,
          screenWidth,
          screenHeight,
          nowIso,
          nowIso
        )
        .run();

    const findingId =
      TestFindings
        .normalizePositiveInteger(
          insertResult
            ?.meta
            ?.last_row_id
        );

    if (!findingId) {

      App.logError(
        "test_finding_insert_missing_id",
        new Error(
          "missing_last_row_id"
        ),
        {
          actor_user_id:
            authorUserId,
        }
      );

      return {
        error:
          "finding_create_failed"
      };
    }

    try {

      await ctx.env.OPS_DB
        .prepare(`
          INSERT INTO test_finding_events (
            finding_id,
            actor_user_id,
            actor_nick,
            actor_roles_json,
            event_type,
            from_status,
            to_status,
            reason_code,
            comment,
            created_at
          )
          VALUES (
            ?,
            ?,
            ?,
            ?,
            'created',
            NULL,
            'NEW',
            NULL,
            NULL,
            ?
          )
        `)
        .bind(
          findingId,
          authorUserId,
          authorNick,
          rolesJson,
          nowIso
        )
        .run();

    } catch (eventError) {

      let cleanupSucceeded =
        false;

      try {

        await ctx.env.OPS_DB
          .prepare(`
            DELETE FROM test_findings
            WHERE id = ?
              AND author_user_id = ?
              AND author_nick = ?
              AND status = 'NEW'
          `)
          .bind(
            findingId,
            authorUserId,
            authorNick
          )
          .run();

        const remaining =
          await ctx.env.OPS_DB
            .prepare(`
              SELECT id
              FROM test_findings
              WHERE id = ?
              LIMIT 1
            `)
            .bind(
              findingId
            )
            .first();

        cleanupSucceeded =
          !remaining;

      } catch (cleanupError) {

        App.logError(
          "test_finding_create_cleanup_failed",
          cleanupError,
          {
            finding_id:
              findingId,
            actor_user_id:
              authorUserId,
          }
        );
      }

      App.logError(
        "test_finding_event_insert_failed",
        eventError,
        {
          finding_id:
            findingId,
          actor_user_id:
            authorUserId,
          compensating_cleanup:
            cleanupSucceeded,
        }
      );

      return {
        error:
          cleanupSucceeded
            ? "finding_create_failed"
            : "finding_create_inconsistent"
      };
    }

    const created =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_findings
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          findingId
        )
        .first();

    if (!created) {
      return {
        error:
          "finding_created_but_reload_failed"
      };
    }

    return {
      ok: true,
      finding:
        TestFindings
          .normalizeFindingRow(
            created
          ),
    };
  }
);


// =========================
// TEST FINDINGS — TESTER OWN LIST
// PR-6K.1C.3
//
// A tester can see only findings created by the same
// authenticated user ID AND the same Nick snapshot.
// =========================

Router.register(
  "GET",
  "/api/test/findings",
  async (ctx) => {

    if (
      !TestFindings
        .isTestEnvironment(
          ctx
        )
    ) {
      return {
        error: "forbidden"
      };
    }

    const user =
      await Auth.requireUser(
        ctx
      );

    if (!user) {
      return {
        error: "unauthorized"
      };
    }

    if (
      !TestFindings
        .hasOpsDatabase(
          ctx.env
        )
    ) {
      return {
        error:
          "findings_storage_unavailable"
      };
    }

    const userId =
      TestFindings
        .normalizePositiveInteger(
          user.user_id
        );

    const nick =
      String(
        user.nick ||
        ""
      ).trim();

    if (
      !userId ||
      !nick
    ) {
      return {
        error:
          "authenticated_user_identity_invalid"
      };
    }

    const result =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_findings
          WHERE author_user_id = ?
            AND author_nick = ?
          ORDER BY
            datetime(created_at) DESC,
            id DESC
        `)
        .bind(
          userId,
          nick
        )
        .all();

    return {
      ok: true,
      findings:
        (result.results || [])
          .map(
            (row) =>
              TestFindings
                .normalizeFindingRow(
                  row
                )
          ),
    };
  }
);


// =========================
// TEST FINDINGS — TESTER OWN DETAIL
// PR-6K.1C.3
//
// Ownership is checked using both user_id and Nick.
// Other testers' findings are not disclosed.
// =========================

Router.register(
  "GET",
  "/api/test/finding",
  async (ctx) => {

    if (
      !TestFindings
        .isTestEnvironment(
          ctx
        )
    ) {
      return {
        error: "forbidden"
      };
    }

    const user =
      await Auth.requireUser(
        ctx
      );

    if (!user) {
      return {
        error: "unauthorized"
      };
    }

    if (
      !TestFindings
        .hasOpsDatabase(
          ctx.env
        )
    ) {
      return {
        error:
          "findings_storage_unavailable"
      };
    }

    const findingId =
      TestFindings
        .normalizePositiveInteger(
          ctx.url
            .searchParams
            .get("id")
        );

    if (!findingId) {
      return {
        error:
          "invalid_finding_id"
      };
    }

    const finding =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_findings
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          findingId
        )
        .first();

    if (
      !finding ||
      !TestFindings
        .isOwner(
          finding,
          user
        )
    ) {
      return {
        error:
          "finding_not_found"
      };
    }

    const [
      eventsResult,
      retestsResult,
    ] =
      await Promise.all([
        ctx.env.OPS_DB
          .prepare(`
            SELECT *
            FROM test_finding_events
            WHERE finding_id = ?
            ORDER BY
              datetime(created_at) ASC,
              id ASC
          `)
          .bind(
            findingId
          )
          .all(),

        ctx.env.OPS_DB
          .prepare(`
            SELECT *
            FROM test_finding_retests
            WHERE finding_id = ?
            ORDER BY
              datetime(assigned_at) ASC,
              id ASC
          `)
          .bind(
            findingId
          )
          .all(),
      ]);

    return {
      ok: true,

      finding:
        TestFindings
          .normalizeFindingRow(
            finding
          ),

      events:
        (eventsResult.results || [])
          .map(
            (row) =>
              TestFindings
                .normalizeEventRow(
                  row
                )
          ),

      retests:
        (retestsResult.results || [])
          .map(
            (row) =>
              TestFindings
                .normalizeRetestRow(
                  row
                )
          ),
    };
  }
);


// =========================
// TEST FINDINGS — ADMIN REGISTER
// PR-6K.1C.4A
//
// TEST only.
// Administrator can read the complete findings register.
// Query construction uses only fixed SQL fragments;
// all user-supplied values are bound parameters.
// =========================

Router.register(
  "GET",
  "/api/admin/test/findings",
  async (ctx) => {

    if (
      !TestFindings
        .isTestEnvironment(
          ctx
        )
    ) {
      return {
        error: "forbidden"
      };
    }

    const admin =
      await Auth.requireAdmin(
        ctx
      );

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    if (
      !TestFindings
        .hasOpsDatabase(
          ctx.env
        )
    ) {
      return {
        error:
          "findings_storage_unavailable"
      };
    }

    const params =
      ctx.url.searchParams;

    const where = [];
    const bindings = [];

    // -------------------------
    // Finding number / ID
    // -------------------------

    const numberRaw =
      String(
        params.get("number") ||
        params.get("id") ||
        ""
      ).trim();

    if (numberRaw) {

      const numberMatch =
        numberRaw.match(
          /^(?:MVX-F-)?0*([1-9][0-9]*)$/i
        );

      if (!numberMatch) {
        return {
          error:
            "invalid_finding_number"
        };
      }

      const findingId =
        TestFindings
          .normalizePositiveInteger(
            numberMatch[1]
          );

      if (!findingId) {
        return {
          error:
            "invalid_finding_number"
        };
      }

      where.push(
        "id = ?"
      );

      bindings.push(
        findingId
      );
    }

    // -------------------------
    // Status
    // -------------------------

    const statusRaw =
      String(
        params.get("status") ||
        ""
      ).trim();

    if (statusRaw) {

      const status =
        TestFindings
          .normalizeStatus(
            statusRaw
          );

      if (!status) {
        return {
          error:
            "invalid_finding_status"
        };
      }

      where.push(
        "status = ?"
      );

      bindings.push(
        status
      );
    }

    // -------------------------
    // Finding type
    // -------------------------

    const typeRaw =
      String(
        params.get("type") ||
        ""
      ).trim();

    if (typeRaw) {

      const findingType =
        TestFindings
          .normalizeFindingType(
            typeRaw
          );

      if (!findingType) {
        return {
          error:
            "invalid_finding_type"
        };
      }

      where.push(
        "finding_type = ?"
      );

      bindings.push(
        findingType
      );
    }

    // -------------------------
    // Tester
    // Accept:
    // - numeric user ID
    // - Nick substring
    // -------------------------

    const testerRaw =
      String(
        params.get("tester") ||
        ""
      ).trim();

    if (testerRaw) {

      if (
        /^[1-9][0-9]*$/
          .test(
            testerRaw
          )
      ) {

        const testerId =
          TestFindings
            .normalizePositiveInteger(
              testerRaw
            );

        where.push(
          "author_user_id = ?"
        );

        bindings.push(
          testerId
        );

      } else {

        if (
          testerRaw.length > 120
        ) {
          return {
            error:
              "invalid_tester_filter"
          };
        }

        where.push(
          "LOWER(author_nick) LIKE LOWER(?)"
        );

        bindings.push(
          `%${testerRaw}%`
        );
      }
    }

    // -------------------------
    // Role snapshot
    // Stored JSON is produced by JSON.stringify()
    // from normalized role strings.
    // -------------------------

    const roleRaw =
      String(
        params.get("role") ||
        ""
      ).trim();

    if (roleRaw) {

      if (
        !/^[a-z_]{1,64}$/i
          .test(
            roleRaw
          )
      ) {
        return {
          error:
            "invalid_role_filter"
        };
      }

      where.push(
        "author_roles_json LIKE ?"
      );

      bindings.push(
        `%"${roleRaw}"%`
      );
    }

    // -------------------------
    // Route/page substring
    // -------------------------

    const routeRaw =
      String(
        params.get("route") ||
        params.get("page") ||
        ""
      ).trim();

    if (routeRaw) {

      if (
        routeRaw.length > 500
      ) {
        return {
          error:
            "invalid_route_filter"
        };
      }

      where.push(
        "route LIKE ?"
      );

      bindings.push(
        `%${routeRaw}%`
      );
    }

    // -------------------------
    // App version / commit SHA
    // -------------------------

    const versionRaw =
      String(
        params.get("version") ||
        ""
      ).trim();

    if (versionRaw) {

      if (
        !/^[0-9a-f]{7,64}$/i
          .test(
            versionRaw
          )
      ) {
        return {
          error:
            "invalid_version_filter"
        };
      }

      where.push(
        "LOWER(app_commit_sha) LIKE LOWER(?)"
      );

      bindings.push(
        `${versionRaw}%`
      );
    }

    // -------------------------
    // Blocking
    // -------------------------

    const blockingRaw =
      String(
        params.get("blocking") ||
        ""
      ).trim();

    if (blockingRaw) {

      const blocking =
        TestFindings
          .normalizeBooleanFlag(
            blockingRaw
          );

      if (blocking === null) {
        return {
          error:
            "invalid_blocking_filter"
        };
      }

      where.push(
        "blocking = ?"
      );

      bindings.push(
        blocking
      );
    }

    // -------------------------
    // Created date range
    // ISO-style text accepted by SQLite datetime().
    // -------------------------

    const fromRaw =
      String(
        params.get("from") ||
        ""
      ).trim();

    if (fromRaw) {

      if (
        fromRaw.length > 40 ||
        Number.isNaN(
          Date.parse(
            fromRaw
          )
        )
      ) {
        return {
          error:
            "invalid_from_date"
        };
      }

      where.push(
        "datetime(created_at) >= datetime(?)"
      );

      bindings.push(
        fromRaw
      );
    }

    const toRaw =
      String(
        params.get("to") ||
        ""
      ).trim();

    if (toRaw) {

      if (
        toRaw.length > 40 ||
        Number.isNaN(
          Date.parse(
            toRaw
          )
        )
      ) {
        return {
          error:
            "invalid_to_date"
        };
      }

      where.push(
        "datetime(created_at) <= datetime(?)"
      );

      bindings.push(
        toRaw
      );
    }

    // -------------------------
    // Pagination
    // -------------------------

    const requestedLimit =
      params.has("limit")
        ? Number(
            params.get("limit")
          )
        : 50;

    if (
      !Number.isInteger(
        requestedLimit
      ) ||
      requestedLimit < 1 ||
      requestedLimit > 100
    ) {
      return {
        error:
          "invalid_limit"
      };
    }

    const requestedOffset =
      params.has("offset")
        ? Number(
            params.get("offset")
          )
        : 0;

    if (
      !Number.isInteger(
        requestedOffset
      ) ||
      requestedOffset < 0 ||
      requestedOffset >
        1000000
    ) {
      return {
        error:
          "invalid_offset"
      };
    }

    const whereSql =
      where.length
        ? "WHERE " +
          where.join(
            " AND "
          )
        : "";

    const listSql = `
      SELECT *
      FROM test_findings
      ${whereSql}
      ORDER BY
        datetime(created_at) DESC,
        id DESC
      LIMIT ?
      OFFSET ?
    `;

    const countSql = `
      SELECT
        COUNT(*) AS total
      FROM test_findings
      ${whereSql}
    `;

    const listStatement =
      ctx.env.OPS_DB
        .prepare(
          listSql
        )
        .bind(
          ...bindings,
          requestedLimit,
          requestedOffset
        );

    const countStatement =
      ctx.env.OPS_DB
        .prepare(
          countSql
        )
        .bind(
          ...bindings
        );

    const [
      result,
      countRow,
    ] =
      await Promise.all([
        listStatement.all(),
        countStatement.first(),
      ]);

    return {
      ok: true,

      total:
        Number(
          countRow?.total ||
          0
        ),

      limit:
        requestedLimit,

      offset:
        requestedOffset,

      findings:
        (result.results || [])
          .map(
            (row) =>
              TestFindings
                .normalizeFindingRow(
                  row
                )
          ),
    };
  }
);


// =========================
// TEST FINDINGS — ADMIN DETAIL
// PR-6K.1C.4A
//
// Full finding record plus complete event and retest history.
// =========================

Router.register(
  "GET",
  "/api/admin/test/finding",
  async (ctx) => {

    if (
      !TestFindings
        .isTestEnvironment(
          ctx
        )
    ) {
      return {
        error: "forbidden"
      };
    }

    const admin =
      await Auth.requireAdmin(
        ctx
      );

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    if (
      !TestFindings
        .hasOpsDatabase(
          ctx.env
        )
    ) {
      return {
        error:
          "findings_storage_unavailable"
      };
    }

    const findingId =
      TestFindings
        .normalizePositiveInteger(
          ctx.url
            .searchParams
            .get("id")
        );

    if (!findingId) {
      return {
        error:
          "invalid_finding_id"
      };
    }

    const finding =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_findings
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          findingId
        )
        .first();

    if (!finding) {
      return {
        error:
          "finding_not_found"
      };
    }

    const [
      eventsResult,
      retestsResult,
    ] =
      await Promise.all([
        ctx.env.OPS_DB
          .prepare(`
            SELECT *
            FROM test_finding_events
            WHERE finding_id = ?
            ORDER BY
              datetime(created_at) ASC,
              id ASC
          `)
          .bind(
            findingId
          )
          .all(),

        ctx.env.OPS_DB
          .prepare(`
            SELECT *
            FROM test_finding_retests
            WHERE finding_id = ?
            ORDER BY
              datetime(assigned_at) ASC,
              id ASC
          `)
          .bind(
            findingId
          )
          .all(),
      ]);

    return {
      ok: true,

      finding:
        TestFindings
          .normalizeFindingRow(
            finding
          ),

      events:
        (eventsResult.results || [])
          .map(
            (row) =>
              TestFindings
                .normalizeEventRow(
                  row
                )
          ),

      retests:
        (retestsResult.results || [])
          .map(
            (row) =>
              TestFindings
                .normalizeRetestRow(
                  row
                )
          ),
    };
  }
);


// =========================
// TEST FINDINGS — ADMIN STATUS WORKFLOW
// PR-6K.1C.4B
//
// General Admin lifecycle transitions.
//
// NEEDS_INFO entry is intentionally handled by
// /api/admin/test/finding/request-info.
//
// NEEDS_INFO -> NEW is intentionally handled by
// /api/test/finding/info.
//
// HOLD resume is allowed only to the exact status from
// which the finding entered HOLD.
// =========================

Router.register(
  "POST",
  "/api/admin/test/finding/status",
  async (ctx) => {

    if (
      !TestFindings
        .isTestEnvironment(
          ctx
        )
    ) {
      return {
        error: "forbidden"
      };
    }

    const admin =
      await Auth.requireAdmin(
        ctx
      );

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    if (
      !TestFindings
        .hasOpsDatabase(
          ctx.env
        )
    ) {
      return {
        error:
          "findings_storage_unavailable"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => null);

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      return {
        error:
          "invalid_request_body"
      };
    }

    const findingId =
      TestFindings
        .normalizePositiveInteger(
          body.finding_id
        );

    if (!findingId) {
      return {
        error:
          "invalid_finding_id"
      };
    }

    const targetStatus =
      TestFindings
        .normalizeStatus(
          body.status
        );

    if (!targetStatus) {
      return {
        error:
          "invalid_finding_status"
      };
    }

    const finding =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_findings
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          findingId
        )
        .first();

    if (!finding) {
      return {
        error:
          "finding_not_found"
      };
    }

    const currentStatus =
      TestFindings
        .normalizeStatus(
          finding.status
        );

    if (!currentStatus) {
      return {
        error:
          "finding_status_invalid"
      };
    }

    if (
      targetStatus ===
        "NEEDS_INFO"
    ) {
      return {
        error:
          "use_request_info_endpoint"
      };
    }

    // NEW is reachable by Admin only as an exact HOLD resume.
    if (
      targetStatus === "NEW" &&
      currentStatus !== "HOLD"
    ) {
      return {
        error:
          "invalid_status_transition"
      };
    }

    let holdResumeStatus =
      null;

    if (
      currentStatus === "HOLD" &&
      targetStatus !== "CLOSED"
    ) {

      const holdEvent =
        await ctx.env.OPS_DB
          .prepare(`
            SELECT
              from_status,
              to_status
            FROM test_finding_events
            WHERE finding_id = ?
              AND event_type = 'status_changed'
              AND to_status = 'HOLD'
            ORDER BY
              id DESC
            LIMIT 1
          `)
          .bind(
            findingId
          )
          .first();

      holdResumeStatus =
        TestFindings
          .normalizeStatus(
            holdEvent?.from_status
          );

      if (
        !holdResumeStatus ||
        targetStatus !==
          holdResumeStatus
      ) {
        return {
          error:
            "invalid_hold_resume_status"
        };
      }
    }

    if (
      !TestFindings
        .canAdminTransition(
          currentStatus,
          targetStatus
        )
    ) {
      return {
        error:
          "invalid_status_transition"
      };
    }

    // VERIFIED requires a completed PASS retest.
    if (
      targetStatus ===
        "VERIFIED"
    ) {

      const latestRetest =
        await ctx.env.OPS_DB
          .prepare(`
            SELECT
              outcome,
              completed_at
            FROM test_finding_retests
            WHERE finding_id = ?
            ORDER BY
              id DESC
            LIMIT 1
          `)
          .bind(
            findingId
          )
          .first();

      if (
        !latestRetest ||
        !latestRetest.completed_at ||
        latestRetest.outcome !==
          "PASS"
      ) {
        return {
          error:
            "passing_retest_required"
        };
      }
    }

    let reasonCode =
      null;

    let reasonText =
      null;

    if (
      targetStatus ===
        "HOLD"
    ) {

      reasonCode =
        "hold";

      reasonText =
        TestFindings
          .normalizeText(
            body.reason_text,
            {
              required: true,
              maxLength: 4000,
            }
          );

      if (!reasonText) {
        return {
          error:
            "hold_reason_required"
        };
      }

    } else if (
      targetStatus ===
        "CLOSED"
    ) {

      reasonCode =
        TestFindings
          .normalizeCloseReasonCode(
            body.reason_code
          );

      if (!reasonCode) {
        return {
          error:
            "close_reason_required"
        };
      }

      if (
        body.reason_text !==
          null &&
        body.reason_text !==
          undefined &&
        String(
          body.reason_text
        ).trim() !== ""
      ) {

        reasonText =
          TestFindings
            .normalizeText(
              body.reason_text,
              {
                maxLength: 4000,
              }
            );

        if (!reasonText) {
          return {
            error:
              "invalid_reason_text"
          };
        }
      }
    }

    let comment =
      null;

    if (
      body.comment !== null &&
      body.comment !== undefined &&
      String(
        body.comment
      ).trim() !== ""
    ) {

      comment =
        TestFindings
          .normalizeText(
            body.comment,
            {
              maxLength: 4000,
            }
          );

      if (!comment) {
        return {
          error:
            "invalid_status_comment"
        };
      }
    }

    const result =
      await TestFindings
        .applyStatusChange({
          env:
            ctx.env,

          finding,

          actor:
            admin,

          toStatus:
            targetStatus,

          eventType:
            "status_changed",

          reasonCode,

          reasonText,

          comment,
        });

    if (!result.ok) {
      return {
        error:
          result.error
      };
    }

    return {
      ok: true,
      finding:
        result.finding,
    };
  }
);


// =========================
// TEST FINDINGS — ADMIN REQUEST INFO
// PR-6K.1C.4B
//
// NEW -> NEEDS_INFO.
// The request text is preserved both as current status reason
// and in the immutable event history.
// =========================

Router.register(
  "POST",
  "/api/admin/test/finding/request-info",
  async (ctx) => {

    if (
      !TestFindings
        .isTestEnvironment(
          ctx
        )
    ) {
      return {
        error: "forbidden"
      };
    }

    const admin =
      await Auth.requireAdmin(
        ctx
      );

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    if (
      !TestFindings
        .hasOpsDatabase(
          ctx.env
        )
    ) {
      return {
        error:
          "findings_storage_unavailable"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => null);

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      return {
        error:
          "invalid_request_body"
      };
    }

    const findingId =
      TestFindings
        .normalizePositiveInteger(
          body.finding_id
        );

    if (!findingId) {
      return {
        error:
          "invalid_finding_id"
      };
    }

    const requestText =
      TestFindings
        .normalizeText(
          body.request,
          {
            required: true,
            maxLength: 8000,
          }
        );

    if (!requestText) {
      return {
        error:
          "information_request_required"
      };
    }

    const finding =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_findings
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          findingId
        )
        .first();

    if (!finding) {
      return {
        error:
          "finding_not_found"
      };
    }

    if (
      finding.status !==
        "NEW"
    ) {
      return {
        error:
          "information_request_requires_new_status"
      };
    }

    const result =
      await TestFindings
        .applyStatusChange({
          env:
            ctx.env,

          finding,

          actor:
            admin,

          toStatus:
            "NEEDS_INFO",

          eventType:
            "info_requested",

          reasonCode:
            "needs_info",

          reasonText:
            requestText,

          comment:
            requestText,
        });

    if (!result.ok) {
      return {
        error:
          result.error
      };
    }

    return {
      ok: true,
      finding:
        result.finding,
    };
  }
);


// =========================
// TEST FINDINGS — TESTER ADDITIONAL INFO
// PR-6K.1C.4B
//
// Only the original author may answer.
// NEEDS_INFO -> NEW.
// The tester's information is stored in event history.
// =========================

Router.register(
  "POST",
  "/api/test/finding/info",
  async (ctx) => {

    if (
      !TestFindings
        .isTestEnvironment(
          ctx
        )
    ) {
      return {
        error: "forbidden"
      };
    }

    const user =
      await Auth.requireUser(
        ctx
      );

    if (!user) {
      return {
        error:
          "unauthorized"
      };
    }

    if (
      !TestFindings
        .hasOpsDatabase(
          ctx.env
        )
    ) {
      return {
        error:
          "findings_storage_unavailable"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => null);

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      return {
        error:
          "invalid_request_body"
      };
    }

    const findingId =
      TestFindings
        .normalizePositiveInteger(
          body.finding_id
        );

    if (!findingId) {
      return {
        error:
          "invalid_finding_id"
      };
    }

    const information =
      TestFindings
        .normalizeText(
          body.information,
          {
            required: true,
            maxLength: 8000,
          }
        );

    if (!information) {
      return {
        error:
          "additional_information_required"
      };
    }

    const finding =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_findings
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          findingId
        )
        .first();

    if (
      !finding ||
      !TestFindings
        .isOwner(
          finding,
          user
        )
    ) {
      return {
        error:
          "finding_not_found"
      };
    }

    if (
      finding.status !==
        "NEEDS_INFO"
    ) {
      return {
        error:
          "finding_not_waiting_for_information"
      };
    }

    const result =
      await TestFindings
        .applyStatusChange({
          env:
            ctx.env,

          finding,

          actor:
            user,

          toStatus:
            "NEW",

          eventType:
            "info_added",

          reasonCode:
            null,

          reasonText:
            null,

          comment:
            information,
        });

    if (!result.ok) {
      return {
        error:
          result.error
      };
    }

    return {
      ok: true,
      finding:
        result.finding,
    };
  }
);


// =========================
// TEST FINDINGS — ADMIN RETEST ASSIGNMENT
// PR-6K.1C.5B
//
// Preconditions:
// - TEST only
// - Admin only
// - finding must be READY_FOR_RETEST
// - assignee must exist and be active
// - assignee must have resident or owner role
// - only one active retest per finding
// =========================

Router.register(
  "POST",
  "/api/admin/test/finding/retest",
  async (ctx) => {

    if (
      !TestFindings
        .isTestEnvironment(
          ctx
        )
    ) {
      return {
        error: "forbidden"
      };
    }

    const admin =
      await Auth.requireAdmin(
        ctx
      );

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    if (
      !TestFindings
        .hasOpsDatabase(
          ctx.env
        )
    ) {
      return {
        error:
          "findings_storage_unavailable"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => null);

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      return {
        error:
          "invalid_request_body"
      };
    }

    const findingId =
      TestFindings
        .normalizePositiveInteger(
          body.finding_id
        );

    const assignedUserId =
      TestFindings
        .normalizePositiveInteger(
          body.assigned_user_id
        );

    if (!findingId) {
      return {
        error:
          "invalid_finding_id"
      };
    }

    if (!assignedUserId) {
      return {
        error:
          "invalid_retest_assignee"
      };
    }

    let assignmentComment =
      null;

    if (
      body.comment !== null &&
      body.comment !== undefined &&
      String(
        body.comment
      ).trim() !== ""
    ) {

      assignmentComment =
        TestFindings
          .normalizeText(
            body.comment,
            {
              maxLength: 4000,
            }
          );

      if (!assignmentComment) {
        return {
          error:
            "invalid_retest_assignment_comment"
        };
      }
    }

    const finding =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_findings
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          findingId
        )
        .first();

    if (!finding) {
      return {
        error:
          "finding_not_found"
      };
    }

    if (
      finding.status !==
        "READY_FOR_RETEST"
    ) {
      return {
        error:
          "retest_requires_ready_status"
      };
    }

    const assignee =
      await ctx.env.DB
        .prepare(`
          SELECT
            u.id,
            u.nick,
            u.is_active,

            EXISTS (
              SELECT 1
              FROM user_roles ur
              INNER JOIN roles r
                ON r.id = ur.role_id
              WHERE ur.user_id = u.id
                AND r.name IN (
                  'resident',
                  'owner'
                )
            ) AS tester_role

          FROM users u
          WHERE u.id = ?
          LIMIT 1
        `)
        .bind(
          assignedUserId
        )
        .first();

    if (
      !assignee ||
      Number(
        assignee.is_active
      ) !== 1 ||
      Number(
        assignee.tester_role
      ) !== 1
    ) {
      return {
        error:
          "retest_assignee_not_eligible"
      };
    }

    const activeRetest =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT
            id
          FROM test_finding_retests
          WHERE finding_id = ?
            AND completed_at IS NULL
          LIMIT 1
        `)
        .bind(
          findingId
        )
        .first();

    if (activeRetest) {
      return {
        error:
          "active_retest_exists"
      };
    }

    const nowIso =
      TestFindings
        .nowIso();

    let insertedRetestId =
      null;

    try {

      const insertResult =
        await ctx.env.OPS_DB
          .prepare(`
            INSERT INTO test_finding_retests (
              finding_id,
              assigned_user_id,
              assigned_nick,
              assigned_by_user_id,
              assigned_by_nick,
              outcome,
              comment,
              assigned_at,
              completed_at
            )
            VALUES (
              ?,
              ?,
              ?,
              ?,
              ?,
              NULL,
              NULL,
              ?,
              NULL
            )
          `)
          .bind(
            findingId,
            assignedUserId,
            assignee.nick,
            admin.user_id,
            admin.nick,
            nowIso
          )
          .run();

      insertedRetestId =
        TestFindings
          .normalizePositiveInteger(
            insertResult
              ?.meta
              ?.last_row_id
          );

    } catch (error) {

      const concurrentActive =
        await ctx.env.OPS_DB
          .prepare(`
            SELECT id
            FROM test_finding_retests
            WHERE finding_id = ?
              AND completed_at IS NULL
            LIMIT 1
          `)
          .bind(
            findingId
          )
          .first();

      if (concurrentActive) {
        return {
          error:
            "active_retest_exists"
        };
      }

      App.logError(
        "test_finding_retest_assignment_failed",
        error,
        {
          finding_id:
            findingId,
          assigned_user_id:
            assignedUserId,
        }
      );

      return {
        error:
          "retest_assignment_failed"
      };
    }

    if (!insertedRetestId) {
      return {
        error:
          "retest_assignment_failed"
      };
    }

    const eventResult =
      await TestFindings
        .insertEvent({
          env:
            ctx.env,

          findingId,

          actor:
            admin,

          eventType:
            "retest_assigned",

          fromStatus:
            "READY_FOR_RETEST",

          toStatus:
            null,

          reasonCode:
            null,

          comment:
            assignmentComment,
        });

    if (!eventResult.ok) {

      let rollbackSucceeded =
        false;

      try {

        const rollbackResult =
          await ctx.env.OPS_DB
            .prepare(`
              DELETE FROM test_finding_retests
              WHERE id = ?
                AND finding_id = ?
                AND completed_at IS NULL
                AND outcome IS NULL
            `)
            .bind(
              insertedRetestId,
              findingId
            )
            .run();

        rollbackSucceeded =
          Number(
            rollbackResult
              ?.meta
              ?.changes ||
            0
          ) === 1;

      } catch (rollbackError) {

        App.logError(
          "test_finding_retest_assignment_rollback_failed",
          rollbackError,
          {
            finding_id:
              findingId,
            retest_id:
              insertedRetestId,
          }
        );
      }

      return {
        error:
          rollbackSucceeded
            ? "retest_assignment_failed"
            : "retest_assignment_inconsistent"
      };
    }

    const retest =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_finding_retests
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          insertedRetestId
        )
        .first();

    if (!retest) {
      return {
        error:
          "retest_assigned_but_reload_failed"
      };
    }

    return {
      ok: true,

      retest:
        TestFindings
          .normalizeRetestRow(
            retest
          ),
    };
  }
);


// =========================
// TEST FINDINGS — ASSIGNED RETESTS
// PR-6K.1C.5B
//
// Returns all retests assigned to current tester,
// newest first, with sufficient finding context
// to perform the retest.
// =========================

Router.register(
  "GET",
  "/api/test/retests",
  async (ctx) => {

    if (
      !TestFindings
        .isTestEnvironment(
          ctx
        )
    ) {
      return {
        error: "forbidden"
      };
    }

    const user =
      await Auth.requireUser(
        ctx
      );

    if (!user) {
      return {
        error:
          "unauthorized"
      };
    }

    if (
      !TestFindings
        .canUseMode(
          user,
          "resident"
        )
    ) {
      return {
        error:
          "forbidden"
      };
    }

    if (
      !TestFindings
        .hasOpsDatabase(
          ctx.env
        )
    ) {
      return {
        error:
          "findings_storage_unavailable"
      };
    }

    const result =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT
            r.id,
            r.finding_id,
            r.assigned_user_id,
            r.assigned_nick,
            r.assigned_by_user_id,
            r.assigned_by_nick,
            r.outcome,
            r.comment,
            r.assigned_at,
            r.completed_at,

            f.title AS finding_title,
            f.finding_type AS finding_type,
            f.reproduction_steps AS finding_reproduction_steps,
            f.expected_result AS finding_expected_result,
            f.actual_result AS finding_actual_result,
            f.extra_explanation AS finding_extra_explanation,
            f.blocking AS finding_blocking,
            f.route AS finding_route,
            f.language AS finding_language,
            f.app_commit_sha AS finding_app_commit_sha,
            f.status AS finding_status

          FROM test_finding_retests r
          INNER JOIN test_findings f
            ON f.id = r.finding_id

          WHERE r.assigned_user_id = ?

          ORDER BY
            CASE
              WHEN r.completed_at IS NULL
                THEN 0
              ELSE 1
            END ASC,
            datetime(r.assigned_at) DESC,
            r.id DESC
        `)
        .bind(
          user.user_id
        )
        .all();

    const retests =
      (result.results || [])
        .map(
          (row) => {

            const normalized =
              TestFindings
                .normalizeRetestRow(
                  row
                );

            return {
              ...normalized,

              active:
                row.completed_at == null,

              finding: {
                id:
                  TestFindings
                    .normalizePositiveInteger(
                      row.finding_id
                    ),

                display_id:
                  TestFindings
                    .displayId(
                      row.finding_id
                    ),

                title:
                  row.finding_title ||
                  "",

                finding_type:
                  row.finding_type ||
                  null,

                reproduction_steps:
                  row.finding_reproduction_steps ||
                  "",

                expected_result:
                  row.finding_expected_result ||
                  "",

                actual_result:
                  row.finding_actual_result ||
                  "",

                extra_explanation:
                  row.finding_extra_explanation ||
                  null,

                blocking:
                  Boolean(
                    Number(
                      row.finding_blocking
                    )
                  ),

                route:
                  row.finding_route ||
                  null,

                language:
                  row.finding_language ||
                  null,

                app_commit_sha:
                  row.finding_app_commit_sha ||
                  null,

                status:
                  row.finding_status ||
                  null,
              },
            };
          }
        );

    return {
      ok: true,
      retests,
    };
  }
);


// =========================
// TEST FINDINGS — RETEST RESULT
// PR-6K.1C.5B
//
// Only assigned tester may submit.
//
// PASS:
//   completes retest;
//   finding remains READY_FOR_RETEST;
//   Admin must separately set VERIFIED.
//
// FAIL:
//   completes retest;
//   finding returns to IN_PROGRESS;
//   audit event records the status transition.
// =========================

Router.register(
  "POST",
  "/api/test/retest",
  async (ctx) => {

    if (
      !TestFindings
        .isTestEnvironment(
          ctx
        )
    ) {
      return {
        error: "forbidden"
      };
    }

    const user =
      await Auth.requireUser(
        ctx
      );

    if (!user) {
      return {
        error:
          "unauthorized"
      };
    }

    if (
      !TestFindings
        .canUseMode(
          user,
          "resident"
        )
    ) {
      return {
        error:
          "forbidden"
      };
    }

    if (
      !TestFindings
        .hasOpsDatabase(
          ctx.env
        )
    ) {
      return {
        error:
          "findings_storage_unavailable"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => null);

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      return {
        error:
          "invalid_request_body"
      };
    }

    const retestId =
      TestFindings
        .normalizePositiveInteger(
          body.retest_id
        );

    if (!retestId) {
      return {
        error:
          "invalid_retest_id"
      };
    }

    const outcome =
      TestFindings
        .normalizeRetestOutcome(
          body.outcome
        );

    if (!outcome) {
      return {
        error:
          "invalid_retest_outcome"
      };
    }

    const comment =
      TestFindings
        .normalizeText(
          body.comment,
          {
            required: true,
            maxLength: 8000,
          }
        );

    if (!comment) {
      return {
        error:
          "retest_comment_required"
      };
    }

    const retest =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT
            r.*,

            f.status AS finding_status,
            f.status_reason_code AS finding_status_reason_code,
            f.status_reason_text AS finding_status_reason_text,
            f.updated_at AS finding_updated_at

          FROM test_finding_retests r
          INNER JOIN test_findings f
            ON f.id = r.finding_id

          WHERE r.id = ?
          LIMIT 1
        `)
        .bind(
          retestId
        )
        .first();

    if (
      !retest ||
      Number(
        retest.assigned_user_id
      ) !==
        Number(
          user.user_id
        )
    ) {
      return {
        error:
          "retest_not_found"
      };
    }

    if (
      retest.completed_at !==
        null ||
      retest.outcome !==
        null
    ) {
      return {
        error:
          "retest_already_completed"
      };
    }

    if (
      retest.finding_status !==
        "READY_FOR_RETEST"
    ) {
      return {
        error:
          "finding_not_ready_for_retest"
      };
    }

    const nowIso =
      TestFindings
        .nowIso();

    const previousComment =
      retest.comment ||
      null;

    const completeResult =
      await ctx.env.OPS_DB
        .prepare(`
          UPDATE test_finding_retests
          SET
            outcome = ?,
            comment = ?,
            completed_at = ?
          WHERE id = ?
            AND assigned_user_id = ?
            AND completed_at IS NULL
            AND outcome IS NULL
        `)
        .bind(
          outcome,
          comment,
          nowIso,
          retestId,
          user.user_id
        )
        .run();

    if (
      Number(
        completeResult
          ?.meta
          ?.changes ||
        0
      ) !== 1
    ) {
      return {
        error:
          "retest_state_changed"
      };
    }

    if (outcome === "PASS") {

      const eventResult =
        await TestFindings
          .insertEvent({
            env:
              ctx.env,

            findingId:
              retest.finding_id,

            actor:
              user,

            eventType:
              "retest_pass",

            fromStatus:
              "READY_FOR_RETEST",

            toStatus:
              null,

            reasonCode:
              null,

            comment,
          });

      if (!eventResult.ok) {

        let rollbackSucceeded =
          false;

        try {

          const rollbackResult =
            await ctx.env.OPS_DB
              .prepare(`
                UPDATE test_finding_retests
                SET
                  outcome = NULL,
                  comment = ?,
                  completed_at = NULL
                WHERE id = ?
                  AND assigned_user_id = ?
                  AND outcome = 'PASS'
                  AND completed_at = ?
              `)
              .bind(
                previousComment,
                retestId,
                user.user_id,
                nowIso
              )
              .run();

          rollbackSucceeded =
            Number(
              rollbackResult
                ?.meta
                ?.changes ||
              0
            ) === 1;

        } catch (rollbackError) {

          App.logError(
            "test_finding_retest_pass_rollback_failed",
            rollbackError,
            {
              retest_id:
                retestId,
              finding_id:
                retest.finding_id,
            }
          );
        }

        return {
          error:
            rollbackSucceeded
              ? "retest_completion_failed"
              : "retest_completion_inconsistent"
        };
      }

    } else {

      if (
        !TestFindings
          .canRetestFailReturn(
            retest.finding_status
          )
      ) {

        await ctx.env.OPS_DB
          .prepare(`
            UPDATE test_finding_retests
            SET
              outcome = NULL,
              comment = ?,
              completed_at = NULL
            WHERE id = ?
              AND assigned_user_id = ?
              AND outcome = 'FAIL'
              AND completed_at = ?
          `)
          .bind(
            previousComment,
            retestId,
            user.user_id,
            nowIso
          )
          .run();

        return {
          error:
            "retest_fail_transition_not_allowed"
        };
      }

      const findingForChange = {
        id:
          retest.finding_id,

        status:
          retest.finding_status,

        status_reason_code:
          retest.finding_status_reason_code,

        status_reason_text:
          retest.finding_status_reason_text,

        updated_at:
          retest.finding_updated_at,
      };

      const statusResult =
        await TestFindings
          .applyStatusChange({
            env:
              ctx.env,

            finding:
              findingForChange,

            actor:
              user,

            toStatus:
              "IN_PROGRESS",

            eventType:
              "retest_fail",

            reasonCode:
              null,

            reasonText:
              null,

            comment,
          });

      if (!statusResult.ok) {

        let rollbackSucceeded =
          false;

        try {

          const rollbackResult =
            await ctx.env.OPS_DB
              .prepare(`
                UPDATE test_finding_retests
                SET
                  outcome = NULL,
                  comment = ?,
                  completed_at = NULL
                WHERE id = ?
                  AND assigned_user_id = ?
                  AND outcome = 'FAIL'
                  AND completed_at = ?
              `)
              .bind(
                previousComment,
                retestId,
                user.user_id,
                nowIso
              )
              .run();

          rollbackSucceeded =
            Number(
              rollbackResult
                ?.meta
                ?.changes ||
              0
            ) === 1;

        } catch (rollbackError) {

          App.logError(
            "test_finding_retest_fail_rollback_failed",
            rollbackError,
            {
              retest_id:
                retestId,
              finding_id:
                retest.finding_id,
            }
          );
        }

        return {
          error:
            rollbackSucceeded
              ? statusResult.error
              : "retest_completion_inconsistent"
        };
      }
    }

    const completedRetest =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_finding_retests
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          retestId
        )
        .first();

    const refreshedFinding =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_findings
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          retest.finding_id
        )
        .first();

    if (
      !completedRetest ||
      !refreshedFinding
    ) {
      return {
        error:
          "retest_completed_but_reload_failed"
      };
    }

    return {
      ok: true,

      retest:
        TestFindings
          .normalizeRetestRow(
            completedRetest
          ),

      finding:
        TestFindings
          .normalizeFindingRow(
            refreshedFinding
          ),
    };
  }
);


// =========================
// TEST FINDINGS — IMPLEMENTATION REFERENCES
// PR-6K.1C.6B
//
// Admin-only metadata action.
//
// This endpoint DOES NOT change finding status and
// DOES NOT authorize implementation work.
//
// Code-change authorization continues to be governed
// exclusively by the finding workflow:
// APPROVED authorizes implementation.
//
// Supported metadata:
// - GitHub Issue URL
// - implementation reference (commit / PR / other ref)
//
// Explicit null or empty string clears a field.
// Every actual change creates immutable
// implementation_updated history.
// =========================

Router.register(
  "POST",
  "/api/admin/test/finding/implementation",
  async (ctx) => {

    if (
      !TestFindings
        .isTestEnvironment(
          ctx
        )
    ) {
      return {
        error:
          "forbidden"
      };
    }

    const admin =
      await Auth.requireAdmin(
        ctx
      );

    if (!admin) {
      return {
        error:
          "forbidden"
      };
    }

    if (
      !TestFindings
        .hasOpsDatabase(
          ctx.env
        )
    ) {
      return {
        error:
          "findings_storage_unavailable"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => null);

    if (
      !body ||
      typeof body !==
        "object" ||
      Array.isArray(
        body
      )
    ) {
      return {
        error:
          "invalid_request_body"
      };
    }

    const findingId =
      TestFindings
        .normalizePositiveInteger(
          body.finding_id
        );

    if (!findingId) {
      return {
        error:
          "invalid_finding_id"
      };
    }

    const hasGithubIssueUrl =
      Object.prototype
        .hasOwnProperty
        .call(
          body,
          "github_issue_url"
        );

    const hasImplementationRef =
      Object.prototype
        .hasOwnProperty
        .call(
          body,
          "implementation_ref"
        );

    if (
      !hasGithubIssueUrl &&
      !hasImplementationRef
    ) {
      return {
        error:
          "implementation_fields_required"
      };
    }

    const finding =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_findings
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          findingId
        )
        .first();

    if (!finding) {
      return {
        error:
          "finding_not_found"
      };
    }

    const previousGithubIssueUrl =
      finding.github_issue_url ||
      null;

    const previousImplementationRef =
      finding.implementation_ref ||
      null;

    let nextGithubIssueUrl =
      previousGithubIssueUrl;

    let nextImplementationRef =
      previousImplementationRef;

    if (
      hasGithubIssueUrl
    ) {

      const rawGithubIssueUrl =
        body.github_issue_url;

      const clearGithubIssueUrl =
        rawGithubIssueUrl ===
          null ||
        String(
          rawGithubIssueUrl
        ).trim() ===
          "";

      if (
        clearGithubIssueUrl
      ) {

        nextGithubIssueUrl =
          null;

      } else {

        nextGithubIssueUrl =
          TestFindings
            .normalizeGithubIssueUrl(
              rawGithubIssueUrl
            );

        if (
          !nextGithubIssueUrl
        ) {
          return {
            error:
              "invalid_github_issue_url"
          };
        }
      }
    }

    if (
      hasImplementationRef
    ) {

      const rawImplementationRef =
        body.implementation_ref;

      const clearImplementationRef =
        rawImplementationRef ===
          null ||
        String(
          rawImplementationRef
        ).trim() ===
          "";

      if (
        clearImplementationRef
      ) {

        nextImplementationRef =
          null;

      } else {

        nextImplementationRef =
          TestFindings
            .normalizeImplementationRef(
              rawImplementationRef
            );

        if (
          !nextImplementationRef
        ) {
          return {
            error:
              "invalid_implementation_ref"
          };
        }
      }
    }

    if (
      nextGithubIssueUrl ===
        previousGithubIssueUrl &&
      nextImplementationRef ===
        previousImplementationRef
    ) {
      return {
        error:
          "implementation_unchanged"
      };
    }

    const previousUpdatedAt =
      finding.updated_at;

    const nowIso =
      TestFindings
        .nowIso();

    let updateResult;

    try {

      updateResult =
        await ctx.env.OPS_DB
          .prepare(`
            UPDATE test_findings
            SET
              github_issue_url = ?,
              implementation_ref = ?,
              updated_at = ?
            WHERE id = ?
              AND updated_at = ?
              AND (
                (
                  github_issue_url IS NULL
                  AND ? IS NULL
                )
                OR github_issue_url = ?
              )
              AND (
                (
                  implementation_ref IS NULL
                  AND ? IS NULL
                )
                OR implementation_ref = ?
              )
          `)
          .bind(
            nextGithubIssueUrl,
            nextImplementationRef,
            nowIso,
            findingId,
            previousUpdatedAt,

            previousGithubIssueUrl,
            previousGithubIssueUrl,

            previousImplementationRef,
            previousImplementationRef
          )
          .run();

    } catch (error) {

      App.logError(
        "test_finding_implementation_update_failed",
        error,
        {
          finding_id:
            findingId,
        }
      );

      return {
        error:
          "implementation_update_failed"
      };
    }

    if (
      Number(
        updateResult
          ?.meta
          ?.changes ||
        0
      ) !== 1
    ) {
      return {
        error:
          "finding_state_changed"
      };
    }

    const eventPayload =
      JSON.stringify({
        previous: {
          github_issue_url:
            previousGithubIssueUrl,

          implementation_ref:
            previousImplementationRef,
        },

        next: {
          github_issue_url:
            nextGithubIssueUrl,

          implementation_ref:
            nextImplementationRef,
        },
      });

    const eventResult =
      await TestFindings
        .insertEvent({
          env:
            ctx.env,

          findingId,

          actor:
            admin,

          eventType:
            "implementation_updated",

          fromStatus:
            finding.status,

          toStatus:
            null,

          reasonCode:
            null,

          comment:
            eventPayload,
        });

    if (!eventResult.ok) {

      let rollbackSucceeded =
        false;

      try {

        const rollbackResult =
          await ctx.env.OPS_DB
            .prepare(`
              UPDATE test_findings
              SET
                github_issue_url = ?,
                implementation_ref = ?,
                updated_at = ?
              WHERE id = ?
                AND updated_at = ?
                AND (
                  (
                    github_issue_url IS NULL
                    AND ? IS NULL
                  )
                  OR github_issue_url = ?
                )
                AND (
                  (
                    implementation_ref IS NULL
                    AND ? IS NULL
                  )
                  OR implementation_ref = ?
                )
            `)
            .bind(
              previousGithubIssueUrl,
              previousImplementationRef,
              previousUpdatedAt,
              findingId,
              nowIso,

              nextGithubIssueUrl,
              nextGithubIssueUrl,

              nextImplementationRef,
              nextImplementationRef
            )
            .run();

        rollbackSucceeded =
          Number(
            rollbackResult
              ?.meta
              ?.changes ||
            0
          ) === 1;

      } catch (rollbackError) {

        App.logError(
          "test_finding_implementation_rollback_failed",
          rollbackError,
          {
            finding_id:
              findingId,
          }
        );
      }

      return {
        error:
          rollbackSucceeded
            ? "implementation_update_failed"
            : "implementation_update_inconsistent"
      };
    }

    const refreshedFinding =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_findings
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          findingId
        )
        .first();

    if (!refreshedFinding) {
      return {
        error:
          "implementation_updated_but_reload_failed"
      };
    }

    return {
      ok: true,

      finding:
        TestFindings
          .normalizeFindingRow(
            refreshedFinding
          ),
    };
  }
);


// =========================
// TEST FINDINGS — SCREENSHOT UPLOAD
// PR-6K.1C.7B
//
// Raw binary request body.
//
// Security contract:
// - TEST only;
// - authenticated author only;
// - exact own-finding semantics;
// - finding must still be NEW;
// - one screenshot maximum;
// - PNG / JPEG / WebP only;
// - maximum 5 MiB;
// - MIME signature must match declared Content-Type;
// - R2 key is generated only server-side;
// - R2 key is never returned to the client.
// =========================

Router.register(
  "POST",
  "/api/test/finding/screenshot",
  async (ctx) => {

    if (
      !TestFindings
        .isTestEnvironment(
          ctx
        )
    ) {
      return {
        error:
          "forbidden"
      };
    }

    const user =
      await Auth.requireUser(
        ctx
      );

    if (!user) {
      return {
        error:
          "unauthorized"
      };
    }

    if (
      !TestFindings
        .hasOpsDatabase(
          ctx.env
        )
    ) {
      return {
        error:
          "findings_storage_unavailable"
      };
    }

    if (
      !TestFindings
        .hasScreenshotStorage(
          ctx.env
        )
    ) {
      return {
        error:
          "screenshot_storage_unavailable"
      };
    }

    const findingId =
      TestFindings
        .normalizePositiveInteger(
          ctx.url
            .searchParams
            .get("id")
        );

    if (!findingId) {
      return {
        error:
          "invalid_finding_id"
      };
    }

    const finding =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_findings
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          findingId
        )
        .first();

    if (
      !finding ||
      !TestFindings
        .isOwner(
          finding,
          user
        )
    ) {
      return {
        error:
          "finding_not_found"
      };
    }

    if (
      finding.screenshot_key
    ) {
      return {
        error:
          "screenshot_already_exists"
      };
    }

    if (
      finding.status !==
        "NEW"
    ) {
      return {
        error:
          "screenshot_upload_not_allowed"
      };
    }

    const rawContentType =
      String(
        ctx.request
          .headers
          .get(
            "Content-Type"
          ) ||
        ""
      );

    const mimeType =
      rawContentType
        .split(";")[0]
        .trim()
        .toLowerCase();

    const extension =
      TestFindings
        .screenshotExtension(
          mimeType
        );

    if (!extension) {
      return {
        error:
          "invalid_screenshot_mime_type"
      };
    }

    const rawContentLength =
      ctx.request
        .headers
        .get(
          "Content-Length"
        );

    if (
      rawContentLength !==
        null
    ) {

      const declaredSize =
        Number(
          rawContentLength
        );

      if (
        !Number.isInteger(
          declaredSize
        ) ||
        declaredSize < 0
      ) {
        return {
          error:
            "invalid_screenshot_size"
        };
      }

      if (
        declaredSize >
          TEST_FINDING_SCREENSHOT_MAX_SIZE_BYTES
      ) {
        return {
          error:
            "screenshot_too_large"
        };
      }
    }

    let body;

    try {

      body =
        await ctx.request
          .arrayBuffer();

    } catch (error) {

      App.logError(
        "test_finding_screenshot_body_read_failed",
        error,
        {
          finding_id:
            findingId,
          actor_user_id:
            user.user_id,
        }
      );

      return {
        error:
          "invalid_screenshot_body"
      };
    }

    const sizeBytes =
      body.byteLength;

    if (
      sizeBytes >
        TEST_FINDING_SCREENSHOT_MAX_SIZE_BYTES
    ) {
      return {
        error:
          "screenshot_too_large"
      };
    }

    if (
      !TestFindings
        .isAllowedScreenshot({
          mimeType,
          sizeBytes,
        })
    ) {
      return {
        error:
          "invalid_screenshot"
      };
    }

    if (
      !TestFindings
        .matchesScreenshotSignature(
          body,
          mimeType
        )
    ) {
      return {
        error:
          "screenshot_signature_mismatch"
      };
    }

    const objectKey =
      TestFindings
        .screenshotObjectKey({
          findingId,
          mimeType,
        });

    if (!objectKey) {
      return {
        error:
          "screenshot_key_generation_failed"
      };
    }

    const nowIso =
      TestFindings
        .nowIso();

    let objectStored =
      false;

    try {

      await ctx.env
        .FINDING_SCREENSHOTS
        .put(
          objectKey,
          body,
          {
            httpMetadata: {
              contentType:
                mimeType,

              contentDisposition:
                "inline",
            },

            customMetadata: {
              finding_id:
                String(
                  findingId
                ),

              author_user_id:
                String(
                  finding.author_user_id
                ),

              author_nick:
                String(
                  finding.author_nick
                ),

              stored_at:
                nowIso,
            },
          }
        );

      objectStored =
        true;

    } catch (error) {

      App.logError(
        "test_finding_screenshot_r2_put_failed",
        error,
        {
          finding_id:
            findingId,
          actor_user_id:
            user.user_id,
        }
      );

      return {
        error:
          "screenshot_storage_write_failed"
      };
    }

    let metadataResult;

    try {

      metadataResult =
        await ctx.env.OPS_DB
          .prepare(`
            UPDATE test_findings
            SET
              screenshot_key = ?,
              screenshot_mime_type = ?,
              screenshot_size_bytes = ?,
              updated_at = ?
            WHERE id = ?
              AND status = 'NEW'
              AND screenshot_key IS NULL
              AND updated_at = ?
          `)
          .bind(
            objectKey,
            mimeType,
            sizeBytes,
            nowIso,
            findingId,
            finding.updated_at
          )
          .run();

    } catch (error) {

      App.logError(
        "test_finding_screenshot_metadata_update_failed",
        error,
        {
          finding_id:
            findingId,
          actor_user_id:
            user.user_id,
        }
      );

      let cleanupSucceeded =
        false;

      if (objectStored) {

        try {

          await ctx.env
            .FINDING_SCREENSHOTS
            .delete(
              objectKey
            );

          cleanupSucceeded =
            true;

        } catch (
          cleanupError
        ) {

          App.logError(
            "test_finding_screenshot_r2_cleanup_failed",
            cleanupError,
            {
              finding_id:
                findingId,
            }
          );
        }
      }

      return {
        error:
          cleanupSucceeded
            ? "screenshot_upload_failed"
            : "screenshot_upload_inconsistent"
      };
    }

    if (
      Number(
        metadataResult
          ?.meta
          ?.changes ||
        0
      ) !== 1
    ) {

      let cleanupSucceeded =
        false;

      try {

        await ctx.env
          .FINDING_SCREENSHOTS
          .delete(
            objectKey
          );

        cleanupSucceeded =
          true;

      } catch (
        cleanupError
      ) {

        App.logError(
          "test_finding_screenshot_race_cleanup_failed",
          cleanupError,
          {
            finding_id:
              findingId,
          }
        );
      }

      if (
        !cleanupSucceeded
      ) {
        return {
          error:
            "screenshot_upload_inconsistent"
        };
      }

      const current =
        await ctx.env.OPS_DB
          .prepare(`
            SELECT
              status,
              screenshot_key
            FROM test_findings
            WHERE id = ?
            LIMIT 1
          `)
          .bind(
            findingId
          )
          .first();

      if (
        current
          ?.screenshot_key
      ) {
        return {
          error:
            "screenshot_already_exists"
        };
      }

      if (
        current?.status !==
          "NEW"
      ) {
        return {
          error:
            "screenshot_upload_not_allowed"
        };
      }

      return {
        error:
          "finding_state_changed"
      };
    }

    const refreshedFinding =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_findings
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          findingId
        )
        .first();

    if (
      !refreshedFinding
    ) {
      return {
        error:
          "screenshot_uploaded_but_reload_failed"
      };
    }

    return {
      ok: true,

      finding:
        TestFindings
          .normalizeFindingRow(
            refreshedFinding
          ),
    };
  }
);


// =========================
// TEST FINDINGS — TESTER SCREENSHOT RETRIEVAL
// PR-6K.1C.7B
//
// Only the exact finding author may retrieve.
// Internal R2 key is never returned.
// =========================

Router.register(
  "GET",
  "/api/test/finding/screenshot",
  async (ctx) => {

    if (
      !TestFindings
        .isTestEnvironment(
          ctx
        )
    ) {
      return {
        error:
          "forbidden"
      };
    }

    const user =
      await Auth.requireUser(
        ctx
      );

    if (!user) {
      return {
        error:
          "unauthorized"
      };
    }

    if (
      !TestFindings
        .hasOpsDatabase(
          ctx.env
        )
    ) {
      return {
        error:
          "findings_storage_unavailable"
      };
    }

    if (
      !TestFindings
        .hasScreenshotStorage(
          ctx.env
        )
    ) {
      return {
        error:
          "screenshot_storage_unavailable"
      };
    }

    const findingId =
      TestFindings
        .normalizePositiveInteger(
          ctx.url
            .searchParams
            .get("id")
        );

    if (!findingId) {
      return {
        error:
          "invalid_finding_id"
      };
    }

    const finding =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_findings
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          findingId
        )
        .first();

    if (
      !finding ||
      !TestFindings
        .isOwner(
          finding,
          user
        )
    ) {
      return {
        error:
          "finding_not_found"
      };
    }

    if (
      !finding.screenshot_key
    ) {
      return {
        error:
          "screenshot_not_found"
      };
    }

    let object;

    try {

      object =
        await ctx.env
          .FINDING_SCREENSHOTS
          .get(
            finding
              .screenshot_key
          );

    } catch (error) {

      App.logError(
        "test_finding_screenshot_r2_get_failed",
        error,
        {
          finding_id:
            findingId,
          actor_user_id:
            user.user_id,
        }
      );

      return {
        error:
          "screenshot_storage_read_failed"
      };
    }

    if (!object) {

      App.logError(
        "test_finding_screenshot_object_missing",
        new Error(
          "r2_object_not_found"
        ),
        {
          finding_id:
            findingId,
        }
      );

      return {
        error:
          "screenshot_object_not_found"
      };
    }

    const headers =
      new Headers(
        ctx.cors ||
        {}
      );

    if (
      typeof object
        .writeHttpMetadata ===
        "function"
    ) {
      object
        .writeHttpMetadata(
          headers
        );
    }

    headers.set(
      "Content-Type",
      finding
        .screenshot_mime_type ||
      "application/octet-stream"
    );

    headers.set(
      "Content-Disposition",
      'inline; filename="' +
      TestFindings
        .screenshotDownloadName(
          findingId,
          finding
            .screenshot_mime_type
        ) +
      '"'
    );

    headers.set(
      "Cache-Control",
      "private, no-store"
    );

    headers.set(
      "X-Content-Type-Options",
      "nosniff"
    );

    if (
      finding
        .screenshot_size_bytes !=
        null
    ) {
      headers.set(
        "Content-Length",
        String(
          finding
            .screenshot_size_bytes
        )
      );
    }

    return new Response(
      object.body,
      {
        status: 200,
        headers,
      }
    );
  }
);


// =========================
// TEST FINDINGS — ADMIN SCREENSHOT RETRIEVAL
// PR-6K.1C.7B
//
// Admin may retrieve screenshot for any TEST finding.
// Internal R2 key is never returned.
// =========================

Router.register(
  "GET",
  "/api/admin/test/finding/screenshot",
  async (ctx) => {

    if (
      !TestFindings
        .isTestEnvironment(
          ctx
        )
    ) {
      return {
        error:
          "forbidden"
      };
    }

    const admin =
      await Auth.requireAdmin(
        ctx
      );

    if (!admin) {
      return {
        error:
          "forbidden"
      };
    }

    if (
      !TestFindings
        .hasOpsDatabase(
          ctx.env
        )
    ) {
      return {
        error:
          "findings_storage_unavailable"
      };
    }

    if (
      !TestFindings
        .hasScreenshotStorage(
          ctx.env
        )
    ) {
      return {
        error:
          "screenshot_storage_unavailable"
      };
    }

    const findingId =
      TestFindings
        .normalizePositiveInteger(
          ctx.url
            .searchParams
            .get("id")
        );

    if (!findingId) {
      return {
        error:
          "invalid_finding_id"
      };
    }

    const finding =
      await ctx.env.OPS_DB
        .prepare(`
          SELECT *
          FROM test_findings
          WHERE id = ?
          LIMIT 1
        `)
        .bind(
          findingId
        )
        .first();

    if (!finding) {
      return {
        error:
          "finding_not_found"
      };
    }

    if (
      !finding.screenshot_key
    ) {
      return {
        error:
          "screenshot_not_found"
      };
    }

    let object;

    try {

      object =
        await ctx.env
          .FINDING_SCREENSHOTS
          .get(
            finding
              .screenshot_key
          );

    } catch (error) {

      App.logError(
        "admin_test_finding_screenshot_r2_get_failed",
        error,
        {
          finding_id:
            findingId,
          actor_user_id:
            admin.user_id,
        }
      );

      return {
        error:
          "screenshot_storage_read_failed"
      };
    }

    if (!object) {

      App.logError(
        "admin_test_finding_screenshot_object_missing",
        new Error(
          "r2_object_not_found"
        ),
        {
          finding_id:
            findingId,
        }
      );

      return {
        error:
          "screenshot_object_not_found"
      };
    }

    const headers =
      new Headers(
        ctx.cors ||
        {}
      );

    if (
      typeof object
        .writeHttpMetadata ===
        "function"
    ) {
      object
        .writeHttpMetadata(
          headers
        );
    }

    headers.set(
      "Content-Type",
      finding
        .screenshot_mime_type ||
      "application/octet-stream"
    );

    headers.set(
      "Content-Disposition",
      'inline; filename="' +
      TestFindings
        .screenshotDownloadName(
          findingId,
          finding
            .screenshot_mime_type
        ) +
      '"'
    );

    headers.set(
      "Cache-Control",
      "private, no-store"
    );

    headers.set(
      "X-Content-Type-Options",
      "nosniff"
    );

    if (
      finding
        .screenshot_size_bytes !=
        null
    ) {
      headers.set(
        "Content-Length",
        String(
          finding
            .screenshot_size_bytes
        )
      );
    }

    return new Response(
      object.body,
      {
        status: 200,
        headers,
      }
    );
  }
);


// =========================
// PUBLIC FACILITY PROFILE
// PR-2I:
// Unauthenticated because Login and Account Recovery need
// the facility identity before an MVX session exists.
// =========================

Router.register(
  "GET",
  "/api/public/facility-profile",
  async (ctx) => {
    const facility =
      await getFacilityProfile(
        ctx.env
      );

    const environment =
      String(
        ctx.env
          ?.MVX_ENVIRONMENT ||
          ""
      )
        .trim()
        .toLowerCase();

    const publicEnvironment =
      [
        "production",
        "test",
        "demo",
      ].includes(
        environment
      )
        ? environment
        : "unknown";

    if (!facility) {
      return {
        ok: true,
        environment:
          publicEnvironment,
        facility: null,
      };
    }

    return {
      ok: true,
      environment:
        publicEnvironment,
      facility: {
        id:
          facility.id,
        display_name:
          facility.display_name,
        legal_name:
          facility.legal_name ||
          null,
        registration_number:
          facility.registration_number ||
          null,
        legal_address:
          facility.legal_address ||
          null,
        document_set_key:
          facility.document_set_key ||
          null,
        address_line:
          facility.address_line ||
          null,
        city:
          facility.city ||
          null,
        postal_code:
          facility.postal_code ||
          null,
        country:
          facility.country ||
          null,
      },
    };
  }
);


// =========================
// PUBLIC CONTACT SETTINGS
// PR-1J:
// Centralized public support contacts used by Login and other UI surfaces.
// The public API exposes only the support email and phone.
// Administrative updates are audited without storing contact values.
// =========================

const PUBLIC_CONTACT_SETTINGS_ID = 1;

function normalizeSupportEmail(value) {
  const email =
    String(value || "")
      .trim();

  if (
    !email ||
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
      email
    )
  ) {
    return null;
  }

  return email;
}

function normalizeSupportPhone(value) {
  const phone =
    String(value || "")
      .trim();

  if (
    !phone ||
    phone.length > 40 ||
    !/^[+0-9\s().-]+$/.test(
      phone
    )
  ) {
    return null;
  }

  const digitCount =
    phone.replace(/\D/g, "")
      .length;

  if (
    digitCount < 5 ||
    digitCount > 20
  ) {
    return null;
  }

  return phone;
}

async function ensurePublicContactSettingsTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS public_contact_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      support_email TEXT,
      support_phone TEXT,
      updated_by INTEGER,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  await env.DB.prepare(`
    INSERT OR IGNORE INTO public_contact_settings (
      id,
      support_email,
      support_phone
    )
    VALUES (?, NULL, NULL)
  `)
    .bind(
      PUBLIC_CONTACT_SETTINGS_ID
    )
    .run();
}

async function getPublicContactSettings(env) {
  return await env.DB.prepare(`
    SELECT
      id,
      support_email,
      support_phone,
      updated_by,
      created_at,
      updated_at
    FROM public_contact_settings
    WHERE id = ?
    LIMIT 1
  `)
    .bind(
      PUBLIC_CONTACT_SETTINGS_ID
    )
    .first();
}



// =========================
// FACILITY ADMINISTRATION CONTACTS
// PR-9K:
//
// Operational contacts displayed only to authenticated MVX users.
// These contacts are deliberately separate from public login/recovery
// support contacts and from facility legal identity.
// =========================

const FACILITY_ADMINISTRATION_CONTACT_ROLES = [
  "manager",
  "accountant",
  "heating_technician",
];

function normalizeAdministrationContactName(value) {
  const normalized =
    String(value ?? "")
      .trim();

  if (!normalized) {
    return {
      valid: true,
      value: null,
    };
  }

  if (normalized.length > 120) {
    return {
      valid: false,
      value: null,
    };
  }

  return {
    valid: true,
    value: normalized,
  };
}

function normalizeAdministrationContactPhone(value) {
  const normalized =
    String(value ?? "")
      .trim();

  if (!normalized) {
    return {
      valid: true,
      value: null,
    };
  }

  if (
    normalized.length > 40 ||
    !/^[+0-9\s().-]+$/.test(
      normalized
    )
  ) {
    return {
      valid: false,
      value: null,
    };
  }

  const digitCount =
    (
      normalized.match(
        /\d/g
      ) || []
    ).length;

  if (
    digitCount < 5 ||
    digitCount > 20
  ) {
    return {
      valid: false,
      value: null,
    };
  }

  return {
    valid: true,
    value: normalized,
  };
}

function normalizeAdministrationContactEmail(value) {
  const normalized =
    String(value ?? "")
      .trim();

  if (!normalized) {
    return {
      valid: true,
      value: null,
    };
  }

  if (
    normalized.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
      normalized
    )
  ) {
    return {
      valid: false,
      value: null,
    };
  }

  return {
    valid: true,
    value: normalized,
  };
}

function emptyAdministrationContact(
  roleKey
) {
  return {
    role_key: roleKey,
    display_name: null,
    phone: null,
    email: null,
  };
}

async function getFacilityAdministrationContacts(
  env
) {
  const result =
    await env.DB.prepare(`
      SELECT
        role_key,
        display_name,
        phone,
        email
      FROM facility_administration_contacts
      WHERE facility_id = 1
      ORDER BY
        CASE role_key
          WHEN 'manager' THEN 1
          WHEN 'accountant' THEN 2
          WHEN 'heating_technician' THEN 3
          ELSE 99
        END
    `).all();

  const rows =
    Array.isArray(
      result?.results
    )
      ? result.results
      : [];

  const byRole =
    new Map(
      rows.map(
        (row) => [
          row.role_key,
          {
            role_key:
              row.role_key,
            display_name:
              row.display_name ||
              null,
            phone:
              row.phone ||
              null,
            email:
              row.email ||
              null,
          },
        ]
      )
    );

  return FACILITY_ADMINISTRATION_CONTACT_ROLES.map(
    (roleKey) =>
      byRole.get(
        roleKey
      ) ||
      emptyAdministrationContact(
        roleKey
      )
  );
}


// =========================
// FACILITY PROFILE
// PR-2I:
// Public read-only identity of the facility served by this environment.
// One environment currently serves one facility.
// =========================

const FACILITY_PROFILE_ID = 1;

async function getFacilityProfile(env) {
  return await env.DB.prepare(`
    SELECT
      id,
      display_name,
      legal_name,
      address_line,
      city,
      postal_code,
      country,
      registration_number,
      legal_address,
      document_set_key,
      updated_by,
      created_at,
      updated_at
    FROM facility_profile
    WHERE id = ?
    LIMIT 1
  `)
    .bind(
      FACILITY_PROFILE_ID
    )
    .first();
}


// =========================
// BACKUP STATUS MODEL
// Stage 2I-SR14B:
// Read-only helpers for Admin Backup Management.
// No secrets, MEGA credentials, API tokens, or encryption passwords
// are stored or returned by this subsystem.
// =========================

const BACKUP_SETTINGS_ID = 1;
const BACKUP_RUNS_DEFAULT_LIMIT = 20;
const BACKUP_RUNS_MAX_LIMIT = 100;

// Stage 2I-SR14F-A:
// Read-only restore catalogue.
const RESTORE_POINTS_DEFAULT_LIMIT = 20;
const RESTORE_POINTS_MAX_LIMIT = 100;

// Stage 2I-SR14F-B:
// A restore request is only an authenticated, short-lived intent record.
// It does not execute a restore and grants no Cloudflare/MEGA write power.
const RESTORE_REQUEST_TTL_MINUTES = 15;
const RESTORE_REQUEST_SUPPORTED_TYPES =
  new Set([
    "offsite_backup",
  ]);
const RESTORE_REQUEST_CONFIRMATION_PREFIX =
  "CREATE RESTORE REQUEST";

// Stage 2I-SR14F-D5A:
// The arm is intentionally much shorter-lived than the protected request.
// The execution token is returned once and only its SHA-256 digest is kept
// in D1. D5A itself exposes no destructive restore endpoint.
const RESTORE_EXECUTION_ARM_TTL_MINUTES = 5;
const RESTORE_READINESS_MAX_AGE_MINUTES = 5;
const RESTORE_EXECUTION_ARM_CONFIRMATION_PREFIX =
  "ARM RESTORE EXECUTION";

// Stage 2I-SR14F-D5B-2B.
const RESTORE_EXECUTION_DISPATCH_CONFIRMATION_PREFIX =
  "DISPATCH RESTORE EXECUTION";
const DEFAULT_GITHUB_RESTORE_WORKFLOW =
  "mvx-restore-execute.yml";

const DEFAULT_GITHUB_ROLLBACK_WORKFLOW =
  "mvx-restore-rollback.yml";

async function ensureBackupStatusTables(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS backup_settings (
      id INTEGER PRIMARY KEY,
      automatic_enabled INTEGER NOT NULL DEFAULT 1
        CHECK (automatic_enabled IN (0, 1)),
      updated_by INTEGER,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (updated_by)
        REFERENCES users(id)
        ON DELETE SET NULL
    )
  `).run();

  await env.DB.prepare(`
    INSERT OR IGNORE INTO backup_settings (
      id,
      automatic_enabled
    )
    VALUES (?, 1)
  `)
    .bind(BACKUP_SETTINGS_ID)
    .run();

  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS backup_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trigger_type TEXT NOT NULL
        CHECK (
          trigger_type IN (
            'scheduled',
            'manual'
          )
        ),
      status TEXT NOT NULL
        CHECK (
          status IN (
            'requested',
            'running',
            'success',
            'failed',
            'skipped'
          )
        ),
      requested_by INTEGER,
      github_run_id TEXT UNIQUE,
      started_at TEXT,
      completed_at TEXT,
      archive_name TEXT,
      archive_size_bytes INTEGER,
      archive_sha256 TEXT,
      r2_object_count INTEGER,
      main_integrity TEXT,
      pii_integrity TEXT,
      failure_code TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (requested_by)
        REFERENCES users(id)
        ON DELETE SET NULL
    )
  `).run();

  await env.DB.prepare(`
    CREATE INDEX IF NOT EXISTS idx_backup_runs_created_at
    ON backup_runs(created_at)
  `).run();

  await env.DB.prepare(`
    CREATE INDEX IF NOT EXISTS idx_backup_runs_status
    ON backup_runs(status)
  `).run();

  await env.DB.prepare(`
    CREATE INDEX IF NOT EXISTS idx_backup_runs_trigger_type
    ON backup_runs(trigger_type)
  `).run();
}

async function getBackupSettings(env) {
  await ensureBackupStatusTables(env);

  const row =
    await env.DB.prepare(`
      SELECT
        id,
        automatic_enabled,
        updated_by,
        created_at,
        updated_at
      FROM backup_settings
      WHERE id = ?
      LIMIT 1
    `)
      .bind(BACKUP_SETTINGS_ID)
      .first();

  if (!row) {
    return null;
  }

  return {
    ...row,
    automatic_enabled:
      Number(
        row.automatic_enabled
      ) === 1,
  };
}

function normalizeBackupRunRow(row) {
  if (!row) {
    return null;
  }

  return {
    id:
      Number(row.id),
    trigger_type:
      row.trigger_type,
    status:
      row.status,
    requested_by:
      row.requested_by === null ||
      row.requested_by === undefined
        ? null
        : Number(
            row.requested_by
          ),
    requested_by_nick:
      row.requested_by_nick ||
      null,
    github_run_id:
      row.github_run_id ||
      null,
    started_at:
      row.started_at ||
      null,
    completed_at:
      row.completed_at ||
      null,
    archive_name:
      row.archive_name ||
      null,
    archive_size_bytes:
      row.archive_size_bytes === null ||
      row.archive_size_bytes === undefined
        ? null
        : Number(
            row.archive_size_bytes
          ),
    archive_sha256:
      row.archive_sha256 ||
      null,
    r2_object_count:
      row.r2_object_count === null ||
      row.r2_object_count === undefined
        ? null
        : Number(
            row.r2_object_count
          ),
    main_integrity:
      row.main_integrity ||
      null,
    pii_integrity:
      row.pii_integrity ||
      null,
    failure_code:
      row.failure_code ||
      null,
    created_at:
      row.created_at,
    updated_at:
      row.updated_at,
  };
}

async function getBackupRuns(
  env,
  limit =
    BACKUP_RUNS_DEFAULT_LIMIT
) {
  await ensureBackupStatusTables(env);

  const normalizedLimit =
    normalizeIntegerInRange(
      limit,
      {
        min: 1,
        max:
          BACKUP_RUNS_MAX_LIMIT,
        fallback:
          BACKUP_RUNS_DEFAULT_LIMIT,
      }
    );

  const safeLimit =
    normalizedLimit ??
    BACKUP_RUNS_DEFAULT_LIMIT;

  const result =
    await env.DB.prepare(`
      SELECT
        br.id,
        br.trigger_type,
        br.status,
        br.requested_by,
        requester.nick
          AS requested_by_nick,
        br.github_run_id,
        br.started_at,
        br.completed_at,
        br.archive_name,
        br.archive_size_bytes,
        br.archive_sha256,
        br.r2_object_count,
        br.main_integrity,
        br.pii_integrity,
        br.failure_code,
        br.created_at,
        br.updated_at
      FROM backup_runs br
      LEFT JOIN users requester
        ON requester.id =
          br.requested_by
      ORDER BY
        datetime(br.created_at)
          DESC,
        br.id DESC
      LIMIT ?
    `)
      .bind(safeLimit)
      .all();

  return (
    result.results || []
  ).map(
    normalizeBackupRunRow
  );
}

async function getLatestBackupRun(
  env,
  {
    successfulOnly = false,
  } = {}
) {
  await ensureBackupStatusTables(env);

  const statusClause =
    successfulOnly
      ? "WHERE br.status = 'success'"
      : "";

  const row =
    await env.DB.prepare(`
      SELECT
        br.id,
        br.trigger_type,
        br.status,
        br.requested_by,
        requester.nick
          AS requested_by_nick,
        br.github_run_id,
        br.started_at,
        br.completed_at,
        br.archive_name,
        br.archive_size_bytes,
        br.archive_sha256,
        br.r2_object_count,
        br.main_integrity,
        br.pii_integrity,
        br.failure_code,
        br.created_at,
        br.updated_at
      FROM backup_runs br
      LEFT JOIN users requester
        ON requester.id =
          br.requested_by
      ${statusClause}
      ORDER BY
        datetime(br.created_at)
          DESC,
        br.id DESC
      LIMIT 1
    `)
      .first();

  return normalizeBackupRunRow(
    row
  );
}


async function getBackupRunById(
  env,
  backupRunId
) {
  await ensureBackupStatusTables(env);

  const normalizedId =
    normalizePositiveInteger(
      backupRunId
    );

  if (!normalizedId) {
    return null;
  }

  const row =
    await env.DB.prepare(`
      SELECT
        br.id,
        br.trigger_type,
        br.status,
        br.requested_by,
        requester.nick
          AS requested_by_nick,
        br.github_run_id,
        br.started_at,
        br.completed_at,
        br.archive_name,
        br.archive_size_bytes,
        br.archive_sha256,
        br.r2_object_count,
        br.main_integrity,
        br.pii_integrity,
        br.failure_code,
        br.created_at,
        br.updated_at
      FROM backup_runs br
      LEFT JOIN users requester
        ON requester.id =
          br.requested_by
      WHERE br.id = ?
      LIMIT 1
    `)
      .bind(
        normalizedId
      )
      .first();

  return normalizeBackupRunRow(
    row
  );
}

function getGitHubBackupConfiguration(
  env
) {
  const owner =
    String(
      env?.GITHUB_OWNER || ""
    ).trim();

  const repo =
    String(
      env?.GITHUB_REPO || ""
    ).trim();

  const workflow =
    String(
      env?.GITHUB_BACKUP_WORKFLOW || ""
    ).trim();

  const token =
    String(
      env?.GITHUB_BACKUP_TOKEN || ""
    ).trim();

  if (
    !owner ||
    !repo ||
    !workflow ||
    !token
  ) {
    return {
      ok: false,
      error:
        "backup_github_not_configured",
    };
  }

  return {
    ok: true,
    owner,
    repo,
    workflow,
    token,
  };
}


function getGitHubTestResetConfiguration(
  env
) {
  const owner =
    String(
      env?.GITHUB_TEST_RESET_OWNER ||
      ""
    ).trim();

  const repo =
    String(
      env?.GITHUB_TEST_RESET_REPO ||
      ""
    ).trim();

  const workflow =
    String(
      env?.GITHUB_TEST_RESET_WORKFLOW ||
      ""
    ).trim();

  const token =
    String(
      env?.GITHUB_TEST_RESET_TOKEN ||
      ""
    ).trim();

  if (
    !owner ||
    !repo ||
    !workflow ||
    !token
  ) {
    return {
      ok: false,
      error:
        "test_environment_reset_github_not_configured",
    };
  }

  if (
    owner !==
      TEST_ENVIRONMENT_RESET_GITHUB_OWNER ||
    repo !==
      TEST_ENVIRONMENT_RESET_GITHUB_REPO ||
    workflow !==
      TEST_ENVIRONMENT_RESET_GITHUB_WORKFLOW
  ) {
    return {
      ok: false,
      error:
        "test_environment_reset_github_target_mismatch",
    };
  }

  return {
    ok: true,
    owner,
    repo,
    workflow,
    token,
  };
}


function getGitHubRestoreExecutionConfiguration(
  env
) {
  const owner =
    String(
      env?.GITHUB_OWNER || ""
    ).trim();

  const repo =
    String(
      env?.GITHUB_REPO || ""
    ).trim();

  const workflow =
    String(
      env?.GITHUB_RESTORE_WORKFLOW ||
      DEFAULT_GITHUB_RESTORE_WORKFLOW
    ).trim();

  const token =
    String(
      env?.GITHUB_BACKUP_TOKEN || ""
    ).trim();

  if (
    !owner ||
    !repo ||
    !workflow ||
    !token
  ) {
    return {
      ok: false,
      error:
        "restore_github_not_configured",
    };
  }

  return {
    ok: true,
    owner,
    repo,
    workflow,
    token,
  };
}


function getGitHubRollbackConfiguration(
  env
) {
  const owner =
    String(
      env?.GITHUB_OWNER || ""
    ).trim();

  const repo =
    String(
      env?.GITHUB_REPO || ""
    ).trim();

  const workflow =
    String(
      env?.GITHUB_ROLLBACK_WORKFLOW ||
      DEFAULT_GITHUB_ROLLBACK_WORKFLOW
    ).trim();

  const token =
    String(
      env?.GITHUB_BACKUP_TOKEN || ""
    ).trim();

  if (
    !owner ||
    !repo ||
    !workflow ||
    !token
  ) {
    return {
      ok: false,
      error:
        "rollback_github_not_configured",
    };
  }

  return {
    ok: true,
    owner,
    repo,
    workflow,
    token,
  };
}


async function getGitHubRollbackRunById(
  env,
  runId
) {
  const github =
    getGitHubRollbackConfiguration(
      env
    );

  const normalizedRunId =
    normalizePositiveInteger(
      runId
    );

  if (!github.ok) {
    return {
      configured: false,
      found: false,
      run: null,
      error:
        github.error,
    };
  }

  if (!normalizedRunId) {
    return {
      configured: true,
      found: false,
      run: null,
      error:
        "invalid_rollback_github_run_id",
    };
  }

  const url =
    `https://api.github.com/repos/${encodeURIComponent(
      github.owner
    )}/${encodeURIComponent(
      github.repo
    )}/actions/runs/${normalizedRunId}`;

  let response;

  try {
    response =
      await fetch(
        url,
        {
          method: "GET",
          headers: {
            "Accept":
              "application/vnd.github+json",
            "Authorization":
              `Bearer ${github.token}`,
            "X-GitHub-Api-Version":
              "2022-11-28",
            "User-Agent":
              "MVX-Housing-System",
          },
        }
      );
  } catch (error) {
    App.logError(
      "rollback_github_run_lookup_failed",
      error,
      {
        rollback_github_run_id:
          normalizedRunId,
      }
    );

    return {
      configured: true,
      found: false,
      run: null,
      error:
        "rollback_github_run_lookup_failed",
    };
  }

  if (response.status === 404) {
    return {
      configured: true,
      found: false,
      run: null,
      error: null,
    };
  }

  if (!response.ok) {
    return {
      configured: true,
      found: false,
      run: null,
      error:
        `rollback_github_run_lookup_http_${response.status}`,
    };
  }

  const payload =
    await response
      .json()
      .catch(() => null);

  if (!payload) {
    return {
      configured: true,
      found: false,
      run: null,
      error:
        "rollback_github_run_lookup_invalid_response",
    };
  }

  return {
    configured: true,
    found: true,
    run: payload,
    error: null,
  };
}


// =========================
// RESTORE STATUS HELPERS
// Stage 2I-SR14F-A
//
// This subsystem is deliberately read-only.
// It can:
// - read current D1 Time Travel bookmarks through Cloudflare API;
// - list successful encrypted offsite backups recorded in Main D1.
//
// It cannot:
// - restore D1;
// - import an archive;
// - overwrite any database;
// - mutate backup history.
//
// Cloudflare API token should have D1 Read only.
// =========================

function getCloudflareD1ReadConfiguration(
  env
) {
  const accountId =
    String(
      env?.CLOUDFLARE_ACCOUNT_ID ||
      ""
    ).trim();

  const mainDatabaseId =
    String(
      env?.MAIN_D1_DATABASE_ID ||
      ""
    ).trim();

  const piiDatabaseId =
    String(
      env?.PII_D1_DATABASE_ID ||
      ""
    ).trim();

  const apiToken =
    String(
      env?.CLOUDFLARE_D1_READ_TOKEN ||
      ""
    ).trim();

  const configured =
    Boolean(
      accountId &&
      mainDatabaseId &&
      piiDatabaseId &&
      apiToken
    );

  return {
    configured,
    account_id:
      accountId || null,
    main_database_id:
      mainDatabaseId || null,
    pii_database_id:
      piiDatabaseId || null,
    api_token:
      apiToken || null,
  };
}

function getConfiguredTimeTravelWindowDays(
  env
) {
  const raw =
    String(
      env?.D1_TIME_TRAVEL_WINDOW_DAYS ||
      ""
    ).trim();

  if (!raw) {
    return null;
  }

  const value =
    Number(raw);

  if (
    !Number.isInteger(value) ||
    value < 1 ||
    value > 30
  ) {
    return null;
  }

  return value;
}

async function getD1TimeTravelBookmark(
  {
    accountId,
    databaseId,
    apiToken,
    databaseName,
  }
) {
  const checkedAt =
    new Date().toISOString();

  if (
    !accountId ||
    !databaseId ||
    !apiToken
  ) {
    return {
      database:
        databaseName,
      database_id:
        databaseId || null,
      available: false,
      bookmark: null,
      checked_at:
        checkedAt,
      error:
        "time_travel_status_not_configured",
    };
  }

  const url =
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
      accountId
    )}/d1/database/${encodeURIComponent(
      databaseId
    )}/time_travel/bookmark`;

  let response;

  try {
    response =
      await fetch(
        url,
        {
          method: "GET",
          headers: {
            "Authorization":
              `Bearer ${apiToken}`,
            "Accept":
              "application/json",
          },
        }
      );
  } catch (error) {
    App.logError(
      "restore_status_cloudflare_request_error",
      error,
      {
        database:
          databaseName,
      }
    );

    return {
      database:
        databaseName,
      database_id:
        databaseId,
      available: false,
      bookmark: null,
      checked_at:
        checkedAt,
      error:
        "time_travel_status_unavailable",
    };
  }

  if (!response.ok) {
    App.logError(
      "restore_status_cloudflare_response_error",
      new Error(
        "cloudflare_api_rejected"
      ),
      {
        database:
          databaseName,
        cloudflare_status:
          Number(
            response.status
          ),
      }
    );

    return {
      database:
        databaseName,
      database_id:
        databaseId,
      available: false,
      bookmark: null,
      checked_at:
        checkedAt,
      error:
        "time_travel_status_unavailable",
    };
  }

  const payload =
    await response
      .json()
      .catch(() => null);

  const bookmark =
    String(
      payload?.result?.bookmark ||
      ""
    ).trim();

  if (
    payload?.success !== true ||
    !bookmark
  ) {
    return {
      database:
        databaseName,
      database_id:
        databaseId,
      available: false,
      bookmark: null,
      checked_at:
        checkedAt,
      error:
        "time_travel_bookmark_missing",
    };
  }

  return {
    database:
      databaseName,
    database_id:
      databaseId,
    available: true,
    bookmark,
    checked_at:
      checkedAt,
    error: null,
  };
}

async function getOffsiteRestorePoints(
  env,
  limit =
    RESTORE_POINTS_DEFAULT_LIMIT
) {
  await ensureBackupStatusTables(
    env
  );

  const normalizedLimit =
    normalizeIntegerInRange(
      limit,
      {
        min: 1,
        max:
          RESTORE_POINTS_MAX_LIMIT,
        fallback:
          RESTORE_POINTS_DEFAULT_LIMIT,
      }
    );

  const safeLimit =
    normalizedLimit ??
    RESTORE_POINTS_DEFAULT_LIMIT;

  const result =
    await env.DB.prepare(`
      SELECT
        id,
        trigger_type,
        github_run_id,
        completed_at,
        archive_name,
        archive_size_bytes,
        archive_sha256,
        r2_object_count,
        main_integrity,
        pii_integrity,
        created_at
      FROM backup_runs
      WHERE status = 'success'
        AND archive_name IS NOT NULL
        AND TRIM(archive_name) <> ''
      ORDER BY
        datetime(
          COALESCE(
            completed_at,
            created_at
          )
        ) DESC,
        id DESC
      LIMIT ?
    `)
      .bind(
        safeLimit
      )
      .all();

  return (
    result.results || []
  ).map(
    (row) => ({
      backup_run_id:
        Number(row.id),
      trigger_type:
        row.trigger_type,
      github_run_id:
        row.github_run_id ||
        null,
      completed_at:
        row.completed_at ||
        null,
      archive_name:
        row.archive_name,
      archive_size_bytes:
        row.archive_size_bytes ===
          null ||
        row.archive_size_bytes ===
          undefined
          ? null
          : Number(
              row.archive_size_bytes
            ),
      archive_sha256:
        row.archive_sha256 ||
        null,
      r2_object_count:
        row.r2_object_count ===
          null ||
        row.r2_object_count ===
          undefined
          ? null
          : Number(
              row.r2_object_count
            ),
      main_integrity:
        row.main_integrity ||
        null,
      pii_integrity:
        row.pii_integrity ||
        null,
      created_at:
        row.created_at,
      restorable:
        Boolean(
          row.archive_name &&
          row.archive_sha256 &&
          row.main_integrity ===
            "ok" &&
          row.pii_integrity ===
            "ok"
        ),
    })
  );
}

// =========================
// PROTECTED RESTORE REQUESTS
// Stage 2I-SR14F-B
//
// The request table records a short-lived, explicitly confirmed intent.
// No restore execution is implemented in this stage.
// =========================

async function ensureRestoreRequestSchema(
  env
) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS restore_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restore_type TEXT NOT NULL
        CHECK (
          restore_type IN (
            'main_d1_time_travel',
            'pii_d1_time_travel',
            'offsite_backup'
          )
        ),
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (
          status IN (
            'pending',
            'cancelled',
            'expired',
            'executed',
            'failed'
          )
        ),
      requested_by INTEGER NOT NULL,
      backup_run_id INTEGER,
      target_timestamp TEXT,
      target_bookmark TEXT,
      archive_name TEXT,
      archive_sha256 TEXT,
      confirmed_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      executed_at TEXT,
      cancelled_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (requested_by)
        REFERENCES users(id)
        ON DELETE RESTRICT,
      FOREIGN KEY (backup_run_id)
        REFERENCES backup_runs(id)
        ON DELETE RESTRICT
    )
  `).run();

  await env.DB.prepare(`
    CREATE INDEX IF NOT EXISTS idx_restore_requests_status
    ON restore_requests(status)
  `).run();

  await env.DB.prepare(`
    CREATE INDEX IF NOT EXISTS idx_restore_requests_requested_by
    ON restore_requests(requested_by)
  `).run();

  await env.DB.prepare(`
    CREATE INDEX IF NOT EXISTS idx_restore_requests_expires_at
    ON restore_requests(expires_at)
  `).run();

  await env.DB.prepare(`
    CREATE INDEX IF NOT EXISTS idx_restore_requests_backup_run_id
    ON restore_requests(backup_run_id)
  `).run();

  // Concurrency guard: one pending request per administrator.
  // Expired rows are first moved to status='expired' by the POST flow.
  await env.DB.prepare(`
    CREATE UNIQUE INDEX IF NOT EXISTS
      idx_restore_requests_one_pending_per_admin
    ON restore_requests(requested_by)
    WHERE status = 'pending'
  `).run();
}

function getRestoreRequestConfirmationPhrase(
  backupRunId
) {
  return `${RESTORE_REQUEST_CONFIRMATION_PREFIX} ${backupRunId}`;
}

function normalizeRestoreRequestRow(
  row
) {
  if (!row) {
    return null;
  }

  return {
    id:
      Number(row.id),
    restore_type:
      row.restore_type,
    status:
      row.status,
    requested_by:
      Number(row.requested_by),
    requested_by_nick:
      row.requested_by_nick ||
      null,
    backup_run_id:
      row.backup_run_id === null ||
      row.backup_run_id === undefined
        ? null
        : Number(
            row.backup_run_id
          ),
    target_timestamp:
      row.target_timestamp ||
      null,
    target_bookmark:
      row.target_bookmark ||
      null,
    archive_name:
      row.archive_name ||
      null,
    archive_sha256:
      row.archive_sha256 ||
      null,
    confirmed_at:
      row.confirmed_at,
    expires_at:
      row.expires_at,
    executed_at:
      row.executed_at ||
      null,
    cancelled_at:
      row.cancelled_at ||
      null,
    created_at:
      row.created_at,
    updated_at:
      row.updated_at,
  };
}

async function getActiveRestoreRequest(
  env,
  requestedBy
) {
  const userId =
    normalizePositiveInteger(
      requestedBy
    );

  if (!userId) {
    return null;
  }

  const row =
    await env.DB.prepare(`
      SELECT
        rr.id,
        rr.restore_type,
        rr.status,
        rr.requested_by,
        requester.nick
          AS requested_by_nick,
        rr.backup_run_id,
        rr.target_timestamp,
        rr.target_bookmark,
        rr.archive_name,
        rr.archive_sha256,
        rr.confirmed_at,
        rr.expires_at,
        rr.executed_at,
        rr.cancelled_at,
        rr.created_at,
        rr.updated_at
      FROM restore_requests rr
      LEFT JOIN users requester
        ON requester.id =
          rr.requested_by
      WHERE rr.requested_by = ?
        AND rr.status = 'pending'
        AND datetime(rr.expires_at) >
          datetime('now')
      ORDER BY
        datetime(rr.created_at) DESC,
        rr.id DESC
      LIMIT 1
    `)
      .bind(
        userId
      )
      .first();

  return normalizeRestoreRequestRow(
    row
  );
}

async function getRestoreRequestById(
  env,
  restoreRequestId,
  requestedBy
) {
  const requestId =
    normalizePositiveInteger(
      restoreRequestId
    );

  const userId =
    normalizePositiveInteger(
      requestedBy
    );

  if (
    !requestId ||
    !userId
  ) {
    return null;
  }

  const row =
    await env.DB.prepare(`
      SELECT
        rr.id,
        rr.restore_type,
        rr.status,
        rr.requested_by,
        requester.nick
          AS requested_by_nick,
        rr.backup_run_id,
        rr.target_timestamp,
        rr.target_bookmark,
        rr.archive_name,
        rr.archive_sha256,
        rr.confirmed_at,
        rr.expires_at,
        rr.executed_at,
        rr.cancelled_at,
        rr.created_at,
        rr.updated_at
      FROM restore_requests rr
      LEFT JOIN users requester
        ON requester.id =
          rr.requested_by
      WHERE rr.id = ?
        AND rr.requested_by = ?
      LIMIT 1
    `)
      .bind(
        requestId,
        userId
      )
      .first();

  return normalizeRestoreRequestRow(
    row
  );
}

async function expireRestoreRequests(
  env,
  requestedBy
) {
  const userId =
    normalizePositiveInteger(
      requestedBy
    );

  if (!userId) {
    return;
  }

  const nowIso =
    new Date().toISOString();

  await env.DB.prepare(`
    UPDATE restore_requests
    SET
      status = 'expired',
      updated_at = ?
    WHERE requested_by = ?
      AND status = 'pending'
      AND datetime(expires_at) <=
        datetime(?)
  `)
    .bind(
      nowIso,
      userId,
      nowIso
    )
    .run();
}

async function getVerifiedOffsiteRestorePoint(
  env,
  backupRunId
) {
  const run =
    await getBackupRunById(
      env,
      backupRunId
    );

  if (!run) {
    return {
      ok: false,
      error:
        "restore_point_not_found",
    };
  }

  const restorable =
    run.status === "success" &&
    Boolean(
      run.archive_name &&
      run.archive_sha256 &&
      run.main_integrity ===
        "ok" &&
      run.pii_integrity ===
        "ok"
    );

  if (!restorable) {
    return {
      ok: false,
      error:
        "restore_point_not_verified",
    };
  }

  return {
    ok: true,
    point: run,
  };
}


// =========================
// RESTORE PREVIEW / VALIDATION
// Stage 2I-SR14F-C
//
// Validation is a preflight only.
// It records:
// - whether the protected request is still live;
// - whether the selected offsite backup metadata is still verified;
// - current Main/PII D1 Time Travel bookmarks as safety checkpoints.
//
// It NEVER calls a destructive D1 restore endpoint and never writes
// to MEGA or R2.
// =========================

async function ensureRestoreValidationSchema(
  env
) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS restore_validations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restore_request_id INTEGER NOT NULL,
      validation_status TEXT NOT NULL
        CHECK (
          validation_status IN (
            'ready',
            'blocked',
            'failed'
          )
        ),
      main_ready INTEGER NOT NULL DEFAULT 0
        CHECK (main_ready IN (0, 1)),
      pii_ready INTEGER NOT NULL DEFAULT 0
        CHECK (pii_ready IN (0, 1)),
      offsite_ready INTEGER NOT NULL DEFAULT 0
        CHECK (offsite_ready IN (0, 1)),
      target_timestamp TEXT,
      main_bookmark TEXT,
      pii_bookmark TEXT,
      failure_code TEXT,
      validated_by INTEGER NOT NULL,
      validated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (restore_request_id)
        REFERENCES restore_requests(id)
        ON DELETE CASCADE,
      FOREIGN KEY (validated_by)
        REFERENCES users(id)
        ON DELETE RESTRICT
    )
  `).run();

  await env.DB.prepare(`
    CREATE INDEX IF NOT EXISTS idx_restore_validations_request
    ON restore_validations(restore_request_id)
  `).run();

  await env.DB.prepare(`
    CREATE INDEX IF NOT EXISTS idx_restore_validations_status
    ON restore_validations(validation_status)
  `).run();

  await env.DB.prepare(`
    CREATE INDEX IF NOT EXISTS idx_restore_validations_validated_at
    ON restore_validations(validated_at)
  `).run();
}

function normalizeRestoreValidationRow(
  row
) {
  if (!row) {
    return null;
  }

  return {
    id:
      Number(row.id),
    restore_request_id:
      Number(
        row.restore_request_id
      ),
    validation_status:
      row.validation_status,
    main_ready:
      Number(row.main_ready) === 1,
    pii_ready:
      Number(row.pii_ready) === 1,
    offsite_ready:
      Number(row.offsite_ready) === 1,
    target_timestamp:
      row.target_timestamp ||
      null,
    main_bookmark:
      row.main_bookmark ||
      null,
    pii_bookmark:
      row.pii_bookmark ||
      null,
    failure_code:
      row.failure_code ||
      null,
    validated_by:
      Number(row.validated_by),
    validated_at:
      row.validated_at,
    created_at:
      row.created_at,
  };
}

async function getLatestRestoreValidation(
  env,
  restoreRequestId,
  requestedBy
) {
  const requestId =
    normalizePositiveInteger(
      restoreRequestId
    );

  const userId =
    normalizePositiveInteger(
      requestedBy
    );

  if (
    !requestId ||
    !userId
  ) {
    return null;
  }

  await ensureRestoreValidationSchema(
    env
  );

  const row =
    await env.DB.prepare(`
      SELECT
        rv.id,
        rv.restore_request_id,
        rv.validation_status,
        rv.main_ready,
        rv.pii_ready,
        rv.offsite_ready,
        rv.target_timestamp,
        rv.main_bookmark,
        rv.pii_bookmark,
        rv.failure_code,
        rv.validated_by,
        rv.validated_at,
        rv.created_at
      FROM restore_validations rv
      JOIN restore_requests rr
        ON rr.id =
          rv.restore_request_id
      WHERE rv.restore_request_id = ?
        AND rr.requested_by = ?
      ORDER BY
        datetime(rv.validated_at) DESC,
        rv.id DESC
      LIMIT 1
    `)
      .bind(
        requestId,
        userId
      )
      .first();

  return normalizeRestoreValidationRow(
    row
  );
}

async function getRestoreTimeTravelSafetyCheckpoints(
  env
) {
  const cloudflare =
    getCloudflareD1ReadConfiguration(
      env
    );

  if (!cloudflare.configured) {
    const checkedAt =
      new Date().toISOString();

    return {
      configured: false,
      main: {
        database:
          "housing-db",
        database_id:
          cloudflare
            .main_database_id,
        available: false,
        bookmark: null,
        checked_at:
          checkedAt,
        error:
          "time_travel_status_not_configured",
      },
      pii: {
        database:
          "housing-pii-db",
        database_id:
          cloudflare
            .pii_database_id,
        available: false,
        bookmark: null,
        checked_at:
          checkedAt,
        error:
          "time_travel_status_not_configured",
      },
    };
  }

  const [
    main,
    pii,
  ] =
    await Promise.all([
      getD1TimeTravelBookmark({
        accountId:
          cloudflare.account_id,
        databaseId:
          cloudflare.main_database_id,
        apiToken:
          cloudflare.api_token,
        databaseName:
          "housing-db",
      }),

      getD1TimeTravelBookmark({
        accountId:
          cloudflare.account_id,
        databaseId:
          cloudflare.pii_database_id,
        apiToken:
          cloudflare.api_token,
        databaseName:
          "housing-pii-db",
      }),
    ]);

  return {
    configured: true,
    main,
    pii,
  };
}

function getRestoreValidationFailureCode({
  offsiteReady,
  mainReady,
  piiReady,
  offsiteError = null,
  timeTravelConfigured = true,
}) {
  if (!offsiteReady) {
    return (
      offsiteError ||
      "offsite_restore_point_not_verified"
    );
  }

  if (!timeTravelConfigured) {
    return "time_travel_status_not_configured";
  }

  if (!mainReady) {
    return "main_time_travel_unavailable";
  }

  if (!piiReady) {
    return "pii_time_travel_unavailable";
  }

  return null;
}


// =========================
// RESTORE READINESS / FINAL PRE-RESTORE VALIDATION
// Stage 2I-SR14F-D4
//
// This layer combines the protected request, preview validation,
// verified offsite archive checks and fresh D1 Time Travel safety
// checkpoints into one immutable readiness record.
//
// It NEVER performs a restore, import, overwrite, MEGA write or R2 write.
// =========================

function normalizeRestoreReadinessRow(row) {
  if (!row) {
    return null;
  }

  return {
    id: Number(row.id),
    restore_request_id:
      Number(row.restore_request_id),
    validation_id:
      row.validation_id === null
        ? null
        : Number(row.validation_id),
    offsite_check_id:
      row.offsite_check_id === null
        ? null
        : Number(row.offsite_check_id),
    status: row.status,
    request_active:
      Number(row.request_active) === 1,
    preview_ready:
      Number(row.preview_ready) === 1,
    offsite_present:
      Number(row.offsite_present) === 1,
    sha256_verified:
      Number(row.sha256_verified) === 1,
    decryption_verified:
      Number(row.decryption_verified) === 1,
    archive_structure_verified:
      Number(row.archive_structure_verified) === 1,
    internal_checksums_verified:
      Number(row.internal_checksums_verified) === 1,
    main_sql_integrity:
      row.main_sql_integrity || null,
    pii_sql_integrity:
      row.pii_sql_integrity || null,
    main_checkpoint_bookmark:
      row.main_checkpoint_bookmark || null,
    pii_checkpoint_bookmark:
      row.pii_checkpoint_bookmark || null,
    failure_code:
      row.failure_code || null,
    checked_by:
      Number(row.checked_by),
    checked_at:
      row.checked_at,
    created_at:
      row.created_at,
  };
}

async function getLatestRestoreReadiness(
  env,
  restoreRequestId,
  requestedBy
) {
  const requestId =
    normalizePositiveInteger(
      restoreRequestId
    );

  const userId =
    normalizePositiveInteger(
      requestedBy
    );

  if (!requestId || !userId) {
    return null;
  }

  const row =
    await env.DB.prepare(`
      SELECT
        rrdy.id,
        rrdy.restore_request_id,
        rrdy.validation_id,
        rrdy.offsite_check_id,
        rrdy.status,
        rrdy.request_active,
        rrdy.preview_ready,
        rrdy.offsite_present,
        rrdy.sha256_verified,
        rrdy.decryption_verified,
        rrdy.archive_structure_verified,
        rrdy.internal_checksums_verified,
        rrdy.main_sql_integrity,
        rrdy.pii_sql_integrity,
        rrdy.main_checkpoint_bookmark,
        rrdy.pii_checkpoint_bookmark,
        rrdy.failure_code,
        rrdy.checked_by,
        rrdy.checked_at,
        rrdy.created_at
      FROM restore_readiness rrdy
      JOIN restore_requests rr
        ON rr.id = rrdy.restore_request_id
      WHERE rrdy.restore_request_id = ?
        AND rr.requested_by = ?
      ORDER BY
        datetime(rrdy.checked_at) DESC,
        rrdy.id DESC
      LIMIT 1
    `)
      .bind(requestId, userId)
      .first();

  return normalizeRestoreReadinessRow(
    row
  );
}

async function getLatestCompletedOffsiteCheck(
  env,
  restoreRequestId,
  requestedBy
) {
  const requestId =
    normalizePositiveInteger(
      restoreRequestId
    );

  const userId =
    normalizePositiveInteger(
      requestedBy
    );

  if (!requestId || !userId) {
    return null;
  }

  return await env.DB.prepare(`
    SELECT
      roc.id,
      roc.restore_request_id,
      roc.status,
      roc.archive_name,
      roc.expected_sha256,
      roc.actual_sha256,
      roc.sha256_verified,
      roc.decryption_verified,
      roc.archive_structure_verified,
      roc.internal_checksums_verified,
      roc.main_sql_integrity,
      roc.pii_sql_integrity,
      roc.failure_code,
      roc.completed_at,
      roc.content_validated_at,
      roc.created_at
    FROM restore_offsite_checks roc
    JOIN restore_requests rr
      ON rr.id = roc.restore_request_id
    WHERE roc.restore_request_id = ?
      AND rr.requested_by = ?
    ORDER BY
      datetime(
        COALESCE(
          roc.content_validated_at,
          roc.completed_at,
          roc.created_at
        )
      ) DESC,
      roc.id DESC
    LIMIT 1
  `)
    .bind(requestId, userId)
    .first();
}

function getRestoreReadinessFailureCode({
  requestActive,
  previewReady,
  offsitePresent,
  sha256Verified,
  decryptionVerified,
  archiveStructureVerified,
  internalChecksumsVerified,
  mainSqlIntegrity,
  piiSqlIntegrity,
  mainCheckpointReady,
  piiCheckpointReady,
}) {
  if (!requestActive) {
    return "restore_request_not_active";
  }

  if (!previewReady) {
    return "preview_validation_not_ready";
  }

  if (!offsitePresent) {
    return "offsite_archive_not_present";
  }

  if (!sha256Verified) {
    return "offsite_sha256_not_verified";
  }

  if (!decryptionVerified) {
    return "offsite_decryption_not_verified";
  }

  if (!archiveStructureVerified) {
    return "archive_structure_not_verified";
  }

  if (!internalChecksumsVerified) {
    return "internal_checksums_not_verified";
  }

  if (mainSqlIntegrity !== "ok") {
    return "main_sql_integrity_not_ok";
  }

  if (piiSqlIntegrity !== "ok") {
    return "pii_sql_integrity_not_ok";
  }

  if (!mainCheckpointReady) {
    return "main_time_travel_checkpoint_unavailable";
  }

  if (!piiCheckpointReady) {
    return "pii_time_travel_checkpoint_unavailable";
  }

  return null;
}

function getDatePartsInTimeZone(date, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  const parts = Object.fromEntries(
    formatter
      .formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value])
  );

  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

function getTimeZoneOffsetMilliseconds(date, timeZone) {
  const parts = getDatePartsInTimeZone(date, timeZone);

  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );

  return asUtc - date.getTime();
}

function zonedDateTimeToIso({
  year,
  month,
  day,
  hour,
  minute,
  second,
  timeZone,
}) {
  let utcTimestamp = Date.UTC(
    year,
    month - 1,
    day,
    hour,
    minute,
    second
  );

  for (let iteration = 0; iteration < 3; iteration += 1) {
    const offset = getTimeZoneOffsetMilliseconds(
      new Date(utcTimestamp),
      timeZone
    );

    utcTimestamp = Date.UTC(
      year,
      month - 1,
      day,
      hour,
      minute,
      second
    ) - offset;
  }

  return new Date(utcTimestamp).toISOString();
}

function addDaysToUtcDate(date, days) {
  const result = new Date(date.getTime());
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function calculateWaterReportingPeriod({
  year,
  month,
  daysBeforeMonthEnd,
  daysAfterMonthEnd,
  timeZone,
}) {
  const monthEndDate = new Date(
    Date.UTC(year, month, 0, 12, 0, 0)
  );

  const openDate = addDaysToUtcDate(
    monthEndDate,
    -daysBeforeMonthEnd
  );

  const closeDate = addDaysToUtcDate(
    monthEndDate,
    daysAfterMonthEnd
  );

  const collectionOpensAt = zonedDateTimeToIso({
    year: openDate.getUTCFullYear(),
    month: openDate.getUTCMonth() + 1,
    day: openDate.getUTCDate(),
    hour: 0,
    minute: 0,
    second: 0,
    timeZone,
  });

  const collectionClosesAt = zonedDateTimeToIso({
    year: closeDate.getUTCFullYear(),
    month: closeDate.getUTCMonth() + 1,
    day: closeDate.getUTCDate(),
    hour: 23,
    minute: 59,
    second: 59,
    timeZone,
  });

  return {
    period_year: year,
    period_month: month,
    collection_opens_at: collectionOpensAt,
    collection_closes_at: collectionClosesAt,
  };
}

function getNextYearMonth(year, month) {
  if (month === 12) {
    return {
      year: year + 1,
      month: 1,
    };
  }

  return {
    year,
    month: month + 1,
  };
}


// PR-9K.2C — Automatic water reporting period generation.
// Does not change period statuses or publish announcements.
async function ensureAutomaticWaterReportingPeriods(
  env,
  now = new Date()
) {
  const settings = await getWaterReportingSettings(env);
  const timeZone = settings.timezone;

  const current = getDatePartsInTimeZone(
    now,
    timeZone
  );

  const next = getNextYearMonth(
    current.year,
    current.month
  );

  const previous =
    current.month === 1
      ? {
          year: current.year - 1,
          month: 12,
        }
      : {
          year: current.year,
          month: current.month - 1,
        };

  const previousCalculated = calculateWaterReportingPeriod({
    year: previous.year,
    month: previous.month,
    daysBeforeMonthEnd:
      Number(settings.days_before_month_end),
    daysAfterMonthEnd:
      Number(settings.days_after_month_end),
    timeZone,
  });

  const previousStillActive =
    new Date(previousCalculated.collection_closes_at)
      .getTime() > now.getTime();

  const months = [
    ...(previousStillActive ? [previous] : []),
    {
      year: current.year,
      month: current.month,
    },
    next,
  ];

  const results = [];

  for (const item of months) {
    const calculated = calculateWaterReportingPeriod({
      year: item.year,
      month: item.month,
      daysBeforeMonthEnd:
        Number(settings.days_before_month_end),
      daysAfterMonthEnd:
        Number(settings.days_after_month_end),
      timeZone,
    });

    const existing = await env.DB.prepare(`
      SELECT id, status
      FROM water_reporting_periods
      WHERE period_year = ?
        AND period_month = ?
      LIMIT 1
    `)
      .bind(item.year, item.month)
      .first();

    if (existing) {
      results.push({
        year: item.year,
        month: item.month,
        action: "existing",
        period_id: existing.id,
      });
      continue;
    }

    if (
      new Date(calculated.collection_closes_at)
        .getTime() <= now.getTime()
    ) {
      results.push({
        year: item.year,
        month: item.month,
        action: "expired_skipped",
      });
      continue;
    }

    const overlap = await findWaterReportingPeriodOverlap(
      env,
      calculated.collection_opens_at,
      calculated.collection_closes_at
    );

    if (overlap) {
      results.push({
        year: item.year,
        month: item.month,
        action: "overlap_skipped",
        overlap_period_id: overlap.id,
      });
      continue;
    }

    const insert = await env.DB.prepare(`
      INSERT OR IGNORE INTO water_reporting_periods (
        period_year,
        period_month,
        status,
        collection_opens_at,
        collection_closes_at,
        notes,
        created_at,
        updated_at
      )
      SELECT
        ?, ?, 'scheduled', ?, ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1
        FROM water_reporting_periods
        WHERE
          datetime(collection_opens_at) <= datetime(?)
          AND datetime(collection_closes_at) >= datetime(?)
      )
    `)
      .bind(
        item.year,
        item.month,
        calculated.collection_opens_at,
        calculated.collection_closes_at,
        "Automatically generated by PR-9K.2 period lifecycle",
        now.toISOString(),
        now.toISOString(),
        calculated.collection_closes_at,
        calculated.collection_opens_at
      )
      .run();

    if (insert.meta?.changes === 1) {
      results.push({
        year: item.year,
        month: item.month,
        action: "created",
        period_id: insert.meta?.last_row_id || null,
      });
      continue;
    }

    const existingAfterInsert = await env.DB.prepare(`
      SELECT id, status
      FROM water_reporting_periods
      WHERE period_year = ?
        AND period_month = ?
      LIMIT 1
    `)
      .bind(item.year, item.month)
      .first();

    if (existingAfterInsert) {
      results.push({
        year: item.year,
        month: item.month,
        action: "already_created",
        period_id: existingAfterInsert.id,
      });
      continue;
    }

    const overlapAfterInsert =
      await findWaterReportingPeriodOverlap(
        env,
        calculated.collection_opens_at,
        calculated.collection_closes_at
      );

    results.push({
      year: item.year,
      month: item.month,
      action: overlapAfterInsert
        ? "overlap_skipped"
        : "insert_skipped_unknown",
      overlap_period_id:
        overlapAfterInsert?.id || null,
    });
  }

  const unresolved = results.some(
    (item) => item.action === "insert_skipped_unknown"
  );

  return {
    ok: !unresolved,
    results,
  };
}

async function resolveManagedWaterReportingMonth(env, timeZone) {
  const scheduledPeriod = await env.DB.prepare(`
    SELECT
      id,
      period_year,
      period_month,
      status,
      collection_opens_at,
      collection_closes_at
    FROM water_reporting_periods
    WHERE status = 'scheduled'
    ORDER BY period_year ASC, period_month ASC
    LIMIT 1
  `).first();

  if (scheduledPeriod) {
    return {
      year: Number(scheduledPeriod.period_year),
      month: Number(scheduledPeriod.period_month),
      existing_period: scheduledPeriod,
    };
  }

  const openPeriod = await env.DB.prepare(`
    SELECT
      id,
      period_year,
      period_month,
      status,
      collection_opens_at,
      collection_closes_at
    FROM water_reporting_periods
    WHERE status = 'open'
    ORDER BY period_year DESC, period_month DESC
    LIMIT 1
  `).first();

  if (openPeriod) {
    const next = getNextYearMonth(
      Number(openPeriod.period_year),
      Number(openPeriod.period_month)
    );

    return {
      ...next,
      existing_period: null,
    };
  }

  const nowParts = getDatePartsInTimeZone(
    new Date(),
    timeZone
  );

  return {
    year: nowParts.year,
    month: nowParts.month,
    existing_period: null,
  };
}

async function findWaterReportingPeriodOverlap(
  env,
  collectionOpensAt,
  collectionClosesAt,
  excludedPeriodId = null
) {
  const overlap = await env.DB.prepare(`
    SELECT
      id,
      period_year,
      period_month,
      status,
      collection_opens_at,
      collection_closes_at
    FROM water_reporting_periods
    WHERE (? IS NULL OR id <> ?)
      AND datetime(collection_opens_at) <= datetime(?)
      AND datetime(collection_closes_at) >= datetime(?)
    ORDER BY period_year, period_month
    LIMIT 1
  `)
    .bind(
      excludedPeriodId,
      excludedPeriodId,
      collectionClosesAt,
      collectionOpensAt
    )
    .first();

  return overlap || null;
}

async function commitManagedWaterPeriodAndSettings(
  env,
  periodStatement,
  {
    daysBeforeMonthEnd,
    daysAfterMonthEnd,
    timeZone,
    adminUserId,
    nowIso,
  }
) {
  return await env.DB.batch([
    periodStatement,

    // SQL conflict gate: changes() is evaluated immediately
    // after the period INSERT/UPDATE in the same batch.
    // CHECK (id = 1) rejects the deliberately invalid id=2.
    env.DB.prepare(`
      INSERT INTO water_reporting_settings (
        id,
        days_before_month_end,
        days_after_month_end,
        timezone
      )
      SELECT 2, 0, 0, ?
      WHERE changes() = 0
    `).bind(timeZone),

    env.DB.prepare(`
      UPDATE water_reporting_settings
      SET
        days_before_month_end = ?,
        days_after_month_end = ?,
        timezone = ?,
        updated_by = ?,
        updated_at = ?
      WHERE id = ?
    `).bind(
      daysBeforeMonthEnd,
      daysAfterMonthEnd,
      timeZone,
      adminUserId,
      nowIso,
      WATER_REPORTING_SETTINGS_ID
    ),

    // Settings integrity gate:
    // the preceding UPDATE must affect one settings row.
    // If it changed zero rows, deliberately violate NOT NULL.
    // This is a technical integrity failure, not a period conflict.
    env.DB.prepare(`
      INSERT INTO water_reporting_settings (
        id,
        days_before_month_end,
        days_after_month_end,
        timezone
      )
      SELECT 1, NULL, 0, ?
      WHERE changes() = 0
    `).bind(timeZone),
  ]);
}

async function upsertManagedWaterReportingPeriod({
  env,
  adminUserId,
  daysBeforeMonthEnd,
  daysAfterMonthEnd,
  timeZone,
}) {
  const syncResult =
    await syncWaterReportingPeriodStatuses(env);

  if (syncResult.skipped || !syncResult.ok) {
    throw new Error(
      "water_reporting_lifecycle_unavailable: " +
      (syncResult.reason || "synchronization_failed")
    );
  }

  const managedMonth = await resolveManagedWaterReportingMonth(
    env,
    timeZone
  );

  const calculatedPeriod = calculateWaterReportingPeriod({
    year: managedMonth.year,
    month: managedMonth.month,
    daysBeforeMonthEnd,
    daysAfterMonthEnd,
    timeZone,
  });

  const overlap = await findWaterReportingPeriodOverlap(
    env,
    calculatedPeriod.collection_opens_at,
    calculatedPeriod.collection_closes_at,
    managedMonth.existing_period?.id || null
  );

  if (overlap) {
    return {
      ok: false,
      error: "water_reporting_period_overlap",
      overlap_period: overlap,
      calculated_period: calculatedPeriod,
    };
  }

  const nowIso = new Date().toISOString();

  if (managedMonth.existing_period) {
    const transactionResults =
      await commitManagedWaterPeriodAndSettings(
        env,
        env.DB.prepare(`
      UPDATE water_reporting_periods
      SET
        collection_opens_at = ?,
        collection_closes_at = ?,
        notes = CASE
          WHEN notes IS NULL OR TRIM(notes) = ''
            THEN 'Managed from Water Reporting Settings'
          ELSE notes
        END,
        updated_at = ?
      WHERE id = ?
        AND status = 'scheduled'
        AND NOT EXISTS (
          SELECT 1
          FROM water_reporting_periods AS other
          WHERE other.id <> water_reporting_periods.id
            AND datetime(other.collection_opens_at) <= datetime(?)
            AND datetime(other.collection_closes_at) >= datetime(?)
        )
    `)
      .bind(
        calculatedPeriod.collection_opens_at,
        calculatedPeriod.collection_closes_at,
        nowIso,
        managedMonth.existing_period.id,
        calculatedPeriod.collection_closes_at,
        calculatedPeriod.collection_opens_at
      ),
        {
          daysBeforeMonthEnd,
          daysAfterMonthEnd,
          timeZone,
          adminUserId,
          nowIso,
        }
      );

    const updateResult = transactionResults[0];

    if (updateResult.meta?.changes !== 1) {
      return {
        ok: false,
        error: "water_reporting_period_update_conflict",
        period_id: managedMonth.existing_period.id,
        calculated_period: calculatedPeriod,
      };
    }

    return {
      ok: true,
      action: "updated",
      period_id: managedMonth.existing_period.id,
      calculated_period: calculatedPeriod,
    };
  }

  const duplicateMonth = await env.DB.prepare(`
    SELECT id, status
    FROM water_reporting_periods
    WHERE period_year = ?
      AND period_month = ?
    LIMIT 1
  `)
    .bind(
      calculatedPeriod.period_year,
      calculatedPeriod.period_month
    )
    .first();

  if (duplicateMonth) {
    return {
      ok: false,
      error: "water_reporting_period_month_exists",
      existing_period: duplicateMonth,
      calculated_period: calculatedPeriod,
    };
  }

  const transactionResults =
      await commitManagedWaterPeriodAndSettings(
        env,
        env.DB.prepare(`
    INSERT OR IGNORE INTO water_reporting_periods (
      period_year,
      period_month,
      status,
      collection_opens_at,
      collection_closes_at,
      notes,
      created_at,
      updated_at
    )
    SELECT
      ?, ?, 'scheduled', ?, ?, ?, ?, ?
    WHERE NOT EXISTS (
      SELECT 1
      FROM water_reporting_periods
      WHERE datetime(collection_opens_at) <= datetime(?)
        AND datetime(collection_closes_at) >= datetime(?)
    )
  `)
    .bind(
      calculatedPeriod.period_year,
      calculatedPeriod.period_month,
      calculatedPeriod.collection_opens_at,
      calculatedPeriod.collection_closes_at,
      `Automatically generated from Water Reporting Settings by user ${adminUserId}`,
      nowIso,
      nowIso,
      calculatedPeriod.collection_closes_at,
      calculatedPeriod.collection_opens_at
    ),
        {
          daysBeforeMonthEnd,
          daysAfterMonthEnd,
          timeZone,
          adminUserId,
          nowIso,
        }
      );

    const result = transactionResults[0];

  if (result.meta?.changes !== 1) {
    const existingAfterInsert = await env.DB.prepare(`
      SELECT id, status
      FROM water_reporting_periods
      WHERE period_year = ?
        AND period_month = ?
      LIMIT 1
    `)
      .bind(
        calculatedPeriod.period_year,
        calculatedPeriod.period_month
      )
      .first();

    if (existingAfterInsert) {
      return {
        ok: false,
        error: "water_reporting_period_month_exists",
        existing_period: existingAfterInsert,
        calculated_period: calculatedPeriod,
      };
    }

    const overlapAfterInsert =
      await findWaterReportingPeriodOverlap(
        env,
        calculatedPeriod.collection_opens_at,
        calculatedPeriod.collection_closes_at
      );

    if (overlapAfterInsert) {
      return {
        ok: false,
        error: "water_reporting_period_overlap",
        overlap_period: overlapAfterInsert,
        calculated_period: calculatedPeriod,
      };
    }

    return {
      ok: false,
      error: "water_reporting_period_insert_conflict",
      calculated_period: calculatedPeriod,
    };
  }

  return {
    ok: true,
    action: "created",
    period_id: result.meta.last_row_id,
    calculated_period: calculatedPeriod,
  };
}

function getRestoreExecutionArmConfirmationPhrase(
  restoreRequestId
) {
  return `${RESTORE_EXECUTION_ARM_CONFIRMATION_PREFIX} ${restoreRequestId}`;
}


function getRestoreExecutionDispatchConfirmationPhrase(
  restoreRequestId
) {
  return `${RESTORE_EXECUTION_DISPATCH_CONFIRMATION_PREFIX} ${restoreRequestId}`;
}

function normalizeRestoreExecutionArmRow(row) {
  if (!row) {
    return null;
  }

  return {
    id:
      Number(row.id),
    restore_request_id:
      Number(row.restore_request_id),
    readiness_id:
      Number(row.readiness_id),
    status:
      row.status,
    armed_by:
      Number(row.armed_by),
    armed_at:
      row.armed_at,
    expires_at:
      row.expires_at,
    consumed_at:
      row.consumed_at || null,
    cancelled_at:
      row.cancelled_at || null,
    created_at:
      row.created_at,
    updated_at:
      row.updated_at,
  };
}

async function expireRestoreExecutionArms(
  env,
  armedBy = null
) {
  const nowIso =
    new Date().toISOString();

  if (armedBy) {
    await env.DB.prepare(`
      UPDATE restore_execution_arms
      SET
        status = 'expired',
        updated_at = ?
      WHERE status = 'armed'
        AND armed_by = ?
        AND datetime(expires_at) <= datetime(?)
    `)
      .bind(
        nowIso,
        armedBy,
        nowIso
      )
      .run();

    return;
  }

  await env.DB.prepare(`
    UPDATE restore_execution_arms
    SET
      status = 'expired',
      updated_at = ?
    WHERE status = 'armed'
      AND datetime(expires_at) <= datetime(?)
  `)
    .bind(
      nowIso,
      nowIso
    )
    .run();
}

async function getActiveRestoreExecutionArm(
  env,
  armedBy
) {
  const userId =
    normalizePositiveInteger(
      armedBy
    );

  if (!userId) {
    return null;
  }

  await expireRestoreExecutionArms(
    env,
    userId
  );

  const row =
    await env.DB.prepare(`
      SELECT
        id,
        restore_request_id,
        readiness_id,
        status,
        armed_by,
        armed_at,
        expires_at,
        consumed_at,
        cancelled_at,
        created_at,
        updated_at
      FROM restore_execution_arms
      WHERE armed_by = ?
        AND status = 'armed'
        AND datetime(expires_at) > datetime(?)
      ORDER BY id DESC
      LIMIT 1
    `)
      .bind(
        userId,
        new Date().toISOString()
      )
      .first();

  return normalizeRestoreExecutionArmRow(
    row
  );
}

async function sha256Hex(value) {
  const bytes =
    encoder.encode(
      String(value)
    );

  const digest =
    await crypto.subtle.digest(
      "SHA-256",
      bytes
    );

  return Array.from(
    new Uint8Array(digest)
  )
    .map((byte) =>
      byte
        .toString(16)
        .padStart(2, "0")
    )
    .join("");
}

function generateRestoreExecutionToken() {
  const bytes =
    new Uint8Array(32);

  crypto.getRandomValues(bytes);

  return base64url(bytes);
}

function isRestoreReadinessFresh(
  readiness
) {
  if (
    !readiness ||
    !readiness.checked_at
  ) {
    return false;
  }

  const checkedAt =
    Date.parse(
      readiness.checked_at
    );

  if (!Number.isFinite(checkedAt)) {
    return false;
  }

  const ageMs =
    Date.now() - checkedAt;

  return (
    ageMs >= 0 &&
    ageMs <=
      RESTORE_READINESS_MAX_AGE_MINUTES *
        60 *
        1000
  );
}


function constantTimeEqualHex(
  left,
  right
) {
  const a =
    String(left || "")
      .toLowerCase();

  const b =
    String(right || "")
      .toLowerCase();

  if (
    !/^[0-9a-f]{64}$/.test(a) ||
    !/^[0-9a-f]{64}$/.test(b)
  ) {
    return false;
  }

  let diff = 0;

  for (
    let index = 0;
    index < 64;
    index += 1
  ) {
    diff |=
      a.charCodeAt(index) ^
      b.charCodeAt(index);
  }

  return diff === 0;
}

async function getRestoreExecutionArmForDryRun(
  env,
  armId,
  armedBy
) {
  const normalizedArmId =
    normalizePositiveInteger(
      armId
    );

  const normalizedUserId =
    normalizePositiveInteger(
      armedBy
    );

  if (
    !normalizedArmId ||
    !normalizedUserId
  ) {
    return null;
  }

  await expireRestoreExecutionArms(
    env,
    normalizedUserId
  );

  return env.DB.prepare(`
    SELECT
      id,
      restore_request_id,
      readiness_id,
      status,
      execution_token_hash,
      armed_by,
      armed_at,
      expires_at,
      consumed_at,
      cancelled_at,
      created_at,
      updated_at
    FROM restore_execution_arms
    WHERE id = ?
      AND armed_by = ?
    LIMIT 1
  `)
    .bind(
      normalizedArmId,
      normalizedUserId
    )
    .first();
}


// =========================
// WATER CERTIFICATE STORAGE
// =========================

const WATER_CERTIFICATE_MAX_SIZE_BYTES =
  10 * 1024 * 1024;

function hasWaterCertificateStorage(
  env
) {

  return Boolean(
    env?.WATER_CERTIFICATES &&
    typeof env.WATER_CERTIFICATES.put ===
      "function" &&
    typeof env.WATER_CERTIFICATES.get ===
      "function"
  );
}

const WATER_CERTIFICATE_ALLOWED_EXTENSIONS = [
  ".pdf",
  ".edoc",
  ".asice",
];

const WATER_CERTIFICATE_ALLOWED_MIME_TYPES = [
  "application/pdf",
  "application/x-pdf",
  "application/vnd.etsi.asic-e+zip",
  "application/vnd.etsi.asic-s+zip",
  "application/zip",
  "application/octet-stream",
];

function getCertificateFileExtension(
  fileName
) {

  const normalizedName =
    String(
      fileName || ""
    )
      .trim()
      .toLowerCase();

  const dotIndex =
    normalizedName.lastIndexOf(
      "."
    );

  if (dotIndex < 0) {
    return "";
  }

  return normalizedName.slice(
    dotIndex
  );
}

function sanitizeCertificateFileName(
  fileName
) {

  const originalName =
    String(
      fileName || "calibration-document.pdf"
    ).trim();

  const extension =
    getCertificateFileExtension(
      originalName
    );

  const safeExtension =
    WATER_CERTIFICATE_ALLOWED_EXTENSIONS
      .includes(extension)
      ? extension
      : ".pdf";

  const baseName =
    originalName
      .replace(
        /\.[^.]+$/,
        ""
      )
      .replace(
        /[^a-zA-Z0-9._-]+/g,
        "-"
      )
      .replace(
        /-+/g,
        "-"
      )
      .replace(
        /^[-.]+|[-.]+$/g,
        ""
      ) ||
    "calibration-document";

  return `${baseName}${safeExtension}`;
}

function isAllowedCertificateFile({
  fileName,
  mimeType,
}) {

  const extension =
    getCertificateFileExtension(
      fileName
    );

  const normalizedType =
    String(
      mimeType || ""
    )
      .trim()
      .toLowerCase();

  if (
    !WATER_CERTIFICATE_ALLOWED_EXTENSIONS
      .includes(extension)
  ) {
    return false;
  }

  if (
    normalizedType &&
    !WATER_CERTIFICATE_ALLOWED_MIME_TYPES
      .includes(normalizedType)
  ) {
    return false;
  }

  return true;
}

function getStoredCertificateMimeType({
  fileName,
  mimeType,
}) {

  const extension =
    getCertificateFileExtension(
      fileName
    );

  const normalizedType =
    String(
      mimeType || ""
    )
      .trim()
      .toLowerCase();

  if (extension === ".pdf") {
    return "application/pdf";
  }

  if (extension === ".asice") {
    return (
      normalizedType ||
      "application/vnd.etsi.asic-e+zip"
    );
  }

  if (extension === ".edoc") {
    return (
      normalizedType ||
      "application/octet-stream"
    );
  }

  return (
    normalizedType ||
    "application/octet-stream"
  );
}

function buildWaterCertificateKey({
  apartmentId,
  meterId,
  calibrationDate,
  fileName,
}) {

  const safeApartmentId =
    Number(apartmentId);

  const safeMeterId =
    Number(meterId);

  const safeCalibrationDate =
    String(
      calibrationDate || ""
    )
      .trim()
      .replace(
        /[^0-9-]/g,
        ""
      ) ||
    new Date()
      .toISOString()
      .slice(0, 10);

  const uniqueId =
    crypto.randomUUID();

  const safeFileName =
    sanitizeCertificateFileName(
      fileName
    );

  return [
    "water-meters",
    `apartment-${safeApartmentId}`,
    `meter-${safeMeterId}`,
    "calibrations",
    `${safeCalibrationDate}-${uniqueId}-${safeFileName}`,
  ].join("/");
}


function isValidIsoDate(
  value
) {

  const normalized =
    String(
      value || ""
    ).trim();

  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(
      normalized
    )
  ) {
    return false;
  }

  const date =
    new Date(
      `${normalized}T00:00:00Z`
    );

  return (
    !Number.isNaN(
      date.getTime()
    ) &&
    date.toISOString()
      .slice(0, 10) ===
      normalized
  );
}

function addMonthsToIsoDate(
  isoDate,
  months
) {

  const [
    year,
    month,
    day,
  ] =
    isoDate
      .split("-")
      .map(Number);

  const target =
    new Date(
      Date.UTC(
        year,
        month - 1 + months,
        1
      )
    );

  const lastDay =
    new Date(
      Date.UTC(
        target.getUTCFullYear(),
        target.getUTCMonth() + 1,
        0
      )
    )
      .getUTCDate();

  target.setUTCDate(
    Math.min(
      day,
      lastDay
    )
  );

  return target
    .toISOString()
    .slice(0, 10);
}

// =========================
// ROUTES
// =========================

// =========================
// PUBLIC CONTACT SETTINGS
// PR-1J:
// Intentionally unauthenticated because Login needs these contacts
// before a user has an MVX session. No other system settings are exposed.
// =========================
Router.register(
  "GET",
  "/api/public/contact-settings",
  async (ctx) => {
    const settings =
      await getPublicContactSettings(
        ctx.env
      );

    if (!settings) {
      return {
        ok: true,
        support_email: null,
        support_phone: null,
      };
    }

    return {
      ok: true,
      support_email:
        settings.support_email ||
        null,
      support_phone:
        settings.support_phone ||
        null,
    };
  }
);

// =========================
// ADMIN CONTACT SETTINGS
// =========================
Router.register(
  "GET",
  "/api/admin/contact-settings",
  async (ctx) => {
    const admin =
      await Auth.requireAdminReader(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const settings =
      await getPublicContactSettings(
        ctx.env
      );

    return {
      ok: true,
      settings: settings || {
        id:
          PUBLIC_CONTACT_SETTINGS_ID,
        support_email: null,
        support_phone: null,
        updated_by: null,
        created_at: null,
        updated_at: null,
      },
    };
  }
);

Router.register(
  "POST",
  "/api/admin/contact-settings",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const supportEmail =
      normalizeSupportEmail(
        body.support_email
      );

    const supportPhone =
      normalizeSupportPhone(
        body.support_phone
      );

    if (!supportEmail) {
      return {
        error:
          "invalid_support_email"
      };
    }

    if (!supportPhone) {
      return {
        error:
          "invalid_support_phone"
      };
    }

    await ensurePublicContactSettingsTable(
      ctx.env
    );

    const nowIso =
      new Date().toISOString();

    await ctx.env.DB.prepare(`
      UPDATE public_contact_settings
      SET
        support_email = ?,
        support_phone = ?,
        updated_by = ?,
        updated_at = ?
      WHERE id = ?
    `)
      .bind(
        supportEmail,
        supportPhone,
        admin.user_id,
        nowIso,
        PUBLIC_CONTACT_SETTINGS_ID
      )
      .run();

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.contact_settings_update",
        targetType:
          "public_contact_settings",
        targetId:
          String(
            PUBLIC_CONTACT_SETTINGS_ID
          ),
        details: {
          contact_fields_updated: 2,
        },
      }
    );

    return {
      ok: true,
      settings:
        await getPublicContactSettings(
          ctx.env
        ),
    };
  }
);



// =========================
// FACILITY ADMINISTRATION CONTACTS
// PR-9K:
// - authenticated users may read operational administration contacts;
// - only administrators may update them;
// - contact values are intentionally excluded from security-audit details.
// =========================

Router.register(
  "GET",
  "/api/administration-contacts",
  async (ctx) => {
    const user =
      await Auth.requireUser(
        ctx
      );

    if (!user) {
      return {
        error: "unauthorized"
      };
    }

    return {
      ok: true,
      contacts:
        await getFacilityAdministrationContacts(
          ctx.env
        ),
    };
  }
);

Router.register(
  "GET",
  "/api/admin/administration-contacts",
  async (ctx) => {
    const admin =
      await Auth.requireAdminReader(
        ctx
      );

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    return {
      ok: true,
      contacts:
        await getFacilityAdministrationContacts(
          ctx.env
        ),
    };
  }
);

Router.register(
  "POST",
  "/api/admin/administration-contacts",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(
        ctx
      );

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    if (
      !Array.isArray(
        body.contacts
      )
    ) {
      return {
        error:
          "invalid_administration_contacts"
      };
    }

    if (
      body.contacts.length !==
      FACILITY_ADMINISTRATION_CONTACT_ROLES.length
    ) {
      return {
        error:
          "invalid_administration_contacts"
      };
    }

    const seenRoles =
      new Set();

    const normalizedContacts =
      [];

    for (
      const contact
      of body.contacts
    ) {
      const roleKey =
        String(
          contact?.role_key ||
          ""
        ).trim();

      if (
        !FACILITY_ADMINISTRATION_CONTACT_ROLES.includes(
          roleKey
        ) ||
        seenRoles.has(
          roleKey
        )
      ) {
        return {
          error:
            "invalid_administration_contact_role"
        };
      }

      seenRoles.add(
        roleKey
      );

      const displayName =
        normalizeAdministrationContactName(
          contact?.display_name
        );

      if (!displayName.valid) {
        return {
          error:
            "invalid_administration_contact_name"
        };
      }

      const phone =
        normalizeAdministrationContactPhone(
          contact?.phone
        );

      if (!phone.valid) {
        return {
          error:
            "invalid_administration_contact_phone"
        };
      }

      const email =
        normalizeAdministrationContactEmail(
          contact?.email
        );

      if (!email.valid) {
        return {
          error:
            "invalid_administration_contact_email"
        };
      }

      normalizedContacts.push({
        role_key:
          roleKey,
        display_name:
          displayName.value,
        phone:
          phone.value,
        email:
          email.value,
      });
    }

    const nowIso =
      new Date()
        .toISOString();

    const statements =
      normalizedContacts.map(
        (contact) =>
          ctx.env.DB.prepare(`
            INSERT INTO facility_administration_contacts (
              facility_id,
              role_key,
              display_name,
              phone,
              email,
              updated_by,
              updated_at
            )
            VALUES (
              1,
              ?,
              ?,
              ?,
              ?,
              ?,
              ?
            )
            ON CONFLICT (
              facility_id,
              role_key
            )
            DO UPDATE SET
              display_name =
                excluded.display_name,
              phone =
                excluded.phone,
              email =
                excluded.email,
              updated_by =
                excluded.updated_by,
              updated_at =
                excluded.updated_at
          `).bind(
            contact.role_key,
            contact.display_name,
            contact.phone,
            contact.email,
            admin.user_id,
            nowIso
          )
      );

    await ctx.env.DB.batch(
      statements
    );

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.administration_contacts_update",
        targetType:
          "facility_administration_contacts",
        targetId:
          "1",
        details: {
          contact_roles_updated:
            FACILITY_ADMINISTRATION_CONTACT_ROLES.length,
        },
      }
    );

    return {
      ok: true,
      contacts:
        await getFacilityAdministrationContacts(
          ctx.env
        ),
    };
  }
);


// =========================
// ANNOUNCEMENT HELPERS
// =========================

const ANNOUNCEMENT_TARGET_TYPES = [
  "all",
  "section",
  "apartment",
  "role",
  "user",
];

function normalizeAnnouncementDateTime(
  value
) {
  const normalized =
    String(
      value || ""
    ).trim();

  if (!normalized) {
    return null;
  }

  const date =
    new Date(
      normalized
    );

  if (
    Number.isNaN(
      date.getTime()
    )
  ) {
    return null;
  }

  return date.toISOString();
}

function normalizeAnnouncementStatus(
  value
) {
  const normalized =
    String(
      value || "draft"
    )
      .trim()
      .toLowerCase();

  return [
    "draft",
    "published",
    "archived",
  ].includes(normalized)
    ? normalized
    : null;
}

function normalizeAnnouncementPriority(
  value
) {
  const normalized =
    String(
      value || "normal"
    )
      .trim()
      .toLowerCase();

  return [
    "normal",
    "important",
  ].includes(normalized)
    ? normalized
    : null;
}

function normalizeAnnouncementTargets(
  value
) {
  if (!Array.isArray(value)) {
    return [];
  }

  const unique =
    new Map();

  for (const item of value) {
    const type =
      String(
        item?.type || ""
      )
        .trim()
        .toLowerCase();

    if (
      !ANNOUNCEMENT_TARGET_TYPES
        .includes(type)
    ) {
      continue;
    }

    const rawValue =
      type === "all"
        ? null
        : String(
            item?.value ?? ""
          ).trim();

    if (
      type !== "all" &&
      !rawValue
    ) {
      continue;
    }

    if (
      [
        "apartment",
        "user",
      ].includes(type)
    ) {
      const numericValue =
        Number(rawValue);

      if (
        !Number.isInteger(
          numericValue
        ) ||
        numericValue <= 0
      ) {
        continue;
      }
    }

    const key =
      `${type}:${rawValue || ""}`;

    unique.set(
      key,
      {
        type,
        value: rawValue,
      }
    );
  }

  if (
    unique.has("all:")
  ) {
    return [
      {
        type: "all",
        value: null,
      },
    ];
  }

  return Array.from(
    unique.values()
  );
}

async function validateAnnouncementTargets(
  env,
  targets
) {
  if (
    !Array.isArray(targets) ||
    targets.length === 0
  ) {
    return {
      ok: false,
      error:
        "announcement_targets_required",
    };
  }

  for (const target of targets) {
    if (
      target.type === "all"
    ) {
      continue;
    }

    if (
      target.type === "section"
    ) {
      const found =
        await env.DB.prepare(`
          SELECT 1
          FROM apartments
          WHERE CAST(section AS TEXT) = ?
          LIMIT 1
        `)
          .bind(
            target.value
          )
          .first();

      if (!found) {
        return {
          ok: false,
          error:
            "invalid_announcement_section_target",
        };
      }
    }

    if (
      target.type === "apartment"
    ) {
      const found =
        await env.DB.prepare(`
          SELECT 1
          FROM apartments
          WHERE id = ?
          LIMIT 1
        `)
          .bind(
            Number(
              target.value
            )
          )
          .first();

      if (!found) {
        return {
          ok: false,
          error:
            "invalid_announcement_apartment_target",
        };
      }
    }

    if (
      target.type === "role"
    ) {
      const found =
        await env.DB.prepare(`
          SELECT 1
          FROM roles
          WHERE name = ?
          LIMIT 1
        `)
          .bind(
            target.value
          )
          .first();

      if (!found) {
        return {
          ok: false,
          error:
            "invalid_announcement_role_target",
        };
      }
    }

    if (
      target.type === "user"
    ) {
      const found =
        await env.DB.prepare(`
          SELECT 1
          FROM users
          WHERE id = ?
            AND is_active = 1
          LIMIT 1
        `)
          .bind(
            Number(
              target.value
            )
          )
          .first();

      if (!found) {
        return {
          ok: false,
          error:
            "invalid_announcement_user_target",
        };
      }
    }
  }

  return {
    ok: true,
  };
}

async function replaceAnnouncementTargets(
  env,
  announcementId,
  targets
) {
  const statements = [
    env.DB.prepare(`
      DELETE FROM announcement_targets
      WHERE announcement_id = ?
    `)
      .bind(
        announcementId
      ),
  ];

  for (const target of targets) {
    statements.push(
      env.DB.prepare(`
        INSERT INTO announcement_targets (
          announcement_id,
          target_type,
          target_value
        )
        VALUES (?, ?, ?)
      `)
        .bind(
          announcementId,
          target.type,
          target.value
        )
    );
  }

  await env.DB.batch(
    statements
  );
}

async function getAnnouncementTargets(
  env,
  announcementId
) {
  const result =
    await env.DB.prepare(`
      SELECT
        target_type AS type,
        target_value AS value
      FROM announcement_targets
      WHERE announcement_id = ?
      ORDER BY
        CASE target_type
          WHEN 'all' THEN 0
          WHEN 'section' THEN 1
          WHEN 'apartment' THEN 2
          WHEN 'role' THEN 3
          WHEN 'user' THEN 4
          ELSE 5
        END,
        target_value
    `)
      .bind(
        announcementId
      )
      .all();

  return result.results || [];
}

async function attachAnnouncementTargets(
  env,
  announcements
) {
  const rows =
    Array.isArray(
      announcements
    )
      ? announcements
      : [];

  if (
    rows.length === 0
  ) {
    return rows;
  }

  const result =
    await env.DB.prepare(`
      SELECT
        announcement_id,
        target_type AS type,
        target_value AS value
      FROM announcement_targets
      ORDER BY
        announcement_id,
        target_type,
        target_value
    `)
      .all();

  const targetsMap =
    new Map();

  for (
    const target of
      result.results || []
  ) {
    if (
      !targetsMap.has(
        target.announcement_id
      )
    ) {
      targetsMap.set(
        target.announcement_id,
        []
      );
    }

    targetsMap.get(
      target.announcement_id
    ).push({
      type: target.type,
      value: target.value,
    });
  }

  return rows.map(
    (announcement) => ({
      ...announcement,
      targets:
        targetsMap.get(
          announcement.id
        ) || [],
    })
  );
}

function buildAnnouncementTargetUsers(
  rows
) {
  const sourceRows =
    Array.isArray(rows)
      ? rows
      : [];

  const usersById =
    new Map();

  for (
    const row of sourceRows
  ) {
    const userId =
      Number(row.id);

    if (
      !Number.isFinite(userId)
    ) {
      continue;
    }

    if (
      !usersById.has(userId)
    ) {
      usersById.set(
        userId,
        {
          id:
            userId,

          nick:
            String(
              row.nick || ""
            ).trim(),

          apartment_numbers:
            [],
        }
      );
    }

    const apartmentNumber =
      String(
        row.apartment_number || ""
      ).trim();

    if (
      apartmentNumber &&
      !usersById
        .get(userId)
        .apartment_numbers
        .includes(
          apartmentNumber
        )
    ) {
      usersById
        .get(userId)
        .apartment_numbers
        .push(
          apartmentNumber
        );
    }
  }

  return Array
    .from(
      usersById.values()
    )
    .map(
      (user) => ({
        ...user,

        apartment_numbers:
          [...user.apartment_numbers]
            .sort(
              (a, b) =>
                String(a)
                  .localeCompare(
                    String(b),
                    undefined,
                    {
                      numeric: true,
                      sensitivity:
                        "base",
                    }
                  )
            ),
      })
    )
    .sort(
      (a, b) => {
        const nickCompare =
          String(
            a.nick || ""
          ).localeCompare(
            String(
              b.nick || ""
            ),
            undefined,
            {
              numeric: true,
              sensitivity:
                "base",
            }
          );

        if (
          nickCompare !== 0
        ) {
          return nickCompare;
        }

        return (
          Number(a.id) -
          Number(b.id)
        );
      }
    );
}

async function getAnnouncementById(
  env,
  announcementId
) {
  const announcement =
    await env.DB.prepare(`
      SELECT
        a.id,
        a.title,
        a.content,
        a.status,
        a.priority,
        a.publish_from,
        a.publish_until,
        a.created_by,
        a.created_at,
        a.updated_at,
        a.published_at,

        author.nick
          AS author_nick

      FROM announcements a

      LEFT JOIN users author
        ON author.id =
          a.created_by

      WHERE a.id = ?
    `)
      .bind(
        announcementId
      )
      .first();

  if (!announcement) {
    return null;
  }

  // Stage 2I-2E:
  // Admin announcement details use only pseudonymous author identity.
  // No PII_DB read or decryption is performed here.
  return {
    ...announcement,
    targets:
      await getAnnouncementTargets(
        env,
        announcementId
      ),
  };
}

function getAnnouncementTargetAccessSql() {
  return `
    EXISTS (
      SELECT 1
      FROM announcement_targets target
      WHERE target.announcement_id = a.id
        AND (
          target.target_type = 'all'

          OR (
            target.target_type = 'user'
            AND CAST(target.target_value AS INTEGER) = ?
          )

          OR (
            target.target_type = 'role'
            AND EXISTS (
              SELECT 1
              FROM user_roles ur
              JOIN roles r
                ON r.id = ur.role_id
              WHERE ur.user_id = ?
                AND r.name = target.target_value
            )
          )

          OR (
            target.target_type = 'apartment'
            AND EXISTS (
              SELECT 1
              FROM user_apartments ua
              WHERE ua.user_id = ?
                AND ua.apartment_id =
                  CAST(
                    target.target_value
                    AS INTEGER
                  )
            )
          )

          OR (
            target.target_type = 'section'
            AND EXISTS (
              SELECT 1
              FROM user_apartments ua
              JOIN apartments apartment
                ON apartment.id =
                  ua.apartment_id
              WHERE ua.user_id = ?
                AND CAST(
                  apartment.section
                  AS TEXT
                ) =
                  target.target_value
            )
          )
        )
    )
  `;
}

// =========================
// RESIDENT ANNOUNCEMENTS
// Stage 2I-2A: no author PII is decrypted or returned.
// =========================
Router.register(
  "GET",
  "/api/announcements",
  async (ctx) => {
    const user =
      await Auth.requireUser(ctx);

    if (!user) {
      return {
        error: "unauthorized"
      };
    }

    const nowIso =
      new Date().toISOString();

    const result =
      await ctx.env.DB.prepare(`
        SELECT
          a.id,
          a.title,
          a.content,
          a.priority,
          a.publish_from,
          a.publish_until,
          a.published_at,
          a.created_at,
          a.updated_at

        FROM announcements a

        WHERE a.status = 'published'

          AND (
            a.publish_from IS NULL
            OR datetime(a.publish_from)
              <= datetime(?)
          )

          AND (
            a.publish_until IS NULL
            OR datetime(a.publish_until)
              >= datetime(?)
          )

          AND ${getAnnouncementTargetAccessSql()}

        ORDER BY
          CASE
            WHEN a.priority = 'important'
              THEN 0
            ELSE 1
          END,

          COALESCE(
            a.published_at,
            a.publish_from,
            a.created_at
          ) DESC,

          a.id DESC
      `)
        .bind(
          nowIso,
          nowIso,
          user.user_id,
          user.user_id,
          user.user_id,
          user.user_id
        )
        .all();

    const facility =
      await getFacilityProfile(
        ctx.env
      );

    const authorLabel =
      facility?.display_name ||
      "MVX System";

    return (result.results || []).map(
      (announcement) => ({
        ...announcement,
        author_label:
          authorLabel,
      })
    );
  }
);

// =========================
// RESIDENT ANNOUNCEMENT DETAILS
// Stage 2I-2A: no author PII is decrypted or returned.
// =========================
Router.register(
  "GET",
  "/api/announcement",
  async (ctx) => {
    const user =
      await Auth.requireUser(ctx);

    if (!user) {
      return {
        error: "unauthorized"
      };
    }

    const announcementId =
      Number(
        ctx.url.searchParams.get(
          "id"
        )
      );

    if (
      !Number.isInteger(
        announcementId
      ) ||
      announcementId <= 0
    ) {
      return {
        error:
          "invalid_announcement_id"
      };
    }

    const nowIso =
      new Date().toISOString();

    const announcement =
      await ctx.env.DB.prepare(`
        SELECT
          a.id,
          a.title,
          a.content,
          a.priority,
          a.publish_from,
          a.publish_until,
          a.published_at,
          a.created_at,
          a.updated_at

        FROM announcements a

        WHERE a.id = ?
          AND a.status = 'published'

          AND (
            a.publish_from IS NULL
            OR datetime(a.publish_from)
              <= datetime(?)
          )

          AND (
            a.publish_until IS NULL
            OR datetime(a.publish_until)
              >= datetime(?)
          )

          AND ${getAnnouncementTargetAccessSql()}
      `)
        .bind(
          announcementId,
          nowIso,
          nowIso,
          user.user_id,
          user.user_id,
          user.user_id,
          user.user_id
        )
        .first();

    if (!announcement) {
      return {
        error:
          "announcement_not_found"
      };
    }

    const facility =
      await getFacilityProfile(
        ctx.env
      );

    const authorLabel =
      facility?.display_name ||
      "MVX System";

    return {
      ...announcement,
      author_label:
        authorLabel,
    };
  }
);

// =========================
// ADMIN ANNOUNCEMENT TARGET OPTIONS
// =========================
Router.register(
  "GET",
  "/api/admin/announcement-target-options",
  async (ctx) => {
    const admin =
      await Auth.requireAdminReader(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const [
      sectionsResult,
      apartmentsResult,
      rolesResult,
      usersResult,
    ] =
      await Promise.all([
        ctx.env.DB.prepare(`
          SELECT DISTINCT
            CAST(section AS TEXT) AS value
          FROM apartments
          WHERE section IS NOT NULL
            AND TRIM(
              CAST(section AS TEXT)
            ) <> ''
          ORDER BY
            CAST(section AS INTEGER),
            section
        `).all(),

        ctx.env.DB.prepare(`
          SELECT
            id,
            number,
            section
          FROM apartments
          ORDER BY number
        `).all(),

        ctx.env.DB.prepare(`
          SELECT
            id,
            name
          FROM roles
          ORDER BY name
        `).all(),

        ctx.env.DB.prepare(`
          SELECT DISTINCT
            u.id,
            u.nick,
            a.number
              AS apartment_number

          FROM users u

          LEFT JOIN user_apartments ua
            ON ua.user_id = u.id

          LEFT JOIN apartments a
            ON a.id = ua.apartment_id

          WHERE u.is_active = 1

          ORDER BY
            u.nick COLLATE NOCASE,
            u.id,
            CAST(
              a.number AS INTEGER
            ),
            a.number
        `).all(),
      ]);

    // Stage 2I-2B2:
    // announcement target selection uses only
    // pseudonymous Main D1 data (Nick + Apartment).
    // No PII_DB read or decryption is performed here.
    const users =
      buildAnnouncementTargetUsers(
        usersResult.results || []
      );

    return {
      ok: true,
      sections:
        sectionsResult.results || [],
      apartments:
        apartmentsResult.results || [],
      roles:
        rolesResult.results || [],
      users,
    };
  }
);

// =========================
// ADMIN ANNOUNCEMENTS
// =========================
Router.register(
  "GET",
  "/api/admin/announcements",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const result =
      await ctx.env.DB.prepare(`
        SELECT
          a.id,
          a.title,
          a.content,
          a.status,
          a.priority,
          a.publish_from,
          a.publish_until,
          a.created_by,
          a.created_at,
          a.updated_at,
          a.published_at,

          author.nick
            AS author_nick

        FROM announcements a

        LEFT JOIN users author
          ON author.id =
            a.created_by

        ORDER BY
          CASE a.status
            WHEN 'published'
              THEN 0
            WHEN 'draft'
              THEN 1
            ELSE 2
          END,

          a.updated_at DESC,
          a.id DESC
      `)
        .all();

    // Stage 2I-2E:
    // Admin announcement list uses only pseudonymous author identity.
    // No PII_DB read or decryption is performed here.
    return await attachAnnouncementTargets(
      ctx.env,
      result.results || []
    );
  }
);

// =========================
// ADMIN CREATE ANNOUNCEMENT
// =========================
Router.register(
  "POST",
  "/api/admin/announcements",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const title =
      String(
        body.title || ""
      ).trim();

    const content =
      String(
        body.content || ""
      ).trim();

    const priority =
      normalizeAnnouncementPriority(
        body.priority
      );

    const requestedStatus =
      normalizeAnnouncementStatus(
        body.status
      );

    const targets =
      normalizeAnnouncementTargets(
        body.targets
      );

    if (!title) {
      return {
        error:
          "missing_announcement_title"
      };
    }

    if (!content) {
      return {
        error:
          "missing_announcement_content"
      };
    }

    if (!priority) {
      return {
        error:
          "invalid_announcement_priority"
      };
    }

    if (
      !requestedStatus ||
      requestedStatus ===
        "archived"
    ) {
      return {
        error:
          "invalid_announcement_status"
      };
    }

    const targetValidation =
      await validateAnnouncementTargets(
        ctx.env,
        targets
      );

    if (!targetValidation.ok) {
      return {
        error:
          targetValidation.error
      };
    }

    const rawPublishFrom =
      String(
        body.publish_from || ""
      ).trim();

    const rawPublishUntil =
      String(
        body.publish_until || ""
      ).trim();

    const publishFrom =
      rawPublishFrom
        ? normalizeAnnouncementDateTime(
            rawPublishFrom
          )
        : null;

    const publishUntil =
      rawPublishUntil
        ? normalizeAnnouncementDateTime(
            rawPublishUntil
          )
        : null;

    if (
      rawPublishFrom &&
      !publishFrom
    ) {
      return {
        error:
          "invalid_publish_from"
      };
    }

    if (
      rawPublishUntil &&
      !publishUntil
    ) {
      return {
        error:
          "invalid_publish_until"
      };
    }

    if (
      publishFrom &&
      publishUntil &&
      new Date(publishUntil) <
        new Date(publishFrom)
    ) {
      return {
        error:
          "publish_until_before_publish_from"
      };
    }

    const nowIso =
      new Date().toISOString();

    const publishedAt =
      requestedStatus ===
        "published"
        ? nowIso
        : null;

    const result =
      await ctx.env.DB.prepare(`
        INSERT INTO announcements (
          title,
          content,
          status,
          priority,
          publish_from,
          publish_until,
          created_by,
          created_at,
          updated_at,
          published_at
        )
        VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?
        )
      `)
        .bind(
          title,
          content,
          requestedStatus,
          priority,
          publishFrom,
          publishUntil,
          admin.user_id,
          nowIso,
          nowIso,
          publishedAt
        )
        .run();

    const announcementId =
      result.meta.last_row_id;

    await replaceAnnouncementTargets(
      ctx.env,
      announcementId,
      targets
    );

    let push_delivery = null;

    if (
      requestedStatus ===
        "published" &&
      priority ===
        "important"
    ) {
      push_delivery =
        await sendUrgentAnnouncementPushes(
          ctx.env,
          announcementId
        );
    }

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.announcement_create",
        targetType:
          "announcement",
        targetId:
          String(
            announcementId
          ),
        details: {
          status:
            requestedStatus,
          priority,
          urgent_push_requested:
            requestedStatus ===
              "published" &&
            priority ===
              "important",
        },
      }
    );

    return {
      ok: true,
      push_delivery,
      announcement:
        await getAnnouncementById(
          ctx.env,
          announcementId
        ),
    };
  }
);

// =========================
// ADMIN UPDATE ANNOUNCEMENT
// =========================
Router.register(
  "POST",
  "/api/admin/update-announcement",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const announcementId =
      Number(
        body.id
      );

    if (
      !Number.isInteger(
        announcementId
      ) ||
      announcementId <= 0
    ) {
      return {
        error:
          "invalid_announcement_id"
      };
    }

    const existing =
      await getAnnouncementById(
        ctx.env,
        announcementId
      );

    if (!existing) {
      return {
        error:
          "announcement_not_found"
      };
    }

    if (
      existing.status ===
        "archived"
    ) {
      return {
        error:
          "archived_announcement_cannot_be_updated"
      };
    }

    const title =
      String(
        body.title ?? existing.title
      ).trim();

    const content =
      String(
        body.content ??
          existing.content
      ).trim();

    const priority =
      normalizeAnnouncementPriority(
        body.priority ??
          existing.priority
      );

    const targets =
      Object.prototype
        .hasOwnProperty.call(
          body,
          "targets"
        )
        ? normalizeAnnouncementTargets(
            body.targets
          )
        : existing.targets;

    if (!title) {
      return {
        error:
          "missing_announcement_title"
      };
    }

    if (!content) {
      return {
        error:
          "missing_announcement_content"
      };
    }

    if (!priority) {
      return {
        error:
          "invalid_announcement_priority"
      };
    }

    const targetValidation =
      await validateAnnouncementTargets(
        ctx.env,
        targets
      );

    if (!targetValidation.ok) {
      return {
        error:
          targetValidation.error
      };
    }

    const hasPublishFrom =
      Object.prototype
        .hasOwnProperty.call(
          body,
          "publish_from"
        );

    const hasPublishUntil =
      Object.prototype
        .hasOwnProperty.call(
          body,
          "publish_until"
        );

    const rawPublishFrom =
      hasPublishFrom
        ? String(
            body.publish_from || ""
          ).trim()
        : "";

    const rawPublishUntil =
      hasPublishUntil
        ? String(
            body.publish_until || ""
          ).trim()
        : "";

    const publishFrom =
      hasPublishFrom
        ? (
            rawPublishFrom
              ? normalizeAnnouncementDateTime(
                  rawPublishFrom
                )
              : null
          )
        : existing.publish_from;

    const publishUntil =
      hasPublishUntil
        ? (
            rawPublishUntil
              ? normalizeAnnouncementDateTime(
                  rawPublishUntil
                )
              : null
          )
        : existing.publish_until;

    if (
      hasPublishFrom &&
      rawPublishFrom &&
      !publishFrom
    ) {
      return {
        error:
          "invalid_publish_from"
      };
    }

    if (
      hasPublishUntil &&
      rawPublishUntil &&
      !publishUntil
    ) {
      return {
        error:
          "invalid_publish_until"
      };
    }

    if (
      publishFrom &&
      publishUntil &&
      new Date(publishUntil) <
        new Date(publishFrom)
    ) {
      return {
        error:
          "publish_until_before_publish_from"
      };
    }

    const nowIso =
      new Date().toISOString();

    await ctx.env.DB.prepare(`
      UPDATE announcements
      SET
        title = ?,
        content = ?,
        priority = ?,
        publish_from = ?,
        publish_until = ?,
        updated_at = ?
      WHERE id = ?
    `)
      .bind(
        title,
        content,
        priority,
        publishFrom,
        publishUntil,
        nowIso,
        announcementId
      )
      .run();

    await replaceAnnouncementTargets(
      ctx.env,
      announcementId,
      targets
    );

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.announcement_update",
        targetType:
          "announcement",
        targetId:
          String(
            announcementId
          ),
        details: {
          priority,
        },
      }
    );

    return {
      ok: true,
      announcement:
        await getAnnouncementById(
          ctx.env,
          announcementId
        ),
    };
  }
);

// =========================
// ADMIN PUBLISH ANNOUNCEMENT
// =========================
Router.register(
  "POST",
  "/api/admin/publish-announcement",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const announcementId =
      Number(
        body.id
      );

    if (
      !Number.isInteger(
        announcementId
      ) ||
      announcementId <= 0
    ) {
      return {
        error:
          "invalid_announcement_id"
      };
    }

    const existing =
      await getAnnouncementById(
        ctx.env,
        announcementId
      );

    if (!existing) {
      return {
        error:
          "announcement_not_found"
      };
    }

    if (
      existing.status ===
        "archived"
    ) {
      return {
        error:
          "archived_announcement_cannot_be_published"
      };
    }

    if (
      !Array.isArray(
        existing.targets
      ) ||
      existing.targets.length === 0
    ) {
      return {
        error:
          "announcement_targets_required"
      };
    }

    const nowIso =
      new Date().toISOString();

    await ctx.env.DB.prepare(`
      UPDATE announcements
      SET
        status = 'published',
        published_at =
          COALESCE(
            published_at,
            ?
          ),
        updated_at = ?
      WHERE id = ?
    `)
      .bind(
        nowIso,
        nowIso,
        announcementId
      )
      .run();

    const publishedAnnouncement =
      await getAnnouncementById(
        ctx.env,
        announcementId
      );

    const push_delivery =
      publishedAnnouncement
        ?.priority ===
          "important"
        ? await sendUrgentAnnouncementPushes(
            ctx.env,
            announcementId
          )
        : null;

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.announcement_publish",
        targetType:
          "announcement",
        targetId:
          String(
            announcementId
          ),
        details: {
          priority:
            publishedAnnouncement
              ?.priority ||
            null,
          urgent_push_requested:
            publishedAnnouncement
              ?.priority ===
            "important",
        },
      }
    );

    return {
      ok: true,
      push_delivery,
      announcement:
        await getAnnouncementById(
          ctx.env,
          announcementId
        ),
    };
  }
);

// =========================
// ADMIN ARCHIVE ANNOUNCEMENT
// =========================
Router.register(
  "POST",
  "/api/admin/archive-announcement",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const announcementId =
      Number(
        body.id
      );

    if (
      !Number.isInteger(
        announcementId
      ) ||
      announcementId <= 0
    ) {
      return {
        error:
          "invalid_announcement_id"
      };
    }

    const existing =
      await getAnnouncementById(
        ctx.env,
        announcementId
      );

    if (!existing) {
      return {
        error:
          "announcement_not_found"
      };
    }

    if (
      existing.status ===
        "archived"
    ) {
      return {
        ok: true,
        announcement:
          existing,
      };
    }

    const nowIso =
      new Date().toISOString();

    await ctx.env.DB.prepare(`
      UPDATE announcements
      SET
        status = 'archived',
        updated_at = ?
      WHERE id = ?
    `)
      .bind(
        nowIso,
        announcementId
      )
      .run();

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.announcement_archive",
        targetType:
          "announcement",
        targetId:
          String(
            announcementId
          ),
      }
    );

    return {
      ok: true,
      announcement:
        await getAnnouncementById(
          ctx.env,
          announcementId
        ),
    };
  }
);

// =========================
// ADMIN WATER CERTIFICATE STORAGE STATUS
// =========================
Router.register(
  "GET",
  "/api/admin/water-certificates-storage-status",
  async (ctx) => {

    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const available =
      hasWaterCertificateStorage(
        ctx.env
      );

    return {
      ok: available,

      storage:
        "WATER_CERTIFICATES",

      available,

      max_file_size_bytes:
        WATER_CERTIFICATE_MAX_SIZE_BYTES,

      allowed_extensions:
        WATER_CERTIFICATE_ALLOWED_EXTENSIONS,

      allowed_mime_types:
        WATER_CERTIFICATE_ALLOWED_MIME_TYPES,

      key_example:
        buildWaterCertificateKey({
          apartmentId: 21,
          meterId: 123,
          calibrationDate:
            "2026-07-15",
          fileName:
            "calibration-certificate.pdf",
        }),
    };
  }
);


// =========================
// ADMIN UPLOAD WATER METER CERTIFICATE
// =========================
Router.register(
  "POST",
  "/api/admin/water-meter-certificate",
  async (ctx) => {

    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    if (
      !hasWaterCertificateStorage(
        ctx.env
      )
    ) {
      return {
        error:
          "water_certificate_storage_unavailable"
      };
    }

    const contentType =
      ctx.request.headers.get(
        "Content-Type"
      ) || "";

    if (
      !contentType
        .toLowerCase()
        .includes(
          "multipart/form-data"
        )
    ) {
      return {
        error:
          "multipart_form_data_required"
      };
    }

    const formData =
      await ctx.request
        .formData()
        .catch(() => null);

    if (!formData) {
      return {
        error:
          "invalid_form_data"
      };
    }

    const meterId =
      Number(
        formData.get(
          "meter_id"
        )
      );

    const calibrationDate =
      String(
        formData.get(
          "calibration_date"
        ) || ""
      ).trim();

    const validityMonths =
      Number(
        formData.get(
          "validity_months"
        ) || 12
      );

    const notes =
      String(
        formData.get(
          "notes"
        ) || ""
      ).trim();

    const certificateNumber =
      String(
        formData.get(
          "certificate_number"
        ) || ""
      ).trim();

    const calibrationLaboratory =
      String(
        formData.get(
          "calibration_laboratory"
        ) || ""
      ).trim();

    const certificate =
      formData.get(
        "certificate"
      );

    if (
      !Number.isInteger(
        meterId
      ) ||
      meterId <= 0
    ) {
      return {
        error:
          "invalid_meter_id"
      };
    }

    if (
      !isValidIsoDate(
        calibrationDate
      )
    ) {
      return {
        error:
          "invalid_calibration_date"
      };
    }

    if (
      !Number.isInteger(
        validityMonths
      ) ||
      validityMonths <= 0 ||
      validityMonths > 120
    ) {
      return {
        error:
          "invalid_validity_months"
      };
    }

    if (
      !(certificate instanceof File)
    ) {
      return {
        error:
          "certificate_file_required"
      };
    }

    if (
      certificate.size <= 0
    ) {
      return {
        error:
          "certificate_file_empty"
      };
    }

    if (
      certificate.size >
      WATER_CERTIFICATE_MAX_SIZE_BYTES
    ) {
      return {
        error:
          "certificate_file_too_large"
      };
    }

    if (
      !isAllowedCertificateFile({
        fileName:
          certificate.name,

        mimeType:
          certificate.type,
      })
    ) {
      return {
        error:
          "invalid_certificate_file_type",

        allowed_extensions:
          WATER_CERTIFICATE_ALLOWED_EXTENSIONS
      };
    }

    const meter =
      await ctx.env.DB.prepare(`
        SELECT
          wm.id,
          wm.apartment_id,
          wm.serial_number,
          wm.active,
          a.number AS apartment_number

        FROM water_meters wm

        JOIN apartments a
          ON a.id =
            wm.apartment_id

        WHERE wm.id = ?
      `)
        .bind(
          meterId
        )
        .first();

    if (!meter) {
      return {
        error:
          "water_meter_not_found"
      };
    }

    const expiresAt =
      addMonthsToIsoDate(
        calibrationDate,
        validityMonths
      );

    const safeFileName =
      sanitizeCertificateFileName(
        certificate.name
      );

    const storedMimeType =
      getStoredCertificateMimeType({
        fileName:
          safeFileName,

        mimeType:
          certificate.type,
      });

    const contentDisposition =
      getCertificateFileExtension(
        safeFileName
      ) === ".pdf"
        ? `inline; filename="${safeFileName}"`
        : `attachment; filename="${safeFileName}"`;

    const objectKey =
      buildWaterCertificateKey({
        apartmentId:
          meter.apartment_id,

        meterId:
          meter.id,

        calibrationDate,

        fileName:
          safeFileName,
      });

    let objectStored = false;

    try {

      await ctx.env
        .WATER_CERTIFICATES
        .put(
          objectKey,
          certificate.stream(),
          {
            httpMetadata: {
              contentType:
                storedMimeType,

              contentDisposition,
            },

            customMetadata: {
              meter_id:
                String(
                  meter.id
                ),

              apartment_id:
                String(
                  meter.apartment_id
                ),

              calibration_date:
                calibrationDate,

              expires_at:
                expiresAt,

              uploaded_by:
                String(
                  admin.user_id
                ),
            },
          }
        );

      objectStored = true;

      const insertResult =
        await ctx.env.DB.prepare(`
          INSERT INTO water_meter_calibrations (
            meter_id,
            calibration_date,
            validity_months,
            expires_at,
            certificate_file_key,
            certificate_file_name,
            certificate_mime_type,
            certificate_size_bytes,
            uploaded_by,
            notes,
            certificate_number,
            calibration_laboratory
          )
          VALUES (
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?
          )
        `)
          .bind(
            meter.id,
            calibrationDate,
            validityMonths,
            expiresAt,
            objectKey,
            safeFileName,
            storedMimeType,
            certificate.size,
            admin.user_id,
            notes || null,
            certificateNumber || null,
            calibrationLaboratory || null
          )
          .run();

      return {
        ok: true,

        calibration_id:
          insertResult.meta
            .last_row_id,

        meter_id:
          meter.id,

        apartment_id:
          meter.apartment_id,

        apartment_number:
          meter.apartment_number,

        calibration_date:
          calibrationDate,

        validity_months:
          validityMonths,

        expires_at:
          expiresAt,

        certificate_number:
          certificateNumber || null,

        calibration_laboratory:
          calibrationLaboratory || null,

        certificate: {
          file_name:
            safeFileName,

          mime_type:
            storedMimeType,

          size_bytes:
            certificate.size,
        },
      };

    } catch (error) {

      console.error(
        "UPLOAD WATER METER CERTIFICATE ERROR:",
        error
      );

      if (objectStored) {

        try {

          await ctx.env
            .WATER_CERTIFICATES
            .delete(
              objectKey
            );

        } catch (
          cleanupError
        ) {

          console.error(
            "CERTIFICATE CLEANUP ERROR:",
            cleanupError
          );
        }
      }

      throw error;
    }
  }
);


// PR-10K.6C — optional meter attachments, stored in private WATER_CERTIFICATES R2.
// Important: documents NEVER block add/deactivate/replace water meter operations.
// This block is injected before CHANGE PASSWORD; all calls are admin-only.
const MVX_METER_DOC_MAX_BYTES = 20 * 1024 * 1024;
const MVX_METER_DOC_EXT_MIME = Object.freeze({
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  edoc: 'application/octet-stream', asice: 'application/vnd.etsi.asic-e+zip'
});
function mvxDocumentExtension(name) {
  const match = String(name || '').trim().toLowerCase().match(/\.([a-z0-9]{2,5})$/);
  return match?.[1] || '';
}
function mvxDocumentIsAllowed(name, bytes) {
  const ext = mvxDocumentExtension(name);
  if (!Object.prototype.hasOwnProperty.call(MVX_METER_DOC_EXT_MIME, ext)) return false;
  if (!bytes || bytes.length < 4) return false;
  const hex = Array.from(bytes.slice(0, 8)).map(n => n.toString(16).padStart(2, '0')).join('');
  if (ext === 'pdf') return hex.startsWith('25504446');
  if (ext === 'png') return hex.startsWith('89504e470d0a1a0a');
  if (ext === 'jpg' || ext === 'jpeg') return hex.startsWith('ffd8ff');
  if (ext === 'doc' || ext === 'xls') return hex.startsWith('d0cf11e0a1b11ae1');
  if (ext === 'docx' || ext === 'xlsx' || ext === 'edoc' || ext === 'asice') return hex.startsWith('504b0304') || hex.startsWith('504b0506');
  return false;
}
function mvxDocumentFilename(name) {
  const original = String(name || '').trim().replace(/[\x00-\x1f\x7f\\/]/g, '_');
  return original.slice(0, 180) || 'document';
}
function mvxDocumentErrorResponse(error, status, cors) {
  return new Response(JSON.stringify({error}), { status, headers: {'Content-Type':'application/json', 'Cache-Control':'no-store', ...(cors||{})} });
}

Router.register('GET', '/api/admin/water-meter-documents', async (ctx) => {
  const admin = await Auth.requireAdmin(ctx);
  if (!admin) return {error: 'forbidden'};
  const meterId = Number(ctx.url.searchParams.get('meter_id'));
  if (!Number.isSafeInteger(meterId) || meterId <= 0) return {error:'invalid_meter_id'};
  const meter = await ctx.env.DB.prepare('SELECT id FROM water_meters WHERE id=?').bind(meterId).first();
  if (!meter) return {error:'water_meter_not_found'};
  const result = await ctx.env.DB.prepare(`
    SELECT d.id, d.document_kind, d.display_title, d.original_filename,
      d.mime_type, d.size_bytes, d.uploaded_at, d.uploaded_by,
      (SELECT COUNT(*) FROM water_meter_document_links l2 WHERE l2.document_id=d.id) AS meter_links
    FROM water_meter_document_links l JOIN water_meter_documents d ON d.id=l.document_id
    WHERE l.meter_id=? AND d.delete_state='active' ORDER BY d.uploaded_at DESC, d.id DESC
  `).bind(meterId).all();
  const pending=await ctx.env.DB.prepare(`
    SELECT d.id, d.display_title, d.original_filename,
      (SELECT COUNT(*) FROM water_meter_document_links l2 WHERE l2.document_id=d.id) AS meter_links
    FROM water_meter_document_links l JOIN water_meter_documents d ON d.id=l.document_id
    WHERE l.meter_id=? AND d.delete_state='pending' ORDER BY d.delete_requested_at DESC
  `).bind(meterId).all();
  return {ok:true, documents:result.results||[], pending_deletions:pending.results||[]};
});

Router.register('POST', '/api/admin/water-meter-document', async (ctx) => {
  const admin = await Auth.requireAdmin(ctx);
  if (!admin) return {error:'forbidden'};
  if (!hasWaterCertificateStorage(ctx.env) || typeof ctx.env.WATER_CERTIFICATES.delete !== 'function') {
    return {error:'water_document_storage_unavailable'};
  }
  if (!String(ctx.request.headers.get('content-type')||'').toLowerCase().includes('multipart/form-data')) return {error:'multipart_form_data_required'};
  const form = await ctx.request.formData().catch(()=>null);
  if (!form) return {error:'invalid_form_data'};
  const file=form.get('file');
  if (!(file instanceof File) || file.size===0) return {error:'document_file_required'};
  if (file.size > MVX_METER_DOC_MAX_BYTES) return {error:'document_file_too_large'};
  const documentKind=String(form.get('document_kind')||'other').trim();
  if (!['replacement_act','other'].includes(documentKind)) return {error:'invalid_document_kind'};
  const title=String(form.get('display_title')||'').trim();
  if (title.length>120 || /[\x00-\x1f\x7f]/.test(title)) return {error:'invalid_document_title'};
  const originalName=mvxDocumentFilename(file.name);
  const fileBytes=new Uint8Array(await file.arrayBuffer());
  if (!mvxDocumentIsAllowed(originalName,fileBytes)) return {error:'invalid_document_file_type'};
  let meterIds;
  try {meterIds=JSON.parse(String(form.get('meter_ids')||'[]'));} catch {return {error:'invalid_meter_ids'};}
  if (!Array.isArray(meterIds) || meterIds.length<1 || meterIds.length>12 ||
      meterIds.some(id=>!Number.isSafeInteger(id)||id<=0) || new Set(meterIds).size!==meterIds.length) {
    return {error:'invalid_meter_ids'};
  }
  const placeholders=meterIds.map(()=>'?').join(',');
  const meters=await ctx.env.DB.prepare(`SELECT id, apartment_id FROM water_meters WHERE id IN (${placeholders})`).bind(...meterIds).all();
  const meterRows=meters?.results||[];
  if (meterRows.length!==meterIds.length) return {error:'water_meter_not_found'};
  const apartmentId=Number(meterRows[0].apartment_id);
  if (!meterRows.every(row=>Number(row.apartment_id)===apartmentId)) return {error:'cross_apartment_document_not_allowed'};
  const docId=crypto.randomUUID();
  const r2Key=`meter-documents/v1/${apartmentId}/${docId}`;
  const storedMimeType=MVX_METER_DOC_EXT_MIME[mvxDocumentExtension(originalName)];
  const sha256=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',fileBytes))).map(n=>n.toString(16).padStart(2,'0')).join('');
  let r2Stored=false;
  try {
    await ctx.env.WATER_CERTIFICATES.put(r2Key,fileBytes,{httpMetadata:{
      contentType:'application/octet-stream', contentDisposition:'attachment'
    }});
    r2Stored=true;
    const statements=[
      ctx.env.DB.prepare(`INSERT INTO water_meter_documents
        (id,apartment_id,document_kind,display_title,original_filename,mime_type,size_bytes,sha256,r2_key,uploaded_by)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).bind(
          docId,apartmentId,documentKind,title||null,originalName,storedMimeType,file.size,sha256,r2Key,admin.user_id),
      ...meterIds.map(id=>ctx.env.DB.prepare('INSERT INTO water_meter_document_links (document_id,meter_id) VALUES (?,?)').bind(docId,id))
    ];
    await ctx.env.DB.batch(statements);
  } catch (error) {
    if (r2Stored) {
      try {await ctx.env.WATER_CERTIFICATES.delete(r2Key);} catch (cleanupError) {
        console.error('PR-10K6C R2 orphan cleanup failed', cleanupError);
      }
    }
    console.error('PR-10K6C document upload failed',error);
    return {error:'document_upload_failed'};
  }
  await SecurityAudit.recordSafe(ctx, {actorUserId:admin.user_id,
    action:'admin.water_meter_document_upload',targetType:'water_meter_document',targetId:docId,
    details:{apartment_id:apartmentId,meter_count:meterIds.length,document_kind:documentKind,size_bytes:file.size}});
  return {ok:true, document_id:docId, meter_ids:meterIds, document_kind:documentKind};
});

Router.register('GET', '/api/admin/water-meter-document', async (ctx) => {
  const admin = await Auth.requireAdmin(ctx);
  if (!admin) return mvxDocumentErrorResponse('forbidden',403,ctx.cors);
  const id=String(ctx.url.searchParams.get('id')||'').trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
    return mvxDocumentErrorResponse('invalid_document_id',400,ctx.cors);
  const row=await ctx.env.DB.prepare("SELECT r2_key,original_filename,mime_type FROM water_meter_documents WHERE id=? AND delete_state='active'").bind(id).first();
  if (!row) return mvxDocumentErrorResponse('document_not_found',404,ctx.cors);
  if (!hasWaterCertificateStorage(ctx.env)) return mvxDocumentErrorResponse('water_document_storage_unavailable',503,ctx.cors);
  const object=await ctx.env.WATER_CERTIFICATES.get(row.r2_key);
  if (!object) return mvxDocumentErrorResponse('document_object_not_found',404,ctx.cors);
  const filename=mvxDocumentFilename(row.original_filename);
  const asciiFilename=filename.replace(/[^a-zA-Z0-9._-]/g,'_');
  const contentDisposition=`attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(filename).replace(/[!'()*]/g, c=>'%'+c.charCodeAt(0).toString(16).toUpperCase())}`;
  const headers=new Headers({
    'Content-Type':row.mime_type||'application/octet-stream',
    'Content-Disposition':contentDisposition,
    'Cache-Control':'private, no-store',
    'X-Content-Type-Options':'nosniff',
    'X-Frame-Options':'DENY',
    'Referrer-Policy':'no-referrer',
    'Content-Security-Policy':"default-src 'none'; sandbox",
    ...(ctx.cors||{})
  });
  if (object.httpEtag) headers.set('ETag',object.httpEtag);
  return new Response(object.body,{status:200,headers});
});

// PR-10K.6N.2: Admin-only unlink or delete-all. No direct bucket access by browsers.
Router.register('DELETE', '/api/admin/water-meter-document', async (ctx) => {
  const admin=await Auth.requireAdmin(ctx);
  if (!admin) return {error:'forbidden'};
  const body=await ctx.request.json().catch(()=>null);
  if (!body || typeof body!=='object' || Array.isArray(body)) return {error:'invalid_request'};
  const documentId=body.document_id;
  const meterId=body.meter_id;
  const action=body.action;
  const expected=body.expected_link_count;
  if (typeof documentId!=='string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(documentId) ||
      !Number.isSafeInteger(meterId) || meterId<=0 ||
      !Number.isSafeInteger(expected) || expected<1 || expected>10000 ||
      !['unlink','delete_all'].includes(action)) return {error:'invalid_document_deletion_request'};
  const db=ctx.env.DB;
  const doc=await db.prepare(`SELECT d.id,d.apartment_id,d.r2_key,d.delete_state,
    (SELECT COUNT(*) FROM water_meter_document_links l2 WHERE l2.document_id=d.id) AS link_count
    FROM water_meter_documents d JOIN water_meter_document_links l ON l.document_id=d.id
    WHERE d.id=? AND l.meter_id=?`).bind(documentId,meterId).first();
  if (!doc) return {error:'document_not_found_or_not_linked'};
  const count=Number(doc.link_count);
  if (count!==expected) return {error:'document_links_changed',current_link_count:count};
  if (action==='unlink') {
    if (doc.delete_state!=='active') return {error:'document_deletion_pending'};
    if (count<=1) return {error:'last_link_requires_delete_all'};
    const e=crypto.randomUUID();
    // Single D1 transaction. Both operations require an active document with >1 links.
    const transaction=await db.batch([
      db.prepare(`INSERT INTO water_meter_document_audit_events
        (event_id,document_id,apartment_id,meter_id,actor_user_id,action,links_before,links_after)
        SELECT ?,d.id,d.apartment_id,?,?,'unlink',?,?
        FROM water_meter_documents d
        WHERE d.id=? AND d.delete_state='active' AND
          (SELECT COUNT(*) FROM water_meter_document_links WHERE document_id=d.id)=? AND
          EXISTS(SELECT 1 FROM water_meter_document_links WHERE document_id=d.id AND meter_id=?)
      `).bind(e,meterId,admin.user_id,count,count-1,documentId,count,meterId),
      db.prepare(`DELETE FROM water_meter_document_links WHERE document_id=? AND meter_id=?
        AND EXISTS(SELECT 1 FROM water_meter_documents d WHERE d.id=? AND d.delete_state='active')
        AND (SELECT COUNT(*) FROM water_meter_document_links WHERE document_id=?)=?
      `).bind(documentId,meterId,documentId,documentId,count)
    ]);
    if (Number(transaction?.[0]?.meta?.changes)!==1 || Number(transaction?.[1]?.meta?.changes)!==1)
      return {error:'document_links_changed'};
    try {await SecurityAudit.recordSafe(ctx,{actorUserId:admin.user_id,action:'admin.water_meter_document_unlink',
      targetType:'water_meter_document',targetId:documentId,details:{apartment_id:doc.apartment_id,meter_id:meterId,links_before:count}});} catch(error) {
      console.error('PR-10K6N2 security audit forwarding failed; D1 audit is durable',error);
    }
    return {ok:true,action:'unlink',remaining_links:count-1};
  }
  if (doc.delete_state==='active') {
    const result=await db.batch([
      db.prepare(`UPDATE water_meter_documents SET delete_state='pending',
        delete_requested_at=CURRENT_TIMESTAMP,delete_requested_by=?
        WHERE id=? AND delete_state='active' AND
        (SELECT COUNT(*) FROM water_meter_document_links WHERE document_id=?)=?
      `).bind(admin.user_id,documentId,documentId,count),
      db.prepare(`INSERT INTO water_meter_document_audit_events
        (event_id,document_id,apartment_id,meter_id,actor_user_id,action,links_before,links_after)
        SELECT ?,d.id,d.apartment_id,?,?,'delete_requested',?,0
        FROM water_meter_documents d WHERE d.id=? AND d.delete_state='pending'
      `).bind(crypto.randomUUID(),meterId,admin.user_id,count,documentId)
    ]);
    if (Number(result?.[0]?.meta?.changes)!==1 || Number(result?.[1]?.meta?.changes)!==1)
      return {error:'document_links_changed'};
  } else if (doc.delete_state!=='pending') {
    return {error:'invalid_document_delete_state'};
  }
  // R2 deletion happens AFTER D1 access is revoked. Failures remain retryable with pending metadata.
  if (!hasWaterCertificateStorage(ctx.env) || typeof ctx.env.WATER_CERTIFICATES.delete!=='function')
    return {error:'water_document_storage_unavailable',cleanup:'pending'};
  try {
    await ctx.env.WATER_CERTIFICATES.delete(doc.r2_key);
  } catch(error) {
    console.error('PR-10K6N2 R2 cleanup pending',error);
    return {error:'document_cleanup_pending',cleanup:'pending'};
  }
  try {
    const finalized=await db.batch([
      db.prepare(`DELETE FROM water_meter_document_links WHERE document_id=?`).bind(documentId),
      db.prepare(`DELETE FROM water_meter_documents WHERE id=? AND delete_state='pending'`).bind(documentId),
      db.prepare(`INSERT INTO water_meter_document_audit_events
        (event_id,document_id,apartment_id,meter_id,actor_user_id,action,links_before,links_after)
        VALUES (?,?,?,?,?,'delete_completed',?,0)
      `).bind(crypto.randomUUID(),documentId,doc.apartment_id,meterId,admin.user_id,count)
    ]);
    if (Number(finalized?.[1]?.meta?.changes)!==1)
      return {error:'document_cleanup_pending',cleanup:'pending'};
  } catch(error) {
    console.error('PR-10K6N2 D1 cleanup pending',error);
    return {error:'document_cleanup_pending',cleanup:'pending'};
  }
  try {await SecurityAudit.recordSafe(ctx,{actorUserId:admin.user_id,action:'admin.water_meter_document_delete_all',
    targetType:'water_meter_document',targetId:documentId,details:{apartment_id:doc.apartment_id,meter_id:meterId,links_before:count}});} catch(error) {
    console.error('PR-10K6N2 security audit forwarding failed; D1 audit is durable',error);
  }
  return {ok:true,action:'delete_all',removed_links:count};
});



// =========================
// CHANGE PASSWORD
// =========================
Router.register(
  "POST",
  "/api/change-password",
  async (ctx) => {
    const authenticatedUser =
      await Auth.requireUser(ctx);

    if (!authenticatedUser) {
      return { error: "unauthorized" };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const currentPassword =
      String(
        body.current_password || ""
      );

    const newPassword =
      String(
        body.new_password || ""
      );

    if (
      !currentPassword ||
      !newPassword
    ) {
      return {
        error:
          "missing_password_fields"
      };
    }

    if (
      newPassword.length < 8
    ) {
      return {
        error:
          "new_password_too_short"
      };
    }

    if (
      currentPassword ===
      newPassword
    ) {
      return {
        error:
          "new_password_same_as_current"
      };
    }

    const user =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          password_hash,
          is_active
        FROM users
        WHERE id = ?
      `)
        .bind(
          authenticatedUser.user_id
        )
        .first();

    if (
      !user ||
      Number(user.is_active) !== 1
    ) {
      return {
        error:
          "user_not_found_or_inactive"
      };
    }

    const passwordLimitKey =
      `user:${authenticatedUser.user_id}`;

    const passwordLimitCheck =
      await SecurityRateLimit.check({
        env: ctx.env,
        scope:
          "change-password-failure",
        key:
          passwordLimitKey,
        windowSeconds:
          PASSWORD_CHANGE_FAILURE_LIMIT
            .windowSeconds,
      });

    if (!passwordLimitCheck.allowed) {
      return SecurityRateLimit.response(
        passwordLimitCheck
      );
    }

    const currentPasswordCheck =
      await verifyPassword(
        currentPassword,
        user.password_hash || ""
      );

    if (!currentPasswordCheck.ok) {
      const failureResult =
        await SecurityRateLimit.recordFailure({
          env: ctx.env,
          scope:
            "change-password-failure",
          key:
            passwordLimitKey,
          ...PASSWORD_CHANGE_FAILURE_LIMIT,
        });

      if (!failureResult.allowed) {
        return SecurityRateLimit.response(
          failureResult
        );
      }

      return {
        error:
          "current_password_incorrect"
      };
    }

    await SecurityRateLimit.clear({
      env: ctx.env,
      scope:
        "change-password-failure",
      key:
        passwordLimitKey,
    });

    const newPasswordHash =
      await hashPassword(
        newPassword
      );

    await ctx.env.DB.prepare(`
      UPDATE users
      SET
        password_hash = ?,
        must_change_password = 0
      WHERE id = ?
        AND is_active = 1
    `)
      .bind(
        newPasswordHash,
        user.id
      )
      .run();

    const revokedAt =
      new Date().toISOString();

    await ctx.env.DB.prepare(`
      UPDATE auth_sessions
      SET revoked_at = ?
      WHERE user_id = ?
        AND revoked_at IS NULL
    `)
      .bind(
        revokedAt,
        user.id
      )
      .run();

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          authenticatedUser.user_id,
        action:
          "auth.password_change",
        targetType:
          "user",
        targetId:
          String(user.id),
        details: {
          sessions_revoked: true,
        },
      }
    );

    return {
      ok: true,
      must_change_password: 0,
      sessions_revoked: true
    };
  }
);

// =========================
// CHANGE NICK
// PR-9H.1:
// Self-service account identifier change.
//
// Security properties:
// - authenticated active user only;
// - unavailable while temporary password change is pending;
// - current password confirmation required;
// - failed password confirmations are rate-limited;
// - Nick uses an ASCII-safe login identifier contract;
// - Nick uniqueness is case-insensitive;
// - all active sessions are revoked after success;
// - Nick values are not written into security-audit details.
// =========================
Router.register(
  "POST",
  "/api/account/change-nick",
  async (ctx) => {
    const authenticatedUser =
      await Auth.requireUser(ctx);

    if (!authenticatedUser) {
      return {
        error:
          "unauthorized"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const newNick =
      String(
        body.new_nick || ""
      ).trim();

    const currentPassword =
      String(
        body.current_password || ""
      );

    if (
      !newNick ||
      !currentPassword
    ) {
      return {
        error:
          "missing_nick_fields"
      };
    }

    if (
      !/^[A-Za-z0-9._-]{3,40}$/
        .test(newNick)
    ) {
      return {
        error:
          "invalid_nick_format"
      };
    }

    const user =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          nick,
          password_hash,
          is_active,
          must_change_password
        FROM users
        WHERE id = ?
        LIMIT 1
      `)
        .bind(
          authenticatedUser.user_id
        )
        .first();

    if (
      !user ||
      Number(user.is_active) !== 1
    ) {
      return {
        error:
          "user_not_found_or_inactive"
      };
    }

    if (
      Number(
        user.must_change_password
      ) === 1
    ) {
      return {
        error:
          "password_change_required"
      };
    }

    if (
      String(
        user.nick || ""
      ).toLowerCase() ===
      newNick.toLowerCase()
    ) {
      return {
        error:
          "new_nick_same_as_current"
      };
    }

    const nickLimitKey =
      `user:${authenticatedUser.user_id}`;

    const nickLimitCheck =
      await SecurityRateLimit.check({
        env: ctx.env,
        scope:
          "change-nick-failure",
        key:
          nickLimitKey,
        windowSeconds:
          PASSWORD_CHANGE_FAILURE_LIMIT
            .windowSeconds,
      });

    if (!nickLimitCheck.allowed) {
      return SecurityRateLimit.response(
        nickLimitCheck
      );
    }

    const currentPasswordCheck =
      await verifyPassword(
        currentPassword,
        user.password_hash || ""
      );

    if (!currentPasswordCheck.ok) {
      const failureResult =
        await SecurityRateLimit.recordFailure({
          env: ctx.env,
          scope:
            "change-nick-failure",
          key:
            nickLimitKey,
          ...PASSWORD_CHANGE_FAILURE_LIMIT,
        });

      if (!failureResult.allowed) {
        return SecurityRateLimit.response(
          failureResult
        );
      }

      return {
        error:
          "current_password_incorrect"
      };
    }

    await SecurityRateLimit.clear({
      env: ctx.env,
      scope:
        "change-nick-failure",
      key:
        nickLimitKey,
    });

    const duplicateNick =
      await ctx.env.DB.prepare(`
        SELECT id
        FROM users
        WHERE nick = ? COLLATE NOCASE
          AND id <> ?
        LIMIT 1
      `)
        .bind(
          newNick,
          user.id
        )
        .first();

    if (duplicateNick) {
      return {
        error:
          "user_nick_exists"
      };
    }

    const nowIso =
      new Date().toISOString();

    const mutationResults =
      await ctx.env.DB.batch([
        ctx.env.DB.prepare(`
          UPDATE users
          SET
            nick = ?,
            updated_at = ?
          WHERE id = ?
            AND is_active = 1
        `)
          .bind(
            newNick,
            nowIso,
            user.id
          ),

        ctx.env.DB.prepare(`
          UPDATE auth_sessions
          SET revoked_at = ?
          WHERE user_id = ?
            AND revoked_at IS NULL
        `)
          .bind(
            nowIso,
            user.id
          ),
      ]);

    if (
      Number(
        mutationResults?.[0]
          ?.meta
          ?.changes || 0
      ) !== 1
    ) {
      return {
        error:
          "nick_change_failed"
      };
    }

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          authenticatedUser.user_id,
        action:
          "auth.nick_change",
        targetType:
          "user",
        targetId:
          String(user.id),
        details: {
          sessions_revoked: true,
        },
      }
    );

    return {
      ok: true,
      sessions_revoked: true
    };
  }
);

// =========================
// ACCOUNT RECOVERY RESET
// PR-1D.3:
//
// Public administrator-assisted password reset.
// The caller presents Nick + one-time Recovery Code + a new password.
//
// Security properties:
// - no authentication session is required;
// - request volume is limited by pseudonymous IP and Nick keys;
// - invalid Nick and invalid/expired/revoked/used codes share one response;
// - plaintext recovery codes and passwords are never persisted or audited;
// - failed recovery-code guesses increment the active code attempt counter;
// - an accepted recovery row is consumed once;
// - password is stored using the existing PBKDF2 password scheme;
// - all existing sessions for the user are revoked after success.
// =========================
Router.register(
  "POST",
  "/api/account-recovery/reset",
  async (ctx) => {
    const clientIp =
      SecurityRateLimit.clientIp(
        ctx.request
      );

    const requestLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "account-recovery-reset-request-ip",
        key:
          clientIp,
        ...ACCOUNT_RECOVERY_RESET_REQUEST_IP_LIMIT,
      });

    if (!requestLimit.allowed) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          action:
            "auth.account_recovery_reset",
          result:
            "failure",
          details: {
            failure_type:
              "rate_limited",
            rate_limit_scope:
              "request_ip",
          },
        }
      );

      return SecurityRateLimit.response(
        requestLimit
      );
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const nickInput =
      String(
        body?.nick || ""
      ).trim();

    const recoveryCodeInput =
      String(
        body?.recovery_code || ""
      ).trim();

    const newPassword =
      String(
        body?.new_password || ""
      );

    if (
      !nickInput ||
      !recoveryCodeInput ||
      !newPassword
    ) {
      return {
        error:
          "missing_recovery_fields"
      };
    }

    if (
      newPassword.length < 8
    ) {
      return {
        error:
          "new_password_too_short"
      };
    }

    const normalizedNick =
      SecurityRateLimit
        .normalizeLoginIdentifier(
          nickInput
        );

    const accountLimitKey =
      normalizedNick ||
      "invalid-account";

    const accountLimitCheck =
      await SecurityRateLimit.check({
        env: ctx.env,
        scope:
          "account-recovery-reset-account",
        key:
          accountLimitKey,
        windowSeconds:
          ACCOUNT_RECOVERY_RESET_ACCOUNT_LIMIT
            .windowSeconds,
      });

    if (!accountLimitCheck.allowed) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          action:
            "auth.account_recovery_reset",
          result:
            "failure",
          details: {
            failure_type:
              "rate_limited",
            rate_limit_scope:
              "account",
          },
        }
      );

      return SecurityRateLimit.response(
        accountLimitCheck
      );
    }

    const normalizedRecoveryCode =
      normalizeRecoveryCode(
        recoveryCodeInput
      );

    let codeHmac = null;

    if (normalizedRecoveryCode) {
      codeHmac =
        await recoveryCodeHmac(
          normalizedRecoveryCode,
          ctx.env
        );
    }

    const user =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          is_active
        FROM users
        WHERE nick IS NOT NULL
          AND LOWER(nick) =
            LOWER(?)
          AND is_active = 1
        LIMIT 1
      `)
        .bind(
          nickInput
        )
        .first();

    let matchingRecovery = null;
    let activeRecovery = null;

    if (user) {
      if (codeHmac) {
        matchingRecovery =
          await ctx.env.DB.prepare(`
            SELECT
              id,
              user_id,
              purpose,
              code_hmac,
              created_at,
              expires_at,
              failed_attempts,
              max_attempts,
              used_at,
              revoked_at
            FROM account_recovery
            WHERE user_id = ?
              AND purpose =
                'password_reset'
              AND code_hmac = ?
            ORDER BY id DESC
            LIMIT 1
          `)
            .bind(
              Number(user.id),
              codeHmac
            )
            .first();
      }

      activeRecovery =
        await ctx.env.DB.prepare(`
          SELECT
            id,
            user_id,
            purpose,
            code_hmac,
            created_at,
            expires_at,
            failed_attempts,
            max_attempts,
            used_at,
            revoked_at
          FROM account_recovery
          WHERE user_id = ?
            AND purpose =
              'password_reset'
            AND used_at IS NULL
            AND revoked_at IS NULL
          ORDER BY
            datetime(created_at)
              DESC,
            id DESC
          LIMIT 1
        `)
          .bind(
            Number(user.id)
          )
          .first();
    }

    const nowMs =
      Date.now();

    const matchingRecoveryUsable =
      Boolean(
        user &&
        matchingRecovery &&
        !matchingRecovery.used_at &&
        !matchingRecovery.revoked_at &&
        Number(
          matchingRecovery.failed_attempts || 0
        ) <
          Number(
            matchingRecovery.max_attempts || 0
          ) &&
        matchingRecovery.expires_at &&
        Date.parse(
          matchingRecovery.expires_at
        ) > nowMs
      );

    const recovery =
      matchingRecoveryUsable
        ? matchingRecovery
        : null;

    if (!recovery) {
      // Historical codes (used, revoked, expired, or attempt-exhausted)
      // are rejected without penalizing the current active recovery row.
      // Only a code HMAC that matches no recovery row for this user is
      // treated as a genuine guess against the current active credential.
      const submittedCodeMatchesHistory =
        Boolean(
          matchingRecovery
        );

      const activeRecoveryStillUsable =
        Boolean(
          activeRecovery &&
          !activeRecovery.used_at &&
          !activeRecovery.revoked_at &&
          Number(
            activeRecovery.failed_attempts || 0
          ) <
            Number(
              activeRecovery.max_attempts || 0
            ) &&
          activeRecovery.expires_at &&
          Date.parse(
            activeRecovery.expires_at
          ) > nowMs
        );

      if (
        !submittedCodeMatchesHistory &&
        activeRecoveryStillUsable
      ) {
        const failureAt =
          new Date().toISOString();

        await ctx.env.DB.prepare(`
          UPDATE account_recovery
          SET
            failed_attempts =
              failed_attempts + 1
          WHERE id = ?
            AND user_id = ?
            AND purpose =
              'password_reset'
            AND used_at IS NULL
            AND revoked_at IS NULL
            AND datetime(expires_at) >
              datetime(?)
            AND failed_attempts <
              max_attempts
        `)
          .bind(
            Number(activeRecovery.id),
            Number(user.id),
            failureAt
          )
          .run();
      }

      const failureLimit =
        await SecurityRateLimit.recordFailure({
          env: ctx.env,
          scope:
            "account-recovery-reset-account",
          key:
            accountLimitKey,
          ...ACCOUNT_RECOVERY_RESET_ACCOUNT_LIMIT,
        });

      const recoveryFailureRateLimited =
        !failureLimit.allowed;

      await SecurityAudit.recordSafe(
        ctx,
        {
          action:
            "auth.account_recovery_reset",
          result:
            "failure",
          details: {
            failure_type:
              recoveryFailureRateLimited
                ? "rate_limited"
                : "invalid_recovery_credentials",
            ...(recoveryFailureRateLimited
              ? {
                  rate_limit_scope:
                    "account",
                }
              : {}),
          },
        }
      );

      if (!failureLimit.allowed) {
        return SecurityRateLimit.response(
          failureLimit
        );
      }

      return {
        error:
          "invalid_recovery_credentials"
      };
    }

    const userId =
      Number(user.id);

    const recoveryId =
      Number(recovery.id);

    const newPasswordHash =
      await hashPassword(
        newPassword
      );

    const nowIso =
      new Date().toISOString();

    // Use a unique per-request marker inside one D1 batch.
    // The first statement atomically claims the recovery row.
    // Subsequent statements are conditioned on that exact marker.
    // This prevents concurrent replay while keeping the password update
    // and session revocation in the same batch as the recovery claim.
    const consumptionMarker =
      `${nowIso}:${crypto.randomUUID()}`;

    const batchResults =
      await ctx.env.DB.batch([
        ctx.env.DB.prepare(`
          UPDATE account_recovery
          SET
            used_at = ?
          WHERE id = ?
            AND user_id = ?
            AND purpose =
              'password_reset'
            AND code_hmac = ?
            AND used_at IS NULL
            AND revoked_at IS NULL
            AND datetime(expires_at) >
              datetime(?)
            AND failed_attempts <
              max_attempts
        `)
          .bind(
            consumptionMarker,
            recoveryId,
            userId,
            codeHmac,
            nowIso
          ),

        ctx.env.DB.prepare(`
          UPDATE users
          SET
            password_hash = ?,
            must_change_password = 0,
            updated_at = ?
          WHERE id = ?
            AND is_active = 1
            AND EXISTS (
              SELECT 1
              FROM account_recovery ar
              WHERE ar.id = ?
                AND ar.user_id =
                  users.id
                AND ar.purpose =
                  'password_reset'
                AND ar.code_hmac = ?
                AND ar.used_at = ?
                AND ar.revoked_at
                  IS NULL
            )
        `)
          .bind(
            newPasswordHash,
            nowIso,
            userId,
            recoveryId,
            codeHmac,
            consumptionMarker
          ),

        ctx.env.DB.prepare(`
          UPDATE auth_sessions
          SET revoked_at = ?
          WHERE user_id = ?
            AND revoked_at IS NULL
            AND EXISTS (
              SELECT 1
              FROM account_recovery ar
              WHERE ar.id = ?
                AND ar.user_id = ?
                AND ar.purpose =
                  'password_reset'
                AND ar.code_hmac = ?
                AND ar.used_at = ?
                AND ar.revoked_at
                  IS NULL
            )
        `)
          .bind(
            nowIso,
            userId,
            recoveryId,
            userId,
            codeHmac,
            consumptionMarker
          ),

        ctx.env.DB.prepare(`
          UPDATE account_recovery
          SET used_at = ?
          WHERE id = ?
            AND used_at = ?
        `)
          .bind(
            nowIso,
            recoveryId,
            consumptionMarker
          ),
      ]);

    const recoveryConsumed =
      Number(
        batchResults?.[0]?.meta
          ?.changes || 0
      ) === 1;

    const passwordChanged =
      Number(
        batchResults?.[1]?.meta
          ?.changes || 0
      ) === 1;

    const recoveryFinalized =
      Number(
        batchResults?.[3]?.meta
          ?.changes || 0
      ) === 1;

    if (
      !recoveryConsumed ||
      !passwordChanged ||
      !recoveryFinalized
    ) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          action:
            "auth.account_recovery_reset",
          result:
            "failure",
          details: {
            failure_type:
              "recovery_state_conflict",
          },
        }
      );

      return {
        error:
          "invalid_recovery_credentials"
      };
    }

    await SecurityRateLimit.clear({
      env: ctx.env,
      scope:
        "account-recovery-reset-account",
      key:
        accountLimitKey,
    });

    await SecurityAudit.recordSafe(
      ctx,
      {
        action:
          "auth.account_recovery_reset",
        targetType:
          "user",
        targetId:
          String(userId),
        details: {
          recovery_id:
            recoveryId,
          sessions_revoked:
            true,
        },
      }
    );

    return {
      ok: true,
      sessions_revoked: true
    };
  }
);

// LOGIN
// Stage 2I-SR7:
// - per-IP request throttling
// - per-IP and per-Nick failed-login throttling
// - no raw IP/Nick stored in limiter table
// - unknown Nick takes the same PBKDF2 verification path
Router.register("POST", "/api/login", async (ctx) => {
  try {
    const clientIp =
      SecurityRateLimit.clientIp(
        ctx.request
      );

    const requestLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "login-request-ip",
        key:
          clientIp,
        ...LOGIN_REQUEST_IP_LIMIT,
      });

    if (!requestLimit.allowed) {
      return SecurityRateLimit.response(
        requestLimit
      );
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const nickInput =
      String(
        body?.nick || ""
      ).trim();

    if (
      !nickInput ||
      !body?.password
    ) {
      return {
        error: "missing_fields"
      };
    }

    const normalizedNick =
      SecurityRateLimit
        .normalizeLoginIdentifier(
          nickInput
        );

    const ipFailureCheck =
      await SecurityRateLimit.check({
        env: ctx.env,
        scope:
          "login-failure-ip",
        key:
          clientIp,
        windowSeconds:
          LOGIN_FAILURE_IP_LIMIT
            .windowSeconds,
      });

    if (!ipFailureCheck.allowed) {
      return SecurityRateLimit.response(
        ipFailureCheck
      );
    }

    const accountFailureCheck =
      await SecurityRateLimit.check({
        env: ctx.env,
        scope:
          "login-failure-account",
        key:
          normalizedNick,
        windowSeconds:
          LOGIN_FAILURE_ACCOUNT_LIMIT
            .windowSeconds,
      });

    if (!accountFailureCheck.allowed) {
      return SecurityRateLimit.response(
        accountFailureCheck
      );
    }

    const user =
      await findUserForLogin(
        ctx.env,
        body
      );

    const password =
      String(
        body.password || ""
      );

    const passwordCheck =
      await verifyPassword(
        password,
        user?.password_hash ||
          LOGIN_DUMMY_PASSWORD_HASH
      );

    if (
      !user ||
      !passwordCheck.ok
    ) {
      const [
        ipFailureResult,
        accountFailureResult,
      ] = await Promise.all([
        SecurityRateLimit
          .recordFailure({
            env: ctx.env,
            scope:
              "login-failure-ip",
            key:
              clientIp,
            ...LOGIN_FAILURE_IP_LIMIT,
          }),

        SecurityRateLimit
          .recordFailure({
            env: ctx.env,
            scope:
              "login-failure-account",
            key:
              normalizedNick,
            ...LOGIN_FAILURE_ACCOUNT_LIMIT,
          }),
      ]);

      if (
        !ipFailureResult.allowed ||
        !accountFailureResult.allowed
      ) {
        const retryAfter =
          Math.max(
            Number(
              ipFailureResult
                .retry_after_seconds ||
              0
            ),
            Number(
              accountFailureResult
                .retry_after_seconds ||
              0
            ),
            1
          );

        return SecurityRateLimit.response({
          retry_after_seconds:
            retryAfter,
        });
      }

      await SecurityAudit.recordSafe(
        ctx,
        {
          action:
            "auth.login",
          result:
            "failure",
          details: {
            failure_type:
              "invalid_credentials",
          },
        }
      );

      return {
        error:
          "invalid_credentials"
      };
    }

    await Promise.all([
      SecurityRateLimit.clear({
        env: ctx.env,
        scope:
          "login-failure-ip",
        key:
          clientIp,
      }),

      SecurityRateLimit.clear({
        env: ctx.env,
        scope:
          "login-failure-account",
        key:
          normalizedNick,
      }),
    ]);

    // Stage 2I-SR3:
    // Successful login transparently upgrades the legacy unsalted
    // SHA-256 password hash to PBKDF2-HMAC-SHA256.
    if (
      passwordCheck.needs_rehash
    ) {
      try {
        const upgradedHash =
          await hashPassword(
            password
          );

        await ctx.env.DB.prepare(`
          UPDATE users
          SET
            password_hash = ?,
            updated_at = ?
          WHERE id = ?
            AND password_hash = ?
        `)
          .bind(
            upgradedHash,
            new Date().toISOString(),
            user.id,
            user.password_hash
          )
          .run();

      } catch (migrationError) {
        console.error(
          "PASSWORD HASH MIGRATION ERROR:",
          {
            user_id:
              user.id,
            error:
              String(
                migrationError?.message ||
                migrationError
              ),
          }
        );
      }
    }

    const sessionId =
      crypto.randomUUID();

    const sessionExpiresAt =
      new Date(
        (
          Math.floor(
            Date.now() / 1000
          ) +
          JWT_TTL_SECONDS
        ) * 1000
      ).toISOString();

    await ctx.env.DB.prepare(`
      INSERT INTO auth_sessions (
        session_id,
        user_id,
        expires_at
      )
      VALUES (?, ?, ?)
    `)
      .bind(
        sessionId,
        Number(user.id),
        sessionExpiresAt
      )
      .run();

    const token = await signJWT(
      {
        user_id:
          Number(user.id),
        nick:
          user.nick || null,
        session_id:
          sessionId,
      },
      ctx.env.JWT_SECRET
    );

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          user.id,
        action:
          "auth.login",
        targetType:
          "session",
        targetId:
          sessionId,
      }
    );

    return { token };

  } catch (e) {
    App.logError(
      "login_error",
      e
    );

    return {
      error: "login_crash",
    };
  }
});

// LOGOUT
// Stage 2I-SR10:
// Revoke only the current server-side session.
Router.register(
  "POST",
  "/api/logout",
  async (ctx) => {
    const authenticatedUser =
      await Auth.requireUser(ctx);

    if (!authenticatedUser) {
      return {
        error: "unauthorized"
      };
    }

    const revokedAt =
      new Date().toISOString();

    await ctx.env.DB.prepare(`
      UPDATE auth_sessions
      SET revoked_at = ?
      WHERE session_id = ?
        AND user_id = ?
        AND revoked_at IS NULL
    `)
      .bind(
        revokedAt,
        authenticatedUser.session_id,
        authenticatedUser.user_id
      )
      .run();

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          authenticatedUser.user_id,
        action:
          "auth.logout",
        targetType:
          "session",
        targetId:
          authenticatedUser.session_id,
      }
    );

    return {
      ok: true
    };
  }
);

// ME
// Stage 2G-6: Main D1 provides only non-PII account state.
// PII is read exclusively from PII_DB.
Router.register("GET", "/api/me", async (ctx) => {
  const u = await Auth.requireUser(ctx);
  if (!u) return { error: "unauthorized" };

  const user = await ctx.env.DB.prepare(`
    SELECT
      id,
      nick,
      must_change_password
    FROM users
    WHERE id = ?
  `)
    .bind(
      u.user_id
    )
    .first();

  if (!user) {
    return {
      error: "user_not_found"
    };
  }

  return {
    user,
    roles: u.roles || []
  };
});

// APARTMENTS
Router.register("GET", "/api/my-apartments", async (ctx) => {
  const u = await Auth.requireUser(ctx);
  if (!u) return { error: "unauthorized" };

  const r = await ctx.env.DB.prepare(`
    SELECT a.*, ua.relation_type
    FROM apartments a
    JOIN user_apartments ua ON ua.apartment_id = a.id
    WHERE ua.user_id = ?
  `).bind(u.user_id).all();

  return r.results;
});

// ADMIN USERS
// Stage 2I-5A3E v4:
// Main list is deliberately non-PII.
// No bulk PII decrypt is performed here.
Router.register("GET", "/api/admin/users", async (ctx) => {
  const admin = await Auth.requireAdminReader(ctx);

  if (!admin) {
    return {
      error: "forbidden"
    };
  }

  const r =
    await ctx.env.DB.prepare(`
      SELECT
        u.id,
        u.nick,
        u.is_active,
        u.created_at,
        u.updated_at,

        GROUP_CONCAT(
          CASE
            WHEN ua.relation_type = 'owner'
            THEN CAST(a.number AS TEXT)
          END,
          ', '
        ) AS owner_apartments,

        GROUP_CONCAT(
          CASE
            WHEN ua.relation_type = 'resident'
            THEN CAST(a.number AS TEXT)
          END,
          ', '
        ) AS resident_apartments

      FROM users u

      LEFT JOIN user_apartments ua
        ON ua.user_id = u.id

      LEFT JOIN apartments a
        ON a.id = ua.apartment_id

      GROUP BY u.id
      ORDER BY u.id
    `)
      .all();

  return r.results || [];
});

// ADMIN USER DETAIL
// Stage 2I-5A3E v4:
// Decrypt PII for exactly one explicitly requested user.
Router.register(
  "GET",
  "/api/admin/user",
  async (ctx) => {
    const admin =
      await Auth.requireAdminReader(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const piiDetailLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-pii-detail",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_PII_DETAIL_LIMIT,
      });

    if (!piiDetailLimit.allowed) {
      return SecurityRateLimit.response(
        piiDetailLimit
      );
    }

    const userId =
      Number(
        ctx.url.searchParams.get(
          "id"
        )
      );

    if (
      !Number.isInteger(userId) ||
      userId <= 0
    ) {
      return {
        error: "invalid_user_id"
      };
    }

    const row =
      await ctx.env.DB.prepare(`
        SELECT
          u.id,
          u.nick,
          u.is_active,
          u.created_at,
          u.updated_at,

          GROUP_CONCAT(
            CASE
              WHEN ua.relation_type = 'owner'
              THEN CAST(a.number AS TEXT)
            END,
            ', '
          ) AS owner_apartments,

          GROUP_CONCAT(
            CASE
              WHEN ua.relation_type = 'resident'
              THEN CAST(a.number AS TEXT)
            END,
            ', '
          ) AS resident_apartments

        FROM users u

        LEFT JOIN user_apartments ua
          ON ua.user_id = u.id

        LEFT JOIN apartments a
          ON a.id = ua.apartment_id

        WHERE u.id = ?

        GROUP BY u.id
        LIMIT 1
      `)
        .bind(userId)
        .first();

    if (!row) {
      return {
        error: "user_not_found"
      };
    }

    const pii =
      await PiiStore.getUserPii(
        userId,
        ctx.env
      );

    if (!pii) {
      return {
        error: "user_pii_not_found"
      };
    }

    try {
      await PiiAudit.record(
        {
          actorUserId:
            admin.user_id,
          subjectUserId:
            userId,
          action:
            "read_single",
          endpoint:
            "/api/admin/user",
          fields: [
            "first_name",
            "last_name",
            "email",
            "phone",
          ],
          subjectCount: 1,
        },
        ctx.env
      );
    } catch (error) {
      console.error(
        "PII audit write failed for /api/admin/user",
        {
          actor_user_id:
            admin.user_id,
          subject_user_id:
            userId,
          error:
            String(
              error?.message ||
              error
            ),
        }
      );

      return {
        error:
          "pii_audit_failed",
      };
    }

    return {
      id:
        row.id,
      nick:
        row.nick,
      email:
        pii.email ?? null,
      first_name:
        pii.first_name ?? null,
      last_name:
        pii.last_name ?? null,
      phone:
        pii.phone ?? null,
      is_active:
        row.is_active,
      created_at:
        row.created_at,
      updated_at:
        row.updated_at,
      owner_apartments:
        row.owner_apartments,
      resident_apartments:
        row.resident_apartments,
    };
  }
);

// =========================
// ADMIN USER PII SEARCH
// Stage 2I-5A3C:
// HMAC bigram lookup first, decrypt candidates only,
// then verify plaintext substring in Worker memory.
// =========================
Router.register(
  "GET",
  "/api/admin/search-users",
  async (ctx) => {
    const admin =
      await Auth.requireAdminReader(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const piiSearchLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-pii-search",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_PII_SEARCH_LIMIT,
      });

    if (!piiSearchLimit.allowed) {
      return SecurityRateLimit.response(
        piiSearchLimit
      );
    }

    const query =
      String(
        ctx.url.searchParams.get(
          "q"
        ) || ""
      ).trim();

    const candidateResult =
      await PiiSearch.findCandidateUserIds(
        query,
        ctx.env
      );

    if (!candidateResult.ok) {
      return {
        error:
          candidateResult.error
      };
    }

    const candidateIds =
      candidateResult.user_ids;

    if (
      candidateIds.length === 0
    ) {
      return [];
    }

    const piiMap =
      await PiiStore.getUsersPii(
        candidateIds,
        ctx.env
      );

    const matchedIds = [];

    for (
      const [
        userId,
        pii,
      ] of piiMap.entries()
    ) {
      if (
        PiiSearch.matchesPlaintext(
          pii,
          candidateResult.normalized
        )
      ) {
        matchedIds.push(
          Number(userId)
        );
      }
    }

    if (matchedIds.length === 0) {
      return [];
    }

    const placeholders =
      matchedIds
        .map(() => "?")
        .join(", ");

    const result =
      await ctx.env.DB.prepare(`
        SELECT
          u.id,
          u.nick,
          u.is_active,
          u.created_at,
          u.updated_at,

          GROUP_CONCAT(
            CASE
              WHEN ua.relation_type =
                'owner'
              THEN CAST(
                a.number AS TEXT
              )
            END,
            ', '
          ) AS owner_apartments,

          GROUP_CONCAT(
            CASE
              WHEN ua.relation_type =
                'resident'
              THEN CAST(
                a.number AS TEXT
              )
            END,
            ', '
          ) AS resident_apartments

        FROM users u

        LEFT JOIN user_apartments ua
          ON ua.user_id = u.id

        LEFT JOIN apartments a
          ON a.id =
            ua.apartment_id

        WHERE u.id IN (
          ${placeholders}
        )

        GROUP BY u.id

        ORDER BY u.id
      `)
        .bind(
          ...matchedIds
        )
        .all();

    const rows =
      result.results || [];

    const response =
      rows
        .map(
          (row) => {
            const pii =
              piiMap.get(
                Number(row.id)
              );

            return {
              id:
                row.id,

              nick:
                row.nick,

              email:
                pii?.email ?? null,

              first_name:
                pii?.first_name ?? null,

              last_name:
                pii?.last_name ?? null,

              phone:
                pii?.phone ?? null,

              is_active:
                row.is_active,

              created_at:
                row.created_at,

              updated_at:
                row.updated_at,

              owner_apartments:
                row.owner_apartments,

              resident_apartments:
                row.resident_apartments,
            };
          }
        )
        .sort(
          (a, b) => {
            const aKey =
              [
                a.first_name,
                a.last_name,
                a.email,
              ]
                .filter(Boolean)
                .join(" ")
                .toLocaleLowerCase();

            const bKey =
              [
                b.first_name,
                b.last_name,
                b.email,
              ]
                .filter(Boolean)
                .join(" ")
                .toLocaleLowerCase();

            const byName =
              aKey.localeCompare(
                bKey,
                undefined,
                {
                  sensitivity:
                    "base",
                }
              );

            if (byName !== 0) {
              return byName;
            }

            return Number(a.id) -
              Number(b.id);
          }
        );

    try {
      await PiiAudit.record(
        {
          actorUserId:
            admin.user_id,
          subjectUserId:
            null,
          action:
            "search",
          endpoint:
            "/api/admin/search-users",
          fields: [
            "first_name",
            "last_name",
            "email",
            "phone",
          ],
          subjectCount:
            response.length,
        },
        ctx.env
      );
    } catch (error) {
      console.error(
        "PII audit write failed for /api/admin/search-users",
        {
          actor_user_id:
            admin.user_id,
          subject_count:
            response.length,
          error:
            String(
              error?.message ||
              error
            ),
        }
      );

      return {
        error:
          "pii_audit_failed",
      };
    }

    return response;
  }
);

// =========================
// Stage 2I-5B5:
// Initial PII HMAC search-index backfill endpoint removed after
// all existing PII users were indexed. New and updated users are
// indexed automatically by PiiStore.upsertUserPii().
// =========================

// =========================
// ADMIN ACCOUNT RECOVERY ISSUE
// PR-1C.3:
//
// Administrator-assisted issuance only.
// - Admin must already be authenticated.
// - Target user must exist and be active.
// - Previous unused/unrevoked recovery rows for the target are revoked.
// - Plaintext recovery code is returned exactly once in this response.
// - D1 stores only HMAC-SHA256 of the code.
// - No password is changed in this stage.
// =========================
Router.register(
  "POST",
  "/api/admin/account-recovery/issue",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const auditIssueFailure =
      async (
        failureType,
        targetUserId = null,
        extraDetails = null
      ) => {
        const normalizedTargetUserId =
          normalizePositiveInteger(
            targetUserId
          );

        await SecurityAudit.recordSafe(
          ctx,
          {
            actorUserId:
              admin.user_id,
            action:
              "admin.account_recovery_issue",
            targetType:
              normalizedTargetUserId
                ? "user"
                : null,
            targetId:
              normalizedTargetUserId
                ? String(
                    normalizedTargetUserId
                  )
                : null,
            result:
              "failure",
            details: {
              failure_type:
                failureType,
              ...(extraDetails || {}),
            },
          }
        );
      };

    const issueLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-account-recovery-issue",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_ACCOUNT_RECOVERY_ISSUE_LIMIT,
      });

    if (!issueLimit.allowed) {
      await auditIssueFailure(
        "rate_limited",
        null,
        {
          rate_limit_scope:
            "admin",
        }
      );

      return SecurityRateLimit.response(
        issueLimit
      );
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const userId =
      normalizePositiveInteger(
        body?.user_id
      );

    if (!userId) {
      await auditIssueFailure(
        "invalid_user_id"
      );

      return {
        error:
          "invalid_user_id"
      };
    }

    const user =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          nick,
          is_active
        FROM users
        WHERE id = ?
        LIMIT 1
      `)
        .bind(userId)
        .first();

    if (!user) {
      await auditIssueFailure(
        "user_not_found",
        userId
      );

      return {
        error:
          "user_not_found"
      };
    }

    if (
      Number(user.is_active) !== 1
    ) {
      await auditIssueFailure(
        "user_inactive",
        userId
      );

      return {
        error:
          "user_inactive"
      };
    }

    if (
      !String(
        user.nick || ""
      ).trim()
    ) {
      await auditIssueFailure(
        "user_nick_missing",
        userId
      );

      return {
        error:
          "user_nick_missing"
      };
    }

    const recoveryCode =
      generateRecoveryCode();

    const codeHmac =
      await recoveryCodeHmac(
        recoveryCode,
        ctx.env
      );

    if (!codeHmac) {
      throw new Error(
        "recovery_code_hmac_failed"
      );
    }

    const now =
      new Date();

    const nowIso =
      now.toISOString();

    const expiresAt =
      new Date(
        now.getTime() +
        RECOVERY_CODE_TTL_MINUTES *
          60 *
          1000
      ).toISOString();

    const requestId =
      App.requestId(
        ctx.request
      );

    const issueBatchResults =
      await ctx.env.DB.batch([
      ctx.env.DB.prepare(`
        UPDATE account_recovery
        SET
          revoked_at = ?,
          revoked_by_user_id = ?
        WHERE user_id = ?
          AND purpose =
            'password_reset'
          AND used_at IS NULL
          AND revoked_at IS NULL
      `)
        .bind(
          nowIso,
          admin.user_id,
          userId
        ),

      ctx.env.DB.prepare(`
        INSERT INTO account_recovery (
          user_id,
          purpose,
          code_hmac,
          created_by_user_id,
          created_at,
          expires_at,
          failed_attempts,
          max_attempts,
          used_at,
          revoked_at,
          revoked_by_user_id,
          request_id
        )
        VALUES (
          ?,
          'password_reset',
          ?,
          ?,
          ?,
          ?,
          0,
          ?,
          NULL,
          NULL,
          NULL,
          ?
        )
      `)
        .bind(
          userId,
          codeHmac,
          admin.user_id,
          nowIso,
          expiresAt,
          RECOVERY_CODE_MAX_ATTEMPTS,
          requestId
        ),
    ]);

    const previousActiveRecoveryRevoked =
      Number(
        issueBatchResults?.[0]?.meta
          ?.changes || 0
      ) > 0;

    const created =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          user_id,
          purpose,
          created_by_user_id,
          created_at,
          expires_at,
          failed_attempts,
          max_attempts
        FROM account_recovery
        WHERE code_hmac = ?
        LIMIT 1
      `)
        .bind(
          codeHmac
        )
        .first();

    if (!created) {
      throw new Error(
        "account_recovery_insert_failed"
      );
    }

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.account_recovery_issue",
        targetType:
          "user",
        targetId:
          String(userId),
        details: {
          recovery_id:
            Number(created.id),
          purpose:
            "password_reset",
          ttl_minutes:
            RECOVERY_CODE_TTL_MINUTES,
          max_attempts:
            RECOVERY_CODE_MAX_ATTEMPTS,
          previous_active_recovery_revoked:
            previousActiveRecoveryRevoked,
        },
      }
    );

    return {
      ok: true,

      recovery: {
        id:
          Number(created.id),
        user_id:
          Number(created.user_id),
        nick:
          String(
            user.nick
          ),
        purpose:
          created.purpose,
        created_at:
          created.created_at,
        expires_at:
          created.expires_at,
        max_attempts:
          Number(
            created.max_attempts
          ),
      },

      recovery_code:
        recoveryCode,

      display_once: true
    };
  }
);

// =========================
// ADMIN ACCOUNT RECOVERY STATUS
// PR-1F.1:
//
// Read-only administrator view of the latest password-reset recovery state.
// - Admin authentication is required.
// - No plaintext Recovery Code or code HMAC is returned.
// - Status is derived from the latest recovery row for the user.
// =========================
Router.register(
  "GET",
  "/api/admin/account-recovery/status",
  async (ctx) => {
    const admin =
      await Auth.requireAdminReader(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const userId =
      normalizePositiveInteger(
        ctx.url.searchParams.get(
          "user_id"
        )
      );

    if (!userId) {
      return {
        error:
          "invalid_user_id"
      };
    }

    const user =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          nick,
          is_active
        FROM users
        WHERE id = ?
        LIMIT 1
      `)
        .bind(userId)
        .first();

    if (!user) {
      return {
        error:
          "user_not_found"
      };
    }

    const recovery =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          user_id,
          purpose,
          created_at,
          expires_at,
          failed_attempts,
          max_attempts,
          used_at,
          revoked_at,
          revoked_by_user_id
        FROM account_recovery
        WHERE user_id = ?
          AND purpose =
            'password_reset'
        ORDER BY
          datetime(created_at) DESC,
          id DESC
        LIMIT 1
      `)
        .bind(userId)
        .first();

    if (!recovery) {
      return {
        ok: true,
        user: {
          id:
            Number(user.id),
          nick:
            user.nick || null,
          is_active:
            Number(user.is_active) === 1,
        },
        recovery: {
          exists: false,
          status: "none"
        }
      };
    }

    const failedAttempts =
      Number(
        recovery.failed_attempts || 0
      );

    const maxAttempts =
      Number(
        recovery.max_attempts || 0
      );

    const expiresAtMs =
      recovery.expires_at
        ? Date.parse(
            recovery.expires_at
          )
        : NaN;

    let status =
      "active";

    if (recovery.used_at) {
      status = "used";
    } else if (recovery.revoked_at) {
      status = "revoked";
    } else if (
      maxAttempts > 0 &&
      failedAttempts >=
        maxAttempts
    ) {
      status = "exhausted";
    } else if (
      !Number.isFinite(
        expiresAtMs
      ) ||
      expiresAtMs <=
        Date.now()
    ) {
      status = "expired";
    }

    return {
      ok: true,
      user: {
        id:
          Number(user.id),
        nick:
          user.nick || null,
        is_active:
          Number(user.is_active) === 1,
      },
      recovery: {
        exists: true,
        id:
          Number(recovery.id),
        status,
        created_at:
          recovery.created_at,
        expires_at:
          recovery.expires_at,
        failed_attempts:
          failedAttempts,
        max_attempts:
          maxAttempts,
        used_at:
          recovery.used_at || null,
        revoked_at:
          recovery.revoked_at || null,
        revoked_by_user_id:
          recovery.revoked_by_user_id === null ||
          recovery.revoked_by_user_id === undefined
            ? null
            : Number(
                recovery.revoked_by_user_id
              ),
      }
    };
  }
);

// =========================
// ADMIN ACCOUNT RECOVERY REVOKE
// PR-1D.8:
//
// Explicit administrator cancellation of the current password-reset code.
// - Admin must already be authenticated.
// - Target user must exist.
// - Only unused/unrevoked password-reset recovery state is affected.
// - The operation is idempotent when no active recovery row exists.
// - Passwords and authentication sessions are not changed.
// - Plaintext recovery codes and HMAC values are never returned or audited.
// =========================
Router.register(
  "POST",
  "/api/admin/account-recovery/revoke",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const userId =
      normalizePositiveInteger(
        body?.user_id
      );

    if (!userId) {
      return {
        error:
          "invalid_user_id"
      };
    }

    const user =
      await ctx.env.DB.prepare(`
        SELECT id
        FROM users
        WHERE id = ?
        LIMIT 1
      `)
        .bind(userId)
        .first();

    if (!user) {
      return {
        error:
          "user_not_found"
      };
    }

    const activeRecovery =
      await ctx.env.DB.prepare(`
        SELECT id
        FROM account_recovery
        WHERE user_id = ?
          AND purpose =
            'password_reset'
          AND used_at IS NULL
          AND revoked_at IS NULL
        ORDER BY
          datetime(created_at)
            DESC,
          id DESC
        LIMIT 1
      `)
        .bind(userId)
        .first();

    if (!activeRecovery) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.account_recovery_revoke",
          targetType:
            "user",
          targetId:
            String(userId),
          details: {
            revoked: false,
          },
        }
      );

      return {
        ok: true,
        revoked: false
      };
    }

    const recoveryId =
      Number(
        activeRecovery.id
      );

    const revokedAt =
      new Date().toISOString();

    const revokeResult =
      await ctx.env.DB.prepare(`
        UPDATE account_recovery
        SET
          revoked_at = ?,
          revoked_by_user_id = ?
        WHERE id = ?
          AND user_id = ?
          AND purpose =
            'password_reset'
          AND used_at IS NULL
          AND revoked_at IS NULL
      `)
        .bind(
          revokedAt,
          admin.user_id,
          recoveryId,
          userId
        )
        .run();

    const revoked =
      Number(
        revokeResult?.meta
          ?.changes || 0
      ) === 1;

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.account_recovery_revoke",
        targetType:
          "user",
        targetId:
          String(userId),
        details:
          revoked
            ? {
                recovery_id:
                  recoveryId,
                revoked: true,
              }
            : {
                revoked: false,
              },
      }
    );

    if (!revoked) {
      return {
        ok: true,
        revoked: false
      };
    }

    return {
      ok: true,
      revoked: true,
      recovery_id:
        recoveryId
    };
  }
);

// ADMIN ROLES
Router.register("GET", "/api/admin/roles", async (ctx) => {
  const admin = await Auth.requireAdminReader(ctx);
  if (!admin) return { error: "forbidden" };

  const r = await ctx.env.DB.prepare(
    "SELECT id,name FROM roles"
  ).all();

  return r.results;
});

// SET ROLES
Router.register("POST", "/api/admin/set-roles", async (ctx) => {
  const admin =
    await Auth.requireAdmin(ctx);

  if (!admin) {
    return {
      error: "forbidden"
    };
  }

  const body =
    await ctx.request
      .json()
      .catch(() => ({}));

  const userId =
    normalizePositiveInteger(
      body.user_id
    );

  if (!userId) {
    return {
      error: "invalid_user_id"
    };
  }

  if (!Array.isArray(body.roles)) {
    return {
      error: "invalid_roles"
    };
  }

  const roleIds =
    Array.from(
      new Set(
        body.roles.map(
          (value) =>
            normalizePositiveInteger(
              value
            )
        )
      )
    );

  if (
    roleIds.some(
      (value) => !value
    ) ||
    roleIds.length > 32
  ) {
    return {
      error: "invalid_roles"
    };
  }

  const user =
    await ctx.env.DB.prepare(`
      SELECT id
      FROM users
      WHERE id = ?
      LIMIT 1
    `)
      .bind(userId)
      .first();

  if (!user) {
    return {
      error: "user_not_found"
    };
  }

  let validRoleIds =
    new Set();

  if (roleIds.length > 0) {
    const placeholders =
      roleIds
        .map(() => "?")
        .join(", ");

    const rolesResult =
      await ctx.env.DB.prepare(`
        SELECT id
        FROM roles
        WHERE id IN (
          ${placeholders}
        )
      `)
        .bind(...roleIds)
        .all();

    validRoleIds =
      new Set(
        (rolesResult.results || [])
          .map(
            (row) =>
              Number(row.id)
          )
      );

    if (
      validRoleIds.size !==
      roleIds.length
    ) {
      return {
        error: "invalid_role_id"
      };
    }
  }

  const adminRole =
    await ctx.env.DB.prepare(`
      SELECT id
      FROM roles
      WHERE name = 'admin'
      LIMIT 1
    `)
      .first();

  const adminRoleId =
    normalizePositiveInteger(
      adminRole?.id
    );

  if (
    userId ===
      Number(admin.user_id) &&
    adminRoleId &&
    !validRoleIds.has(
      adminRoleId
    )
  ) {
    return {
      error:
        "cannot_remove_own_admin_role"
    };
  }

  const statements = [
    ctx.env.DB.prepare(`
      DELETE FROM user_roles
      WHERE user_id = ?
    `)
      .bind(userId),

    ...roleIds.map(
      (roleId) =>
        ctx.env.DB.prepare(`
          INSERT INTO user_roles (
            user_id,
            role_id
          )
          VALUES (?, ?)
        `)
          .bind(
            userId,
            roleId
          )
    ),
  ];

  await ctx.env.DB.batch(
    statements
  );

  await SecurityAudit.recordSafe(
    ctx,
    {
      actorUserId:
        admin.user_id,
      action:
        "admin.user_roles_set",
      targetType:
        "user",
      targetId:
        String(userId),
      details: {
        role_ids:
          roleIds,
      },
    }
  );

  return {
    ok: true
  };
});

// =========================
// PASSWORD HASHING
// Stage 2I-SR3:
// New passwords use PBKDF2-HMAC-SHA256 with a unique random salt.
// Legacy 64-character SHA-256 hashes are accepted only for
// verification and are upgraded after the next successful login.
// =========================

const PASSWORD_HASH_SCHEME =
  "pbkdf2-sha256";

const PASSWORD_PBKDF2_ITERATIONS =
  100000;

const PASSWORD_SALT_BYTES =
  16;

const PASSWORD_DERIVED_KEY_BYTES =
  32;

function passwordBytesToBase64Url(
  bytes
) {
  let binary = "";

  for (
    let index = 0;
    index < bytes.length;
    index += 1
  ) {
    binary +=
      String.fromCharCode(
        bytes[index]
      );
  }

  return btoa(binary)
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}


// =========================
// ACCOUNT RECOVERY CRYPTO
// PR-1C:
//
// Administrator-assisted account recovery.
// Recovery codes are generated randomly and are never stored in plaintext.
// D1 stores only a deterministic HMAC-SHA256 representation produced with
// the dedicated RECOVERY_HMAC_SECRET.
//
// Recovery secrets are intentionally independent from:
// - PII_HMAC_KEY
// - PII_ENCRYPTION_KEY
// - JWT_SECRET
//
// Human-readable code format:
// MVX-XXXX-XXXX-XXXX
//
// Alphabet excludes ambiguous characters I, O, 0 and 1.
// 12 characters from a 32-character alphabet provide 60 bits of entropy.
// =========================

const RECOVERY_CODE_PREFIX =
  "MVX";

const RECOVERY_CODE_ALPHABET =
  "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

const RECOVERY_CODE_LENGTH =
  12;

const RECOVERY_CODE_VERSION =
  "v1";

const RECOVERY_CODE_TTL_MINUTES =
  60;

const RECOVERY_CODE_MAX_ATTEMPTS =
  5;

function generateRecoveryCode() {
  const randomBytes =
    crypto.getRandomValues(
      new Uint8Array(
        RECOVERY_CODE_LENGTH
      )
    );

  let core = "";

  for (
    let index = 0;
    index <
      randomBytes.length;
    index += 1
  ) {
    // Alphabet contains exactly 32 characters.
    // 256 is exactly divisible by 32, therefore
    // this mapping does not introduce modulo bias.
    core +=
      RECOVERY_CODE_ALPHABET[
        randomBytes[index] & 31
      ];
  }

  return [
    RECOVERY_CODE_PREFIX,
    core.slice(0, 4),
    core.slice(4, 8),
    core.slice(8, 12),
  ].join("-");
}

function normalizeRecoveryCode(
  value
) {
  let normalized =
    String(value || "")
      .trim()
      .toUpperCase()
      .replace(
        /[\s-]+/g,
        ""
      );

  if (
    normalized.startsWith(
      RECOVERY_CODE_PREFIX
    )
  ) {
    normalized =
      normalized.slice(
        RECOVERY_CODE_PREFIX.length
      );
  }

  if (
    normalized.length !==
      RECOVERY_CODE_LENGTH
  ) {
    return null;
  }

  for (
    const character of
      normalized
  ) {
    if (
      !RECOVERY_CODE_ALPHABET.includes(
        character
      )
    ) {
      return null;
    }
  }

  return normalized;
}

async function importRecoveryHmacKey(
  env
) {
  const secret =
    String(
      env?.RECOVERY_HMAC_SECRET ||
        ""
    ).trim();

  if (!secret) {
    throw new Error(
      "missing_recovery_hmac_secret"
    );
  }

  return await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(
      secret
    ),
    {
      name: "HMAC",
      hash: "SHA-256",
    },
    false,
    [
      "sign",
    ]
  );
}

async function recoveryCodeHmac(
  code,
  env
) {
  const normalizedCode =
    normalizeRecoveryCode(
      code
    );

  if (!normalizedCode) {
    return null;
  }

  const key =
    await importRecoveryHmacKey(
      env
    );

  const signature =
    new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(
          `mvx-account-recovery:${RECOVERY_CODE_VERSION}:${normalizedCode}`
        )
      )
    );

  return [
    RECOVERY_CODE_VERSION,
    passwordBytesToBase64Url(
      signature
    ),
  ].join(".");
}

function passwordBase64UrlToBytes(
  value
) {
  const source =
    String(value || "");

  if (
    !/^[A-Za-z0-9_-]+$/.test(
      source
    )
  ) {
    throw new Error(
      "invalid_password_hash_encoding"
    );
  }

  let normalized =
    source
      .replace(/-/g, "+")
      .replace(/_/g, "/");

  while (
    normalized.length % 4
  ) {
    normalized += "=";
  }

  const binary =
    atob(normalized);

  return Uint8Array.from(
    binary,
    (character) =>
      character.charCodeAt(0)
  );
}

function passwordConstantTimeEqual(
  left,
  right
) {
  const a =
    left instanceof Uint8Array
      ? left
      : new Uint8Array(left);

  const b =
    right instanceof Uint8Array
      ? right
      : new Uint8Array(right);

  if (
    a.length !== b.length
  ) {
    return false;
  }

  let difference = 0;

  for (
    let index = 0;
    index < a.length;
    index += 1
  ) {
    difference |=
      a[index] ^ b[index];
  }

  return difference === 0;
}

async function derivePasswordPbkdf2(
  password,
  salt,
  iterations
) {
  const keyMaterial =
    await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(
        String(password)
      ),
      {
        name: "PBKDF2",
      },
      false,
      [
        "deriveBits",
      ]
    );

  const derivedBits =
    await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        hash: "SHA-256",
        salt,
        iterations,
      },
      keyMaterial,
      PASSWORD_DERIVED_KEY_BYTES *
        8
    );

  return new Uint8Array(
    derivedBits
  );
}

async function hashPassword(
  password
) {
  const normalizedPassword =
    String(password || "");

  if (!normalizedPassword) {
    throw new Error(
      "missing_password"
    );
  }

  const salt =
    crypto.getRandomValues(
      new Uint8Array(
        PASSWORD_SALT_BYTES
      )
    );

  const derivedKey =
    await derivePasswordPbkdf2(
      normalizedPassword,
      salt,
      PASSWORD_PBKDF2_ITERATIONS
    );

  return [
    PASSWORD_HASH_SCHEME,
    String(
      PASSWORD_PBKDF2_ITERATIONS
    ),
    passwordBytesToBase64Url(
      salt
    ),
    passwordBytesToBase64Url(
      derivedKey
    ),
  ].join("$");
}

async function legacySha256Password(
  password
) {
  const hashBuffer =
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        String(password || "")
      )
    );

  return new Uint8Array(
    hashBuffer
  );
}

function hexToBytes(
  value
) {
  const normalized =
    String(value || "")
      .trim()
      .toLowerCase();

  if (
    !/^[0-9a-f]{64}$/.test(
      normalized
    )
  ) {
    return null;
  }

  const bytes =
    new Uint8Array(
      normalized.length / 2
    );

  for (
    let index = 0;
    index < bytes.length;
    index += 1
  ) {
    bytes[index] =
      Number.parseInt(
        normalized.slice(
          index * 2,
          index * 2 + 2
        ),
        16
      );
  }

  return bytes;
}

async function verifyPassword(
  password,
  storedHash
) {
  const normalizedHash =
    String(storedHash || "")
      .trim();

  if (!normalizedHash) {
    return {
      ok: false,
      needs_rehash: false,
      scheme: null,
    };
  }

  // Transitional legacy format:
  // raw SHA-256 hex, 64 characters.
  if (
    /^[0-9a-fA-F]{64}$/.test(
      normalizedHash
    )
  ) {
    const expected =
      hexToBytes(
        normalizedHash
      );

    const actual =
      await legacySha256Password(
        password
      );

    return {
      ok:
        expected !== null &&
        passwordConstantTimeEqual(
          actual,
          expected
        ),
      needs_rehash: true,
      scheme: "legacy-sha256",
    };
  }

  const parts =
    normalizedHash.split("$");

  if (
    parts.length !== 4 ||
    parts[0] !==
      PASSWORD_HASH_SCHEME
  ) {
    return {
      ok: false,
      needs_rehash: false,
      scheme: "unknown",
    };
  }

  const iterations =
    Number(parts[1]);

  if (
    !Number.isInteger(
      iterations
    ) ||
    iterations < 100000 ||
    iterations > 1000000
  ) {
    return {
      ok: false,
      needs_rehash: false,
      scheme:
        PASSWORD_HASH_SCHEME,
    };
  }

  let salt;
  let expected;

  try {
    salt =
      passwordBase64UrlToBytes(
        parts[2]
      );

    expected =
      passwordBase64UrlToBytes(
        parts[3]
      );
  } catch {
    return {
      ok: false,
      needs_rehash: false,
      scheme:
        PASSWORD_HASH_SCHEME,
    };
  }

  if (
    salt.length <
      PASSWORD_SALT_BYTES ||
    expected.length !==
      PASSWORD_DERIVED_KEY_BYTES
  ) {
    return {
      ok: false,
      needs_rehash: false,
      scheme:
        PASSWORD_HASH_SCHEME,
    };
  }

  const actual =
    await derivePasswordPbkdf2(
      password,
      salt,
      iterations
    );

  const ok =
    passwordConstantTimeEqual(
      actual,
      expected
    );

  return {
    ok,
    needs_rehash:
      ok &&
      iterations <
        PASSWORD_PBKDF2_ITERATIONS,
    scheme:
      PASSWORD_HASH_SCHEME,
  };
}

const encoder = new TextEncoder();

function base64url(input) {
  let str =
    typeof input === "string"
      ? input
      : String.fromCharCode(...new Uint8Array(input));

  return btoa(str)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// GET USER ROLES
Router.register("GET", "/api/admin/user-roles", async (ctx) => {
  const admin = await Auth.requireAdminReader(ctx);
  if (!admin) return { error: "forbidden" };

  const userId = ctx.url.searchParams.get("user_id");

  if (!userId) return { error: "missing_user_id" };

  const r = await ctx.env.DB.prepare(`
    SELECT role_id FROM user_roles WHERE user_id = ?
  `).bind(userId).all();

  return {
    roles: r.results.map(x => x.role_id)
  };
});

// GET APARTMENTS
Router.register("GET", "/api/admin/apartments", async (ctx) => {
  const admin = await Auth.requireAdminReader(ctx);
  if (!admin) return { error: "forbidden" };

  const r = await ctx.env.DB.prepare(`
    SELECT
      id,
      number,
      section,
      floor,
      living_area,
      non_living_area,
      heated_area,
      level_count,
      notes
    FROM apartments
    ORDER BY number
  `).all();

  return r.results;
});

// GET APARTMENT DETAILS
// Stage 2I-5B1:
// Apartment details remain non-PII.
// Main D1 returns only pseudonymous user identity (Nick + relation).
// Personal data is loaded only after explicit navigation to one user.
Router.register("GET", "/api/admin/apartment-details", async (ctx) => {
  const admin = await Auth.requireAdminReader(ctx);
  if (!admin) return { error: "forbidden" };

  const id = ctx.url.searchParams.get("id");
  if (!id) return { error: "missing_id" };

  const apartment = await ctx.env.DB.prepare(`
    SELECT *
    FROM apartments
    WHERE id = ?
  `).bind(id).first();

  if (!apartment) {
    return {
      error: "apartment_not_found"
    };
  }

  const users = await ctx.env.DB.prepare(`
    SELECT
      ua.user_id AS id,
      u.nick,
      ua.relation_type

    FROM user_apartments ua

    JOIN users u
      ON u.id = ua.user_id

    WHERE ua.apartment_id = ?

    ORDER BY
      ua.relation_type,
      u.nick COLLATE NOCASE,
      u.id
  `).bind(id).all();

  const rows =
    users.results || [];

  return {
    apartment,

    owners:
      rows.filter(
        (user) =>
          user.relation_type ===
          "owner"
      ),

    residents:
      rows.filter(
        (user) =>
          user.relation_type ===
          "resident"
      ),
  };
});

// =========================
// RESIDENT WATER REPORTING PERIOD
// =========================
Router.register(
  "GET",
  "/api/water-reporting-period",
  async (ctx) => {

    const user =
      await Auth.requireUser(ctx);

    if (!user) {
      return {
        error: "unauthorized"
      };
    }

    const syncResult =
      await syncWaterReportingPeriodStatuses(
        ctx.env
      );

    if (syncResult.skipped) {
      return {
        ok: false,
        submission_allowed: false,
        state: "maintenance",
        period: null,
        error: syncResult.reason,
      };
    }

    const nowIso =
      new Date().toISOString();

    const openPeriod =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          period_year,
          period_month,
          status,
          collection_opens_at,
          collection_closes_at

        FROM water_reporting_periods

        WHERE status = 'open'
          AND datetime(?) >=
            datetime(collection_opens_at)
          AND datetime(?) <=
            datetime(collection_closes_at)

        ORDER BY
          period_year DESC,
          period_month DESC

        LIMIT 1
      `)
        .bind(
          nowIso,
          nowIso
        )
        .first();

    if (openPeriod) {
      return {
        ok: true,
        submission_allowed: true,
        state: "open",
        period: openPeriod,
      };
    }

    const nextPeriod =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          period_year,
          period_month,
          status,
          collection_opens_at,
          collection_closes_at

        FROM water_reporting_periods

        WHERE status = 'scheduled'
          AND datetime(collection_opens_at) >
            datetime(?)

        ORDER BY
          datetime(collection_opens_at) ASC,
          period_year ASC,
          period_month ASC

        LIMIT 1
      `)
        .bind(
          nowIso
        )
        .first();

    if (nextPeriod) {
      return {
        ok: true,
        submission_allowed: false,
        state: "scheduled",
        period: nextPeriod,
      };
    }

    const latestPeriod =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          period_year,
          period_month,
          status,
          collection_opens_at,
          collection_closes_at

        FROM water_reporting_periods

        WHERE status IN (
          'closed',
          'finalized'
        )

        ORDER BY
          datetime(collection_closes_at) DESC,
          period_year DESC,
          period_month DESC

        LIMIT 1
      `)
        .first();

    return {
      ok: true,
      submission_allowed: false,
      state:
        latestPeriod
          ? latestPeriod.status
          : "unavailable",
      period:
        latestPeriod || null,
    };
  }
);

// =========================
// MY WATER METERS
// =========================
Router.register("GET", "/api/my-water-meters", async (ctx) => {

  const u = await Auth.requireUser(ctx);

  if (!u) {
    return { error: "unauthorized" };
  }

  const result = await ctx.env.DB.prepare(`
    SELECT
      wm.id,
      wm.type,
      wm.serial_number,
      wm.apartment_riser_id,

      a.number AS apartment_number,

      r.code AS riser_code,
      r.system_type AS riser_system_type,

      ar.local_label AS local_label,

      (
        SELECT wmr.reading_value
        FROM water_meter_readings wmr
        WHERE wmr.meter_id = wm.id
          AND wmr.status = 'active'
        ORDER BY
          COALESCE(
            (
              SELECT rp.period_year * 100 + rp.period_month
              FROM water_reporting_periods rp
              WHERE rp.id = wmr.reporting_period_id
            ),
            CAST(substr(wmr.reading_date, 1, 4) AS INTEGER) * 100
              + CAST(substr(wmr.reading_date, 6, 2) AS INTEGER)
          ) DESC,
          wmr.submitted_at DESC,
          wmr.id DESC
        LIMIT 1
      ) AS last_reading,

      (
        SELECT wmr.submitted_at
        FROM water_meter_readings wmr
        WHERE wmr.meter_id = wm.id
          AND wmr.status = 'active'
        ORDER BY
          COALESCE(
            (
              SELECT rp.period_year * 100 + rp.period_month
              FROM water_reporting_periods rp
              WHERE rp.id = wmr.reporting_period_id
            ),
            CAST(substr(wmr.reading_date, 1, 4) AS INTEGER) * 100
              + CAST(substr(wmr.reading_date, 6, 2) AS INTEGER)
          ) DESC,
          wmr.submitted_at DESC,
          wmr.id DESC
        LIMIT 1
      ) AS last_date

    FROM water_meters wm

    JOIN apartments a
      ON a.id = wm.apartment_id

    LEFT JOIN apartment_risers ar
      ON ar.id = wm.apartment_riser_id

    LEFT JOIN risers r
      ON r.id = ar.riser_id

    WHERE EXISTS (
      SELECT 1
      FROM user_apartments ua
      WHERE ua.apartment_id = a.id
        AND ua.user_id = ?
    )

    ORDER BY a.number, wm.type
  `)
    .bind(u.user_id)
    .all();

  return result.results;
});

// =========================
// MY WATER METER HISTORY
// =========================
Router.register("GET", "/api/my-water-meter-history", async (ctx) => {

  const u = await Auth.requireUser(ctx);

  if (!u) {
    return { error: "unauthorized" };
  }

  const meterId =
    Number(
      ctx.url.searchParams.get("id")
    );

  if (
    !Number.isInteger(meterId) ||
    meterId <= 0
  ) {
    return {
      error: "invalid_meter_id"
    };
  }

  const meter = await ctx.env.DB.prepare(`
    SELECT
      wm.id,
      wm.type,
      wm.serial_number,
      a.number AS apartment_number,
      r.code AS riser_code,
      ar.local_label

    FROM water_meters wm

    JOIN apartments a
      ON a.id = wm.apartment_id

    LEFT JOIN apartment_risers ar
      ON ar.id = wm.apartment_riser_id

    LEFT JOIN risers r
      ON r.id = ar.riser_id

    WHERE wm.id = ?

      AND EXISTS (
        SELECT 1
        FROM user_apartments ua
        WHERE ua.apartment_id = wm.apartment_id
          AND ua.user_id = ?
      )
  `)
    .bind(
      meterId,
      u.user_id
    )
    .first();

  if (!meter) {
    return {
      error: "meter_not_allowed"
    };
  }

  const result = await ctx.env.DB.prepare(`
    SELECT
        wmr.id,
        wmr.reading_value,
        wmr.reading_date,
        wmr.submitted_at,
        wmr.submitted_by,
        rp.period_year,
        rp.period_month
      FROM water_meter_readings wmr
      LEFT JOIN water_reporting_periods rp
        ON rp.id = wmr.reporting_period_id
      WHERE wmr.meter_id = ?
        AND wmr.status = 'active'
      ORDER BY
        COALESCE(
          rp.period_year * 100 + rp.period_month,
          CAST(substr(wmr.reading_date, 1, 4) AS INTEGER) * 100
            + CAST(substr(wmr.reading_date, 6, 2) AS INTEGER)
        ) DESC,
        wmr.submitted_at DESC,
        wmr.id DESC
  `)
    .bind(meterId)
    .all();

  return {
    meter,
    readings:
      result.results || []
  };
});

// =========================
// PR-10K.1 — RESIDENT WATER BATCH SUBMISSION (TEST)
// One SQL INSERT ... SELECT statement provides all-or-none writes.
// Existing single-meter and admin routes are deliberately unchanged.
// =========================
Router.register("POST", "/api/submit-water-readings-batch", async (ctx) => {
  const user = await Auth.requireUser(ctx);
  if (!user) return { error: "unauthorized" };

  const syncResult = await syncWaterReportingPeriodStatuses(ctx.env);
  if (syncResult.skipped) {
    return { ok: false, error: syncResult.reason };
  }

  const body = await ctx.request.json().catch(() => ({}));
  const periodId = Number(body.reporting_period_id);
  const entries = body.readings;
  if (!Number.isSafeInteger(periodId) || periodId <= 0 ||
      !Array.isArray(entries) || entries.length < 1 || entries.length > 32) {
    return { error: "invalid_fields" };
  }

  const readings = [];
  const ids = new Set();
  for (const entry of entries) {
    const meterId = Number(entry?.meter_id);
    const readingValue = entry?.reading_value;
    const previous = entry?.expected_previous;
    const unchanged = entry?.unchanged;
    if (!Number.isSafeInteger(meterId) || meterId <= 0 ||
        ids.has(meterId) ||
        !Number.isSafeInteger(readingValue) || readingValue < 0 ||
        !(previous === null || (Number.isSafeInteger(previous) && previous >= 0)) ||
        typeof unchanged !== "boolean" ||
        (unchanged && (previous === null || readingValue !== previous))) {
      return { error: "invalid_fields" };
    }
    ids.add(meterId);
    readings.push({ meterId, readingValue, previous, unchanged });
  }

  // PR-9K.3J-R4 contract: reading_date is the actual submission instant.
  // Reporting period is stored separately in reporting_period_id.
  const nowIso = new Date().toISOString();
  const readingDate = nowIso;

  // The live previous reading is resolved with the SAME ordering used by
  // GET /api/my-water-meters, including older unlinked readings.
  // Comparing expected_previous prevents submitting a stale resident form.
  // One INSERT statement, rather than N INSERTs, prevents partial commits.
  const placeholders = readings.map(() => "(?, ?, ?, ?)").join(", ");
  const sql = `
    WITH input (meter_id, reading_value, expected_previous, unchanged) AS (
      VALUES ${placeholders}
    ),
    scoped_apartment AS (
      SELECT wm.apartment_id
      FROM water_meters wm
      WHERE wm.id = ? AND wm.active = 1
        AND EXISTS (
          SELECT 1 FROM user_apartments ua
          WHERE ua.apartment_id = wm.apartment_id AND ua.user_id = ?
        )
    ),
    apartment_meters AS (
      SELECT wm.id FROM water_meters wm
      JOIN scoped_apartment sa ON sa.apartment_id = wm.apartment_id
      WHERE wm.active = 1
    ),
    resolved AS (
      SELECT i.*,
        EXISTS (SELECT 1 FROM apartment_meters am WHERE am.id = i.meter_id)
          AS allowed,
        (
          SELECT wmr.reading_value FROM water_meter_readings wmr
          WHERE wmr.meter_id = i.meter_id AND wmr.status = 'active'
          ORDER BY COALESCE(
            (SELECT rp.period_year * 100 + rp.period_month
               FROM water_reporting_periods rp
              WHERE rp.id = wmr.reporting_period_id),
            CAST(substr(wmr.reading_date, 1, 4) AS INTEGER) * 100 +
            CAST(substr(wmr.reading_date, 6, 2) AS INTEGER)
          ) DESC, wmr.submitted_at DESC, wmr.id DESC
          LIMIT 1
        ) AS live_previous,
        EXISTS (
          SELECT 1 FROM water_meter_readings wmr
          WHERE wmr.meter_id = i.meter_id
            AND wmr.reporting_period_id = ? AND wmr.status = 'active'
        ) AS already_submitted
      FROM input i
    ),
    validity AS (
      SELECT
        (SELECT COUNT(*) FROM scoped_apartment) AS apartments,
        (SELECT COUNT(*) FROM apartment_meters) AS expected_count,
        (SELECT COUNT(*) FROM input) AS input_count,
        (SELECT COUNT(DISTINCT meter_id) FROM input) AS unique_count,
        (SELECT COUNT(*) FROM resolved WHERE allowed = 1
          AND already_submitted = 0
          AND expected_previous IS live_previous
          AND (live_previous IS NULL OR reading_value >= live_previous)
          AND (unchanged = 0 OR
            (live_previous IS NOT NULL AND reading_value = live_previous))
        ) AS acceptable_count,
        (SELECT COUNT(*) FROM water_reporting_periods rp
          WHERE rp.id = ? AND rp.status = 'open'
            AND datetime(?) >= datetime(rp.collection_opens_at)
            AND datetime(?) <= datetime(rp.collection_closes_at)
            AND rp.id = (
              SELECT newest.id FROM water_reporting_periods newest
              WHERE newest.status = 'open'
                AND datetime(?) >= datetime(newest.collection_opens_at)
                AND datetime(?) <= datetime(newest.collection_closes_at)
              ORDER BY newest.period_year DESC, newest.period_month DESC
              LIMIT 1
            )
        ) AS periods
    )
    INSERT INTO water_meter_readings (
      meter_id, reading_value, reading_date, submitted_by,
      status, reporting_period_id, submitted_at
    )
    SELECT i.meter_id, i.reading_value, ?, ?, 'active', ?, ?
    FROM input i CROSS JOIN validity v
    WHERE v.apartments = 1 AND v.periods = 1
      AND v.input_count = v.expected_count
      AND v.unique_count = v.input_count
      AND v.acceptable_count = v.input_count
  `;

  const bindings = readings.flatMap((entry) => [
    entry.meterId, entry.readingValue, entry.previous, entry.unchanged ? 1 : 0,
  ]);
  bindings.push(
    readings[0].meterId, user.user_id, periodId, periodId,
    nowIso, nowIso, nowIso, nowIso, readingDate, user.user_id, periodId, nowIso
  );

  try {
    const result = await ctx.env.DB.prepare(sql).bind(...bindings).run();
    if (result?.meta?.changes !== readings.length) {
      return { ok: false, error: "water_batch_conflict_or_period_closed" };
    }
    return {
      ok: true,
      reporting_period_id: periodId,
      submitted_count: readings.length,
      submitted_at: nowIso,
    };
  } catch (error) {
    console.error("PR-10K.1 batch submission failed", error);
    return { ok: false, error: "water_batch_write_failed" };
  }
});

// =========================
// SUBMIT WATER READING
// =========================
Router.register("POST", "/api/submit-water-reading", async (ctx) => {

  const u = await Auth.requireUser(ctx);

  if (!u) {
    return { error: "unauthorized" };
  }

  const syncResult =
    await syncWaterReportingPeriodStatuses(
      ctx.env
    );

  if (syncResult.skipped) {
    return {
      ok: false,
      error: syncResult.reason,
    };
  }

  const body =
    await ctx.request
      .json()
      .catch(() => ({}));

  const meterId =
    Number(body.meter_id);

  const readingValue =
    Number(body.reading_value);

  if (
    !Number.isInteger(meterId) ||
    meterId <= 0 ||
    !Number.isInteger(
      readingValue
    ) ||
    readingValue < 0
  ) {
    return {
      error: "invalid_fields"
    };
  }

  const meter =
    await ctx.env.DB.prepare(`
      SELECT wm.*

      FROM water_meters wm

      WHERE wm.id = ?
        AND wm.active = 1

        AND EXISTS (
          SELECT 1
          FROM user_apartments ua
          WHERE ua.apartment_id =
            wm.apartment_id
            AND ua.user_id = ?
        )
    `)
      .bind(
        meterId,
        u.user_id
      )
      .first();

  if (!meter) {
    return {
      error: "meter_not_allowed"
    };
  }

  const nowIso =
    new Date().toISOString();

  const reportingPeriod =
    await ctx.env.DB.prepare(`
      SELECT
        id,
        period_year,
        period_month,
        status,
        collection_opens_at,
        collection_closes_at

      FROM water_reporting_periods

      WHERE status = 'open'
        AND datetime(?) >=
          datetime(collection_opens_at)
        AND datetime(?) <=
          datetime(collection_closes_at)

      ORDER BY
        period_year DESC,
        period_month DESC

      LIMIT 1
    `)
      .bind(
        nowIso,
        nowIso
      )
      .first();

  if (!reportingPeriod) {
    return {
      error:
        "water_collection_period_closed"
    };
  }

  const existingReading =
    await ctx.env.DB.prepare(`
      SELECT id

      FROM water_meter_readings

      WHERE meter_id = ?
        AND reporting_period_id = ?
        AND status = 'active'

      ORDER BY id DESC

      LIMIT 1
    `)
      .bind(
        meterId,
        reportingPeriod.id
      )
      .first();

  if (existingReading) {
    return {
      error:
        "reading_already_submitted_for_period"
    };
  }

  const dateParts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Riga",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(new Date(nowIso))
      .map(({ type, value }) => [type, value])
  );

  const readingDate =
    `${dateParts.year}-${dateParts.month}-${dateParts.day}`;

  await ctx.env.DB.prepare(`
    INSERT INTO water_meter_readings (
      meter_id,
      reading_value,
      reading_date,
      submitted_by,
      status,
      reporting_period_id,
      submitted_at
    )
    VALUES (
      ?,
      ?,
      ?,
      ?,
      'active',
      ?,
      ?
    )
  `)
    .bind(
      meterId,
      readingValue,
      readingDate,
      u.user_id,
      reportingPeriod.id,
      nowIso
    )
    .run();

  return {
    ok: true,
    reporting_period_id:
      reportingPeriod.id
  };
});

// =========================
// CORRECT WATER READING
// =========================
Router.register("POST", "/api/correct-water-reading", async (ctx) => {

  const u = await Auth.requireUser(ctx);

  if (!u) {
    return { error: "unauthorized" };
  }

  const syncResult =
    await syncWaterReportingPeriodStatuses(
      ctx.env
    );

  if (syncResult.skipped) {
    return {
      ok: false,
      error: syncResult.reason,
    };
  }

  const body =
    await ctx.request
      .json()
      .catch(() => ({}));

  const readingId =
    Number(body.reading_id);

  const newReadingValue =
    Number(body.reading_value);

  const correctionReason =
    String(
      body.reason || ""
    ).trim();

  if (
    !Number.isInteger(readingId) ||
    readingId <= 0
  ) {
    return {
      error: "invalid_reading_id"
    };
  }

  if (
    !Number.isInteger(
      newReadingValue
    ) ||
    newReadingValue < 0
  ) {
    return {
      error: "invalid_reading_value"
    };
  }

  if (!correctionReason) {
    return {
      error:
        "missing_correction_reason"
    };
  }

  const reading =
    await ctx.env.DB.prepare(`
      SELECT
        wmr.id,
        wmr.meter_id,
        wmr.reading_value,
        wmr.reading_date,
        wmr.status,
        wmr.reporting_period_id,
        wm.apartment_id

      FROM water_meter_readings wmr

      JOIN water_meters wm
        ON wm.id = wmr.meter_id

      WHERE wmr.id = ?

        AND EXISTS (
          SELECT 1
          FROM user_apartments ua
          WHERE ua.apartment_id =
            wm.apartment_id
            AND ua.user_id = ?
        )
    `)
      .bind(
        readingId,
        u.user_id
      )
      .first();

  if (!reading) {
    return {
      error: "reading_not_allowed"
    };
  }

  if (reading.status !== "active") {
    return {
      error: "reading_not_active"
    };
  }

  if (!reading.reporting_period_id) {
    return {
      error:
        "reading_period_not_assigned"
    };
  }

  const nowIso =
    new Date().toISOString();

  const reportingPeriod =
    await ctx.env.DB.prepare(`
      SELECT
        id,
        status,
        collection_opens_at,
        collection_closes_at

      FROM water_reporting_periods

      WHERE id = ?
    `)
      .bind(
        reading.reporting_period_id
      )
      .first();

  const correctionAllowed =
    reportingPeriod &&
    reportingPeriod.status === "open" &&
    new Date(nowIso) >=
      new Date(
        reportingPeriod.collection_opens_at
      ) &&
    new Date(nowIso) <=
      new Date(
        reportingPeriod.collection_closes_at
      );

  if (!correctionAllowed) {
    return {
      error:
        "water_collection_period_closed"
    };
  }

  const latestActiveReading =
    await ctx.env.DB.prepare(`
      SELECT id

      FROM water_meter_readings

      WHERE meter_id = ?
        AND reporting_period_id = ?
        AND status = 'active'

      ORDER BY id DESC

      LIMIT 1
    `)
      .bind(
        reading.meter_id,
        reading.reporting_period_id
      )
      .first();

  if (
    !latestActiveReading ||
    Number(
      latestActiveReading.id
    ) !== readingId
  ) {
    return {
      error:
        "only_latest_reading_can_be_corrected"
    };
  }

  if (
    Number(
      reading.reading_value
    ) === newReadingValue
  ) {
    return {
      error: "reading_value_unchanged"
    };
  }

  const insertResult =
    await ctx.env.DB.prepare(`
      INSERT INTO water_meter_readings (
        meter_id,
        reading_value,
        reading_date,
        submitted_by,
        status,
        reporting_period_id,
        submitted_at
      )
      VALUES (
        ?,
        ?,
        ?,
        ?,
        'active',
        ?,
        ?
      )
    `)
      .bind(
        reading.meter_id,
        newReadingValue,
        reading.reading_date,
        u.user_id,
        reading.reporting_period_id,
        nowIso
      )
      .run();

  const newReadingId =
    insertResult.meta.last_row_id;

  await ctx.env.DB.prepare(`
    UPDATE water_meter_readings

    SET
      status = 'superseded',
      superseded_by_reading_id = ?,
      correction_reason = ?,
      corrected_by = ?,
      corrected_at = CURRENT_TIMESTAMP

    WHERE id = ?
      AND status = 'active'
  `)
    .bind(
      newReadingId,
      correctionReason,
      u.user_id,
      readingId
    )
    .run();

  return {
    ok: true,
    old_reading_id:
      readingId,
    new_reading_id:
      newReadingId,
    reporting_period_id:
      reading.reporting_period_id
  };
});

// =========================
// ADMIN BACKUP MANAGEMENT
// Stage 2I-SR14B:
// Read-only backup status and run history.
// The application does not expose backup credentials or secrets.
// =========================

Router.register(
  "GET",
  "/api/admin/backup/status",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const environment =
      String(
        ctx.env?.MVX_ENVIRONMENT ||
        ""
      )
        .trim()
        .toLowerCase();

    const resourceNames =
      environment === "test"
        ? {
            main:
              "housing-test-db",
            pii:
              "housing-test-pii-db",
            r2:
              "mvx-water-meter-certificates-test",
          }
        : environment === "demo"
          ? {
              main:
                "housing-demo-db",
              pii:
                "housing-demo-pii-db",
              r2:
                "mvx-water-meter-certificates-demo",
            }
          : environment ===
              "production"
            ? {
                main:
                  "housing-db",
                pii:
                  "housing-pii-db",
                r2:
                  "mvx-water-meter-certificates",
              }
            : {
                main: null,
                pii: null,
                r2: null,
              };

    const [
      settings,
      lastRun,
      lastSuccessfulRun,
    ] =
      await Promise.all([
        getBackupSettings(
          ctx.env
        ),
        getLatestBackupRun(
          ctx.env
        ),
        getLatestBackupRun(
          ctx.env,
          {
            successfulOnly:
              true,
          }
        ),
      ]);

    const githubBackup =
      getGitHubBackupConfiguration(
        ctx.env
      );

    const cloudflareBackup =
      getCloudflareD1ReadConfiguration(
        ctx.env
      );

    const backupManagementEnabled =
      environment ===
        "production" &&
      githubBackup.ok;

    const effectiveSettings =
      backupManagementEnabled
        ? settings
        : {
            ...settings,
            automatic_enabled:
              false,
          };

    return {
      ok: true,

      environment,

      management_enabled:
        backupManagementEnabled,

      settings:
        effectiveSettings,

      last_run:
        lastRun,

      last_successful_run:
        lastSuccessfulRun,

      protection: {
        main_d1_time_travel: {
          enabled:
            cloudflareBackup
              .configured,
          database:
            resourceNames.main,
        },

        pii_d1_time_travel: {
          enabled:
            cloudflareBackup
              .configured,
          database:
            resourceNames.pii,
        },

        r2_bucket_lock: {
          enabled:
            environment ===
              "production"
              ? true
              : null,
          bucket:
            resourceNames.r2,
          retention_days:
            environment ===
              "production"
              ? 90
              : null,
          status:
            environment ===
              "production"
              ? "configured"
              : "not_verified",
        },

        offsite_backup: {
          enabled:
            githubBackup.ok,
          provider:
            githubBackup.ok
              ? "MEGA"
              : null,
          destination:
            githubBackup.ok
              ? "/MVX-Backups"
              : null,
          schedule:
            backupManagementEnabled
              ? "weekly"
              : null,
          schedule_utc:
            backupManagementEnabled
              ? "Sunday 03:30"
              : null,
        },
      },
    };
  }
);

Router.register(
  "GET",
  "/api/admin/backup/runs",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const rawLimit =
      ctx.url.searchParams.get(
        "limit"
      );

    const limit =
      rawLimit === null
        ? BACKUP_RUNS_DEFAULT_LIMIT
        : normalizeIntegerInRange(
            rawLimit,
            {
              min: 1,
              max:
                BACKUP_RUNS_MAX_LIMIT,
              fallback: null,
            }
          );

    if (limit === null) {
      return {
        error:
          "invalid_backup_runs_limit"
      };
    }

    return {
      ok: true,
      limit,
      runs:
        await getBackupRuns(
          ctx.env,
          limit
        ),
    };
  }
);


Router.register(
  "POST",
  "/api/admin/backup/settings",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const environment =
      String(
        ctx.env
          ?.MVX_ENVIRONMENT ||
        ""
      )
        .trim()
        .toLowerCase();

    if (
      environment !==
        "production"
    ) {
      return {
        error:
          "backup_management_unavailable"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    if (
      typeof body
        .automatic_enabled !==
      "boolean"
    ) {
      return {
        error:
          "invalid_automatic_enabled"
      };
    }

    await ensureBackupStatusTables(
      ctx.env
    );

    const automaticEnabled =
      body.automatic_enabled
        ? 1
        : 0;

    const nowIso =
      new Date()
        .toISOString();

    await ctx.env.DB.prepare(`
      UPDATE backup_settings
      SET
        automatic_enabled = ?,
        updated_by = ?,
        updated_at = ?
      WHERE id = ?
    `)
      .bind(
        automaticEnabled,
        admin.user_id,
        nowIso,
        BACKUP_SETTINGS_ID
      )
      .run();

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.backup_settings_update",
        targetType:
          "backup_settings",
        targetId:
          String(
            BACKUP_SETTINGS_ID
          ),
        details: {
          automatic_enabled:
            Boolean(
              body
                .automatic_enabled
            ),
        },
      }
    );

    return {
      ok: true,
      settings:
        await getBackupSettings(
          ctx.env
        ),
    };
  }
);


Router.register(
  "POST",
  "/api/admin/backup/create",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const environment =
      String(
        ctx.env
          ?.MVX_ENVIRONMENT ||
        ""
      )
        .trim()
        .toLowerCase();

    if (
      environment !==
        "production"
    ) {
      return {
        error:
          "backup_management_unavailable"
      };
    }

    await ensureBackupStatusTables(
      ctx.env
    );

    const github =
      getGitHubBackupConfiguration(
        ctx.env
      );

    if (!github.ok) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.backup_create",
          targetType:
            "backup_run",
          result:
            "failure",
          details: {
            failure_type:
              "github_not_configured",
          },
        }
      );

      return {
        error:
          github.error
      };
    }

    // Protect against double-clicks or two administrators starting
    // overlapping manual backups. A stale run older than 2 hours
    // does not block a new request.
    const activeRun =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          status,
          created_at
        FROM backup_runs
        WHERE status IN (
          'requested',
          'running'
        )
          AND datetime(created_at) >=
            datetime(
              'now',
              '-2 hours'
            )
        ORDER BY
          datetime(created_at) DESC,
          id DESC
        LIMIT 1
      `)
        .first();

    if (activeRun) {
      return {
        error:
          "backup_already_in_progress",
        backup_run_id:
          Number(activeRun.id),
        status:
          activeRun.status,
      };
    }

    const nowIso =
      new Date()
        .toISOString();

    const insertResult =
      await ctx.env.DB.prepare(`
        INSERT INTO backup_runs (
          trigger_type,
          status,
          requested_by,
          created_at,
          updated_at
        )
        VALUES (
          'manual',
          'requested',
          ?,
          ?,
          ?
        )
      `)
        .bind(
          admin.user_id,
          nowIso,
          nowIso
        )
        .run();

    const backupRunId =
      Number(
        insertResult?.meta
          ?.last_row_id
      );

    if (
      !Number.isInteger(
        backupRunId
      ) ||
      backupRunId <= 0
    ) {
      throw new Error(
        "backup_run_insert_failed"
      );
    }

    const dispatchUrl =
      `https://api.github.com/repos/${encodeURIComponent(
        github.owner
      )}/${encodeURIComponent(
        github.repo
      )}/actions/workflows/${encodeURIComponent(
        github.workflow
      )}/dispatches`;

    let dispatchResponse;

    try {
      dispatchResponse =
        await fetch(
          dispatchUrl,
          {
            method: "POST",
            headers: {
              "Accept":
                "application/vnd.github+json",
              "Authorization":
                `Bearer ${github.token}`,
              "Content-Type":
                "application/json",
              "X-GitHub-Api-Version":
                "2022-11-28",
              "User-Agent":
                "MVX-Housing-System",
            },
            body:
              JSON.stringify({
                ref: "main",
                inputs: {
                  backup_run_id:
                    String(
                      backupRunId
                    ),
                  trigger_type:
                    "manual",
                },
              }),
          }
        );
    } catch (error) {
      await ctx.env.DB.prepare(`
        UPDATE backup_runs
        SET
          status = 'failed',
          completed_at = ?,
          failure_code =
            'GITHUB_DISPATCH_ERROR',
          updated_at = ?
        WHERE id = ?
          AND status = 'requested'
      `)
        .bind(
          nowIso,
          nowIso,
          backupRunId
        )
        .run();

      App.logError(
        "backup_dispatch_error",
        error,
        {
          backup_run_id:
            backupRunId,
        }
      );

      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.backup_create",
          targetType:
            "backup_run",
          targetId:
            String(
              backupRunId
            ),
          result:
            "failure",
          details: {
            failure_type:
              "dispatch_error",
          },
        }
      );

      return {
        error:
          "backup_dispatch_failed",
        backup_run:
          await getBackupRunById(
            ctx.env,
            backupRunId
          ),
      };
    }

    if (!dispatchResponse.ok) {
      const completedAt =
        new Date()
          .toISOString();

      await ctx.env.DB.prepare(`
        UPDATE backup_runs
        SET
          status = 'failed',
          completed_at = ?,
          failure_code =
            'GITHUB_DISPATCH_FAILED',
          updated_at = ?
        WHERE id = ?
          AND status = 'requested'
      `)
        .bind(
          completedAt,
          completedAt,
          backupRunId
        )
        .run();

      App.logError(
        "backup_dispatch_rejected",
        new Error(
          "github_dispatch_rejected"
        ),
        {
          backup_run_id:
            backupRunId,
          github_status:
            Number(
              dispatchResponse.status
            ),
        }
      );

      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.backup_create",
          targetType:
            "backup_run",
          targetId:
            String(
              backupRunId
            ),
          result:
            "failure",
          details: {
            failure_type:
              "dispatch_rejected",
            github_status:
              Number(
                dispatchResponse.status
              ),
          },
        }
      );

      return {
        error:
          "backup_dispatch_failed",
        backup_run:
          await getBackupRunById(
            ctx.env,
            backupRunId
          ),
      };
    }

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.backup_create",
        targetType:
          "backup_run",
        targetId:
          String(
            backupRunId
          ),
        details: {
          trigger_type:
            "manual",
          dispatch_accepted:
            true,
        },
      }
    );

    return {
      ok: true,
      dispatch_accepted:
        true,
      backup_run:
        await getBackupRunById(
          ctx.env,
          backupRunId
        ),
    };
  }
);



// =========================
// TEST ENVIRONMENT RESET
// PR-3G:
//
// This endpoint NEVER performs the reset itself.
// It is available only in MVX_ENVIRONMENT=test and only to an
// authenticated administrator. After exact confirmation and
// rate limiting, it dispatches the protected GitHub workflow.
//
// The workflow performs the destructive operation against the
// hard-coded TEST resources through scripts/reset-test.sh.
// =========================

Router.register(
  "POST",
  "/api/admin/test-environment/reset",
  async (ctx) => {
    const environment =
      String(
        ctx.env
          ?.MVX_ENVIRONMENT ||
        ""
      )
        .trim()
        .toLowerCase();

    if (environment !== "test") {
      return {
        error: "forbidden"
      };
    }

    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const confirmation =
      String(
        body?.confirmation ||
        ""
      ).trim();

    if (
      confirmation !==
        TEST_ENVIRONMENT_RESET_CONFIRMATION
    ) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.test_environment_reset",
          targetType:
            "test_environment",
          targetId:
            "test",
          result:
            "failure",
          details: {
            failure_type:
              "confirmation_incorrect",
          },
        }
      );

      return {
        error:
          "test_environment_reset_confirmation_incorrect",
        required_confirmation:
          TEST_ENVIRONMENT_RESET_CONFIRMATION,
      };
    }

    const resetLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-test-environment-reset",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_TEST_ENVIRONMENT_RESET_LIMIT,
      });

    if (!resetLimit.allowed) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.test_environment_reset",
          targetType:
            "test_environment",
          targetId:
            "test",
          result:
            "failure",
          details: {
            failure_type:
              "rate_limited",
          },
        }
      );

      return SecurityRateLimit.response(
        resetLimit
      );
    }

    const github =
      getGitHubTestResetConfiguration(
        ctx.env
      );

    if (!github.ok) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.test_environment_reset",
          targetType:
            "test_environment",
          targetId:
            "test",
          result:
            "failure",
          details: {
            failure_type:
              github.error,
          },
        }
      );

      return {
        error: github.error
      };
    }

    const dispatchUrl =
      `https://api.github.com/repos/${encodeURIComponent(
        github.owner
      )}/${encodeURIComponent(
        github.repo
      )}/actions/workflows/${encodeURIComponent(
        github.workflow
      )}/dispatches`;

    let dispatchResponse;

    try {
      dispatchResponse =
        await fetch(
          dispatchUrl,
          {
            method: "POST",
            headers: {
              "Accept":
                "application/vnd.github+json",
              "Authorization":
                `Bearer ${github.token}`,
              "Content-Type":
                "application/json",
              "X-GitHub-Api-Version":
                "2022-11-28",
              "User-Agent":
                "MVX-Housing-System",
            },
            body:
              JSON.stringify({
                ref: "main",
                inputs: {
                  confirmation:
                    TEST_ENVIRONMENT_RESET_CONFIRMATION,
                  requested_by_user_id:
                    String(
                      admin.user_id
                    ),
                },
              }),
          }
        );
    } catch (error) {
      App.logError(
        "test_environment_reset_dispatch_error",
        error,
        {
          requested_by_user_id:
            admin.user_id,
        }
      );

      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.test_environment_reset",
          targetType:
            "test_environment",
          targetId:
            "test",
          result:
            "failure",
          details: {
            failure_type:
              "dispatch_error",
          },
        }
      );

      return {
        error:
          "test_environment_reset_dispatch_failed"
      };
    }

    if (
      dispatchResponse.status !== 204
    ) {
      const githubStatus =
        Number(
          dispatchResponse.status
        );

      App.logError(
        "test_environment_reset_dispatch_rejected",
        new Error(
          "github_dispatch_rejected"
        ),
        {
          requested_by_user_id:
            admin.user_id,
          github_status:
            githubStatus,
        }
      );

      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.test_environment_reset",
          targetType:
            "test_environment",
          targetId:
            "test",
          result:
            "failure",
          details: {
            failure_type:
              "dispatch_rejected",
            github_status:
              githubStatus,
          },
        }
      );

      return {
        error:
          "test_environment_reset_dispatch_failed",
        github_status:
          githubStatus,
      };
    }

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.test_environment_reset",
        targetType:
          "test_environment",
        targetId:
          "test",
        details: {
          dispatch_accepted:
            true,
          workflow:
            github.workflow,
          ref:
            "main",
        },
      }
    );

    return {
      ok: true,
      dispatch_accepted: true,
      reset_environment:
        "test",
    };
  }
);


// =========================
// ADMIN RESTORE MANAGEMENT
// Stage 2I-SR14F-A / SR14F-B / SR14F-C / SR14F-D4 / SR14F-D5A / SR14F-D5B-1 / SR14F-D5B-2G / SR14F-D5B-2H / SR14F-D5B-2I:
// - read-only restore status and restore-point catalogue;
// - protected creation/cancellation of a short-lived restore request;
// - non-destructive preview / validation with D1 safety checkpoints;
// - final readiness gate;
// - short-lived one-time execution arming;
// - non-destructive execution-token verification dry-run;
// - read-only controlled rollback status from independent OPS_DB.
//
// IMPORTANT:
// SR14F-D5B-1 still does NOT execute any restore.
// No route below restores D1, imports MEGA data, overwrites R2,
// or changes backup contents.
// =========================
Router.register(
  "GET",
  "/api/admin/restore/status",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const rawLimit =
      ctx.url.searchParams.get(
        "limit"
      );

    const limit =
      rawLimit === null
        ? RESTORE_POINTS_DEFAULT_LIMIT
        : normalizeIntegerInRange(
            rawLimit,
            {
              min: 1,
              max:
                RESTORE_POINTS_MAX_LIMIT,
              fallback: null,
            }
          );

    if (limit === null) {
      return {
        error:
          "invalid_restore_points_limit"
      };
    }

    const cloudflare =
      getCloudflareD1ReadConfiguration(
        ctx.env
      );

    let mainTimeTravel;
    let piiTimeTravel;

    if (cloudflare.configured) {
      [
        mainTimeTravel,
        piiTimeTravel,
      ] =
        await Promise.all([
          getD1TimeTravelBookmark({
            accountId:
              cloudflare.account_id,
            databaseId:
              cloudflare.main_database_id,
            apiToken:
              cloudflare.api_token,
            databaseName:
              "housing-db",
          }),

          getD1TimeTravelBookmark({
            accountId:
              cloudflare.account_id,
            databaseId:
              cloudflare.pii_database_id,
            apiToken:
              cloudflare.api_token,
            databaseName:
              "housing-pii-db",
          }),
        ]);
    } else {
      const checkedAt =
        new Date()
          .toISOString();

      mainTimeTravel = {
        database:
          "housing-db",
        database_id:
          cloudflare
            .main_database_id,
        available: false,
        bookmark: null,
        checked_at:
          checkedAt,
        error:
          "time_travel_status_not_configured",
      };

      piiTimeTravel = {
        database:
          "housing-pii-db",
        database_id:
          cloudflare
            .pii_database_id,
        available: false,
        bookmark: null,
        checked_at:
          checkedAt,
        error:
          "time_travel_status_not_configured",
      };
    }

    const restorePoints =
      await getOffsiteRestorePoints(
        ctx.env,
        limit
      );

    const activeRequest =
      await getActiveRestoreRequest(
        ctx.env,
        admin.user_id
      );

    const latestValidation =
      activeRequest
        ? await getLatestRestoreValidation(
            ctx.env,
            activeRequest.id,
            admin.user_id
          )
        : null;

    const latestReadiness =
      activeRequest
        ? await getLatestRestoreReadiness(
            ctx.env,
            activeRequest.id,
            admin.user_id
          )
        : null;

    const activeExecutionArm =
      await getActiveRestoreExecutionArm(
        ctx.env,
        admin.user_id
      );

    const rollback =
      await getRestoreRollbackStatus(
        ctx.env
      );

    return {
      ok: true,

      mode:
        "read_only",

      destructive_operations_exposed:
        false,

      request_policy: {
        request_creation_enabled:
          true,
        request_cancellation_enabled:
          true,
        preview_validation_enabled:
          true,
        final_readiness_enabled:
          true,
        execution_arm_enabled:
          true,
        execution_dry_run_enabled:
          true,
        execution_dispatch_enabled:
          true,
        rollback_status_enabled:
          true,
        rollback_control_ui_enabled:
          true,
        rollback_dispatch_enabled:
          true,
        rollback_recovery_diagnostics_enabled:
          true,
        rollback_recovery_reconcile_enabled:
          true,
        rollback_recovery_release_uncertain_enabled:
          true,
        rollback_recovery_running_failed_diagnostics_enabled:
          true,
        rollback_recovery_github_run_correlation_enabled:
          true,
        rollback_recovery_action_eligibility_enabled:
          true,
        rollback_recovery_running_failed_reconcile_enabled:
          true,
        rollback_recovery_safe_control_reset_enabled:
          true,
        rollback_recovery_retry_authorization_enabled:
          true,
        rollback_recovery_retry_dispatch_enabled:
          true,
        rollback_recovery_mutation_enabled:
          true,
        rollback_execution_enabled:
          true,
        destructive_restore_enabled:
          false,
        restore_execution_enabled:
          false,
        ttl_minutes:
          RESTORE_REQUEST_TTL_MINUTES,
        execution_arm_ttl_minutes:
          RESTORE_EXECUTION_ARM_TTL_MINUTES,
        readiness_max_age_minutes:
          RESTORE_READINESS_MAX_AGE_MINUTES,
        supported_restore_types:
          Array.from(
            RESTORE_REQUEST_SUPPORTED_TYPES
          ),
        confirmation_phrase_template:
          `${RESTORE_REQUEST_CONFIRMATION_PREFIX} {backup_run_id}`,
      },

      active_request:
        activeRequest,

      latest_validation:
        latestValidation,

      latest_readiness:
        latestReadiness,

      active_execution_arm:
        activeExecutionArm,

      rollback,

      time_travel: {
        configured:
          cloudflare.configured,

        window_days:
          getConfiguredTimeTravelWindowDays(
            ctx.env
          ),

        main:
          mainTimeTravel,

        pii:
          piiTimeTravel,
      },

      offsite: {
        provider:
          "MEGA",

        destination:
          "/MVX-Backups",

        restore_points:
          restorePoints,

        restore_point_count:
          restorePoints.length,

        limit,
      },
    };
  }
);



// =========================
// ADMIN CREATE PROTECTED RESTORE REQUEST
// Stage 2I-SR14F-B
//
// This route ONLY creates a 15-minute intent record.
// It does not execute a restore.
// =========================
Router.register(
  "POST",
  "/api/admin/restore/request",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const requestLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-restore-request",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_RESTORE_REQUEST_LIMIT,
      });

    if (!requestLimit.allowed) {
      return SecurityRateLimit.response(
        requestLimit
      );
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const restoreType =
      String(
        body.restore_type || ""
      )
        .trim()
        .toLowerCase();

    const backupRunId =
      normalizePositiveInteger(
        body.backup_run_id
      );

    const currentPassword =
      String(
        body.current_password || ""
      );

    const confirmationPhrase =
      String(
        body.confirmation_phrase || ""
      ).trim();

    if (
      !RESTORE_REQUEST_SUPPORTED_TYPES
        .has(restoreType)
    ) {
      return {
        error:
          "restore_type_not_enabled"
      };
    }

    if (!backupRunId) {
      return {
        error:
          "invalid_backup_run_id"
      };
    }

    if (
      !currentPassword ||
      currentPassword.length > 1024
    ) {
      return {
        error:
          "current_password_required"
      };
    }

    const expectedConfirmationPhrase =
      getRestoreRequestConfirmationPhrase(
        backupRunId
      );

    if (
      confirmationPhrase !==
      expectedConfirmationPhrase
    ) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_request_create",
          targetType:
            "backup_run",
          targetId:
            String(
              backupRunId
            ),
          result:
            "failure",
          details: {
            failure_type:
              "confirmation_phrase_mismatch",
            restore_type:
              restoreType,
          },
        }
      );

      return {
        error:
          "restore_confirmation_phrase_incorrect",
        required_confirmation_phrase:
          expectedConfirmationPhrase,
      };
    }

    const passwordLimitKey =
      `user:${admin.user_id}`;

    const passwordLimitCheck =
      await SecurityRateLimit.check({
        env: ctx.env,
        scope:
          "admin-restore-password-failure",
        key:
          passwordLimitKey,
        windowSeconds:
          ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT
            .windowSeconds,
      });

    if (!passwordLimitCheck.allowed) {
      return SecurityRateLimit.response(
        passwordLimitCheck
      );
    }

    const user =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          password_hash,
          is_active
        FROM users
        WHERE id = ?
        LIMIT 1
      `)
        .bind(
          admin.user_id
        )
        .first();

    if (
      !user ||
      Number(user.is_active) !== 1
    ) {
      return {
        error:
          "user_not_found_or_inactive"
      };
    }

    const passwordCheck =
      await verifyPassword(
        currentPassword,
        user.password_hash || ""
      );

    if (!passwordCheck.ok) {
      const failureResult =
        await SecurityRateLimit.recordFailure({
          env: ctx.env,
          scope:
            "admin-restore-password-failure",
          key:
            passwordLimitKey,
          ...ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT,
        });

      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_request_create",
          targetType:
            "backup_run",
          targetId:
            String(
              backupRunId
            ),
          result:
            "failure",
          details: {
            failure_type:
              "password_incorrect",
            restore_type:
              restoreType,
          },
        }
      );

      if (!failureResult.allowed) {
        return SecurityRateLimit.response(
          failureResult
        );
      }

      return {
        error:
          "current_password_incorrect"
      };
    }

    await SecurityRateLimit.clear({
      env: ctx.env,
      scope:
        "admin-restore-password-failure",
      key:
        passwordLimitKey,
    });

    const restorePoint =
      await getVerifiedOffsiteRestorePoint(
        ctx.env,
        backupRunId
      );

    if (!restorePoint.ok) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_request_create",
          targetType:
            "backup_run",
          targetId:
            String(
              backupRunId
            ),
          result:
            "failure",
          details: {
            failure_type:
              restorePoint.error,
            restore_type:
              restoreType,
          },
        }
      );

      return {
        error:
          restorePoint.error
      };
    }

    await ensureRestoreRequestSchema(
      ctx.env
    );

    await expireRestoreRequests(
      ctx.env,
      admin.user_id
    );

    const activeRequest =
      await getActiveRestoreRequest(
        ctx.env,
        admin.user_id
      );

    if (activeRequest) {
      return {
        error:
          "restore_request_already_active",
        active_request:
          activeRequest,
      };
    }

    const now =
      new Date();

    const confirmedAt =
      now.toISOString();

    const expiresAt =
      new Date(
        now.getTime() +
        RESTORE_REQUEST_TTL_MINUTES *
          60 *
          1000
      ).toISOString();

    let insertResult;

    try {
      insertResult =
        await ctx.env.DB.prepare(`
          INSERT INTO restore_requests (
            restore_type,
            status,
            requested_by,
            backup_run_id,
            target_timestamp,
            target_bookmark,
            archive_name,
            archive_sha256,
            confirmed_at,
            expires_at,
            created_at,
            updated_at
          )
          VALUES (
            ?,
            'pending',
            ?,
            ?,
            NULL,
            NULL,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?
          )
        `)
          .bind(
            restoreType,
            admin.user_id,
            backupRunId,
            restorePoint.point
              .archive_name,
            restorePoint.point
              .archive_sha256,
            confirmedAt,
            expiresAt,
            confirmedAt,
            confirmedAt
          )
          .run();
    } catch (error) {
      const concurrentRequest =
        await getActiveRestoreRequest(
          ctx.env,
          admin.user_id
        );

      if (concurrentRequest) {
        return {
          error:
            "restore_request_already_active",
          active_request:
            concurrentRequest,
        };
      }

      throw error;
    }

    const restoreRequestId =
      normalizePositiveInteger(
        insertResult?.meta
          ?.last_row_id
      );

    if (!restoreRequestId) {
      throw new Error(
        "restore_request_insert_failed"
      );
    }

    const createdRequest =
      await getActiveRestoreRequest(
        ctx.env,
        admin.user_id
      );

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.restore_request_create",
        targetType:
          "restore_request",
        targetId:
          String(
            restoreRequestId
          ),
        details: {
          restore_type:
            restoreType,
          backup_run_id:
            backupRunId,
          ttl_minutes:
            RESTORE_REQUEST_TTL_MINUTES,
          restore_execution_enabled:
            false,
        },
      }
    );

    return {
      ok: true,
      restore_execution_started:
        false,
      restore_execution_enabled:
        false,
      request:
        createdRequest,
    };
  }
);

// =========================
// ADMIN RESTORE PREVIEW / VALIDATION
// Stage 2I-SR14F-C
//
// This route performs preflight checks only.
// It does NOT execute a restore.
//
// For the currently enabled offsite_backup flow:
// - the backup_run metadata must still match the protected request;
// - Main and PII D1 Time Travel must both be readable;
// - current D1 bookmarks are captured only as safety checkpoints.
// =========================
Router.register(
  "POST",
  "/api/admin/restore/validate",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const validateLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-restore-validate",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_RESTORE_VALIDATE_LIMIT,
      });

    if (!validateLimit.allowed) {
      return SecurityRateLimit.response(
        validateLimit
      );
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const restoreRequestId =
      normalizePositiveInteger(
        body.restore_request_id
      );

    if (!restoreRequestId) {
      return {
        error:
          "invalid_restore_request_id"
      };
    }

    await ensureRestoreRequestSchema(
      ctx.env
    );

    await ensureRestoreValidationSchema(
      ctx.env
    );

    await expireRestoreRequests(
      ctx.env,
      admin.user_id
    );

    const restoreRequest =
      await getRestoreRequestById(
        ctx.env,
        restoreRequestId,
        admin.user_id
      );

    if (
      !restoreRequest ||
      restoreRequest.status !==
        "pending"
    ) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_validate",
          targetType:
            "restore_request",
          targetId:
            String(
              restoreRequestId
            ),
          result:
            "failure",
          details: {
            failure_type:
              "request_not_active",
            restore_execution_enabled:
              false,
          },
        }
      );

      return {
        error:
          "restore_request_not_active"
      };
    }

    if (
      restoreRequest.restore_type !==
        "offsite_backup"
    ) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_validate",
          targetType:
            "restore_request",
          targetId:
            String(
              restoreRequestId
            ),
          result:
            "failure",
          details: {
            failure_type:
              "restore_type_not_enabled",
            restore_type:
              restoreRequest
                .restore_type,
            restore_execution_enabled:
              false,
          },
        }
      );

      return {
        error:
          "restore_type_not_enabled"
      };
    }

    const verifiedPoint =
      await getVerifiedOffsiteRestorePoint(
        ctx.env,
        restoreRequest.backup_run_id
      );

    let offsiteReady = false;
    let offsiteError = null;
    let targetTimestamp = null;

    if (verifiedPoint.ok) {
      const point =
        verifiedPoint.point;

      const metadataMatches =
        point.archive_name ===
          String(
            restoreRequest
              .archive_name || ""
          ) &&
        point.archive_sha256 ===
          String(
            restoreRequest
              .archive_sha256 || ""
          );

      if (metadataMatches) {
        offsiteReady = true;
        targetTimestamp =
          point.completed_at ||
          point.created_at ||
          null;
      } else {
        offsiteError =
          "restore_point_metadata_changed";
      }
    } else {
      offsiteError =
        verifiedPoint.error;
    }

    const safetyCheckpoints =
      await getRestoreTimeTravelSafetyCheckpoints(
        ctx.env
      );

    const mainReady =
      safetyCheckpoints
        .main?.available ===
      true;

    const piiReady =
      safetyCheckpoints
        .pii?.available ===
      true;

    const failureCode =
      getRestoreValidationFailureCode({
        offsiteReady,
        mainReady,
        piiReady,
        offsiteError,
        timeTravelConfigured:
          safetyCheckpoints
            .configured,
      });

    const ready =
      !failureCode;

    const validatedAt =
      new Date().toISOString();

    const insertResult =
      await ctx.env.DB.prepare(`
        INSERT INTO restore_validations (
          restore_request_id,
          validation_status,
          main_ready,
          pii_ready,
          offsite_ready,
          target_timestamp,
          main_bookmark,
          pii_bookmark,
          failure_code,
          validated_by,
          validated_at,
          created_at
        )
        VALUES (
          ?,
          ?,
          ?,
          ?,
          ?,
          ?,
          ?,
          ?,
          ?,
          ?,
          ?,
          ?
        )
      `)
        .bind(
          restoreRequestId,
          ready
            ? "ready"
            : "blocked",
          mainReady ? 1 : 0,
          piiReady ? 1 : 0,
          offsiteReady ? 1 : 0,
          targetTimestamp,
          safetyCheckpoints
            .main?.bookmark ||
            null,
          safetyCheckpoints
            .pii?.bookmark ||
            null,
          failureCode,
          admin.user_id,
          validatedAt,
          validatedAt
        )
        .run();

    const validationId =
      normalizePositiveInteger(
        insertResult?.meta
          ?.last_row_id
      );

    if (!validationId) {
      throw new Error(
        "restore_validation_insert_failed"
      );
    }

    const validation =
      await getLatestRestoreValidation(
        ctx.env,
        restoreRequestId,
        admin.user_id
      );

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.restore_validate",
        targetType:
          "restore_request",
        targetId:
          String(
            restoreRequestId
          ),
        result:
          ready
            ? "success"
            : "blocked",
        details: {
          restore_type:
            restoreRequest
              .restore_type,
          backup_run_id:
            restoreRequest
              .backup_run_id,
          main_ready:
            mainReady,
          pii_ready:
            piiReady,
          offsite_ready:
            offsiteReady,
          validation_status:
            ready
              ? "ready"
              : "blocked",
          failure_type:
            failureCode,
          restore_execution_enabled:
            false,
        },
      }
    );

    return {
      ok: true,

      mode:
        "preview_validation",

      ready_for_execution:
        ready,

      restore_execution_started:
        false,

      restore_execution_enabled:
        false,

      request:
        restoreRequest,

      validation,

      preview: {
        restore_type:
          restoreRequest
            .restore_type,

        backup_run_id:
          restoreRequest
            .backup_run_id,

        target_timestamp:
          targetTimestamp,

        archive_name:
          restoreRequest
            .archive_name,

        checks: {
          protected_request_active:
            true,

          offsite_backup_metadata_verified:
            offsiteReady,

          main_d1_time_travel_available:
            mainReady,

          pii_d1_time_travel_available:
            piiReady,
        },

        safety_checkpoints: {
          role:
            "pre_restore_current_state",

          main: {
            available:
              mainReady,
            checked_at:
              safetyCheckpoints
                .main
                ?.checked_at ||
              null,
          },

          pii: {
            available:
              piiReady,
            checked_at:
              safetyCheckpoints
                .pii
                ?.checked_at ||
              null,
          },
        },

        limitations: {
          live_mega_archive_fetch_performed:
            false,

          destructive_restore_performed:
            false,
        },
      },
    };
  }
);



// =========================
// ADMIN FINAL RESTORE READINESS
// Stage 2I-SR14F-D4
//
// Final readiness is a non-destructive gate. It requires a live protected
// request, a READY preview validation, a fully verified SR14F-D3 offsite
// check, and fresh Main/PII Time Travel safety checkpoints.
//
// This endpoint only records readiness. It NEVER executes a restore.
// =========================
Router.register(
  "POST",
  "/api/admin/restore/readiness",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const readinessLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-restore-readiness",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_RESTORE_READINESS_LIMIT,
      });

    if (!readinessLimit.allowed) {
      return SecurityRateLimit.response(
        readinessLimit
      );
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const restoreRequestId =
      normalizePositiveInteger(
        body.restore_request_id
      );

    if (!restoreRequestId) {
      return {
        error:
          "invalid_restore_request_id"
      };
    }

    await ensureRestoreRequestSchema(
      ctx.env
    );

    await ensureRestoreValidationSchema(
      ctx.env
    );

    await expireRestoreRequests(
      ctx.env,
      admin.user_id
    );

    const restoreRequest =
      await getRestoreRequestById(
        ctx.env,
        restoreRequestId,
        admin.user_id
      );

    const requestActive =
      Boolean(
        restoreRequest &&
        restoreRequest.status ===
          "pending"
      );

    if (!requestActive) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_readiness",
          targetType:
            "restore_request",
          targetId:
            String(restoreRequestId),
          result:
            "failure",
          details: {
            failure_type:
              "restore_request_not_active",
            restore_execution_enabled:
              false,
          },
        }
      );

      return {
        error:
          "restore_request_not_active"
      };
    }

    if (
      restoreRequest.restore_type !==
        "offsite_backup"
    ) {
      return {
        error:
          "restore_type_not_enabled"
      };
    }

    const validation =
      await getLatestRestoreValidation(
        ctx.env,
        restoreRequestId,
        admin.user_id
      );

    const previewReady =
      Boolean(
        validation &&
        validation.validation_status ===
          "ready" &&
        validation.main_ready === true &&
        validation.pii_ready === true &&
        validation.offsite_ready === true
      );

    const offsiteCheck =
      await getLatestCompletedOffsiteCheck(
        ctx.env,
        restoreRequestId,
        admin.user_id
      );

    const metadataMatches =
      Boolean(
        offsiteCheck &&
        offsiteCheck.archive_name ===
          restoreRequest.archive_name &&
        String(
          offsiteCheck.expected_sha256 || ""
        ) ===
          String(
            restoreRequest.archive_sha256 || ""
          ) &&
        String(
          offsiteCheck.actual_sha256 || ""
        ) ===
          String(
            restoreRequest.archive_sha256 || ""
          )
      );

    const offsitePresent =
      Boolean(
        metadataMatches &&
        offsiteCheck.status === "present"
      );

    const sha256Verified =
      Boolean(
        metadataMatches &&
        Number(
          offsiteCheck.sha256_verified
        ) === 1
      );

    const decryptionVerified =
      Boolean(
        metadataMatches &&
        Number(
          offsiteCheck.decryption_verified
        ) === 1
      );

    const archiveStructureVerified =
      Boolean(
        metadataMatches &&
        Number(
          offsiteCheck.archive_structure_verified
        ) === 1
      );

    const internalChecksumsVerified =
      Boolean(
        metadataMatches &&
        Number(
          offsiteCheck.internal_checksums_verified
        ) === 1
      );

    const mainSqlIntegrity =
      metadataMatches
        ? offsiteCheck?.main_sql_integrity || null
        : null;

    const piiSqlIntegrity =
      metadataMatches
        ? offsiteCheck?.pii_sql_integrity || null
        : null;

    const safetyCheckpoints =
      await getRestoreTimeTravelSafetyCheckpoints(
        ctx.env
      );

    const mainCheckpointReady =
      safetyCheckpoints.main?.available ===
        true &&
      Boolean(
        safetyCheckpoints.main?.bookmark
      );

    const piiCheckpointReady =
      safetyCheckpoints.pii?.available ===
        true &&
      Boolean(
        safetyCheckpoints.pii?.bookmark
      );

    const failureCode =
      getRestoreReadinessFailureCode({
        requestActive,
        previewReady,
        offsitePresent,
        sha256Verified,
        decryptionVerified,
        archiveStructureVerified,
        internalChecksumsVerified,
        mainSqlIntegrity,
        piiSqlIntegrity,
        mainCheckpointReady,
        piiCheckpointReady,
      });

    const ready = !failureCode;
    const checkedAt =
      new Date().toISOString();

    const insertResult =
      await ctx.env.DB.prepare(`
        INSERT INTO restore_readiness (
          restore_request_id,
          validation_id,
          offsite_check_id,
          status,
          request_active,
          preview_ready,
          offsite_present,
          sha256_verified,
          decryption_verified,
          archive_structure_verified,
          internal_checksums_verified,
          main_sql_integrity,
          pii_sql_integrity,
          main_checkpoint_bookmark,
          pii_checkpoint_bookmark,
          failure_code,
          checked_by,
          checked_at,
          created_at
        )
        VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
      `)
        .bind(
          restoreRequestId,
          validation?.id || null,
          offsiteCheck?.id || null,
          ready ? "ready" : "blocked",
          requestActive ? 1 : 0,
          previewReady ? 1 : 0,
          offsitePresent ? 1 : 0,
          sha256Verified ? 1 : 0,
          decryptionVerified ? 1 : 0,
          archiveStructureVerified ? 1 : 0,
          internalChecksumsVerified ? 1 : 0,
          mainSqlIntegrity,
          piiSqlIntegrity,
          safetyCheckpoints.main?.bookmark || null,
          safetyCheckpoints.pii?.bookmark || null,
          failureCode,
          admin.user_id,
          checkedAt,
          checkedAt
        )
        .run();

    const readinessId =
      normalizePositiveInteger(
        insertResult?.meta?.last_row_id
      );

    if (!readinessId) {
      throw new Error(
        "restore_readiness_insert_failed"
      );
    }

    const readiness =
      await getLatestRestoreReadiness(
        ctx.env,
        restoreRequestId,
        admin.user_id
      );

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.restore_readiness",
        targetType:
          "restore_request",
        targetId:
          String(restoreRequestId),
        result:
          ready ? "success" : "blocked",
        details: {
          restore_type:
            restoreRequest.restore_type,
          backup_run_id:
            restoreRequest.backup_run_id,
          readiness_status:
            ready ? "ready" : "blocked",
          preview_ready:
            previewReady,
          offsite_present:
            offsitePresent,
          sha256_verified:
            sha256Verified,
          decryption_verified:
            decryptionVerified,
          archive_structure_verified:
            archiveStructureVerified,
          internal_checksums_verified:
            internalChecksumsVerified,
          main_sql_integrity:
            mainSqlIntegrity,
          pii_sql_integrity:
            piiSqlIntegrity,
          main_checkpoint_ready:
            mainCheckpointReady,
          pii_checkpoint_ready:
            piiCheckpointReady,
          failure_type:
            failureCode,
          restore_execution_enabled:
            false,
        },
      }
    );

    return {
      ok: true,
      mode:
        "final_pre_restore_readiness",
      ready_for_execution:
        ready,
      restore_execution_started:
        false,
      restore_execution_enabled:
        false,
      request:
        restoreRequest,
      validation,
      readiness,
      checks: {
        protected_request_active:
          requestActive,
        preview_validation_ready:
          previewReady,
        offsite_archive_present:
          offsitePresent,
        sha256_verified:
          sha256Verified,
        decryption_verified:
          decryptionVerified,
        archive_structure_verified:
          archiveStructureVerified,
        internal_checksums_verified:
          internalChecksumsVerified,
        main_sql_integrity:
          mainSqlIntegrity,
        pii_sql_integrity:
          piiSqlIntegrity,
        main_time_travel_checkpoint_available:
          mainCheckpointReady,
        pii_time_travel_checkpoint_available:
          piiCheckpointReady,
      },
      limitations: {
        destructive_restore_performed:
          false,
        restore_execution_endpoint_exposed:
          false,
      },
    };
  }
);


// =========================
// ADMIN ARM RESTORE EXECUTION
// Stage 2I-SR14F-D5A
//
// This endpoint creates a five-minute one-time execution credential only.
// It requires:
// - administrator authorization;
// - a still-active protected restore request;
// - the latest restore readiness to be READY and fresh;
// - current-password re-verification;
// - an exact confirmation phrase.
//
// The raw execution token is returned once. Only its SHA-256 digest is
// persisted. D5A still exposes NO destructive restore endpoint.
// =========================
Router.register(
  "POST",
  "/api/admin/restore/arm",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const armLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-restore-arm",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_RESTORE_ARM_LIMIT,
      });

    if (!armLimit.allowed) {
      return SecurityRateLimit.response(
        armLimit
      );
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const restoreRequestId =
      normalizePositiveInteger(
        body.restore_request_id
      );

    const currentPassword =
      typeof body.current_password ===
        "string"
        ? body.current_password
        : "";

    const confirmationPhrase =
      typeof body.confirmation_phrase ===
        "string"
        ? body.confirmation_phrase
        : "";

    if (!restoreRequestId) {
      return {
        error:
          "invalid_restore_request_id"
      };
    }

    if (
      !currentPassword ||
      currentPassword.length > 1024
    ) {
      return {
        error:
          "current_password_required"
      };
    }

    const expectedConfirmationPhrase =
      getRestoreExecutionArmConfirmationPhrase(
        restoreRequestId
      );

    if (
      confirmationPhrase !==
        expectedConfirmationPhrase
    ) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_execution_arm",
          targetType:
            "restore_request",
          targetId:
            String(
              restoreRequestId
            ),
          result:
            "failure",
          details: {
            failure_type:
              "confirmation_phrase_mismatch",
            restore_execution_enabled:
              false,
          },
        }
      );

      return {
        error:
          "restore_execution_arm_confirmation_incorrect",
        required_confirmation_phrase:
          expectedConfirmationPhrase,
      };
    }

    await ensureRestoreRequestSchema(
      ctx.env
    );

    await expireRestoreRequests(
      ctx.env,
      admin.user_id
    );

    await expireRestoreExecutionArms(
      ctx.env,
      admin.user_id
    );

    const restoreRequest =
      await getRestoreRequestById(
        ctx.env,
        restoreRequestId,
        admin.user_id
      );

    if (
      !restoreRequest ||
      restoreRequest.status !==
        "pending"
    ) {
      return {
        error:
          "restore_request_not_active"
      };
    }

    if (
      restoreRequest.restore_type !==
        "offsite_backup"
    ) {
      return {
        error:
          "restore_type_not_enabled"
      };
    }

    const readiness =
      await getLatestRestoreReadiness(
        ctx.env,
        restoreRequestId,
        admin.user_id
      );

    if (
      !readiness ||
      readiness.status !== "ready"
    ) {
      return {
        error:
          "restore_readiness_not_ready"
      };
    }

    if (
      !isRestoreReadinessFresh(
        readiness
      )
    ) {
      return {
        error:
          "restore_readiness_stale",
        max_age_minutes:
          RESTORE_READINESS_MAX_AGE_MINUTES,
      };
    }

    const readinessStillComplete =
      readiness.request_active === true &&
      readiness.preview_ready === true &&
      readiness.offsite_present === true &&
      readiness.sha256_verified === true &&
      readiness.decryption_verified === true &&
      readiness.archive_structure_verified === true &&
      readiness.internal_checksums_verified === true &&
      readiness.main_sql_integrity === "ok" &&
      readiness.pii_sql_integrity === "ok" &&
      Boolean(
        readiness.main_checkpoint_bookmark
      ) &&
      Boolean(
        readiness.pii_checkpoint_bookmark
      ) &&
      !readiness.failure_code;

    if (!readinessStillComplete) {
      return {
        error:
          "restore_readiness_incomplete"
      };
    }

    const existingArm =
      await getActiveRestoreExecutionArm(
        ctx.env,
        admin.user_id
      );

    if (existingArm) {
      return {
        error:
          "restore_execution_arm_already_active",
        active_execution_arm:
          existingArm,
      };
    }

    const passwordLimitKey =
      `user:${admin.user_id}`;

    const passwordLimitCheck =
      await SecurityRateLimit.check({
        env: ctx.env,
        scope:
          "admin-restore-password-failure",
        key:
          passwordLimitKey,
        windowSeconds:
          ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT
            .windowSeconds,
      });

    if (!passwordLimitCheck.allowed) {
      return SecurityRateLimit.response(
        passwordLimitCheck
      );
    }

    const user =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          password_hash,
          is_active
        FROM users
        WHERE id = ?
        LIMIT 1
      `)
        .bind(
          admin.user_id
        )
        .first();

    if (
      !user ||
      Number(user.is_active) !== 1
    ) {
      return {
        error:
          "user_not_found_or_inactive"
      };
    }

    const passwordCheck =
      await verifyPassword(
        currentPassword,
        user.password_hash || ""
      );

    if (!passwordCheck.ok) {
      const failureResult =
        await SecurityRateLimit.recordFailure({
          env: ctx.env,
          scope:
            "admin-restore-password-failure",
          key:
            passwordLimitKey,
          ...ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT,
        });

      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_execution_arm",
          targetType:
            "restore_request",
          targetId:
            String(
              restoreRequestId
            ),
          result:
            "failure",
          details: {
            failure_type:
              "password_incorrect",
            readiness_id:
              readiness.id,
            restore_execution_enabled:
              false,
          },
        }
      );

      if (!failureResult.allowed) {
        return SecurityRateLimit.response(
          failureResult
        );
      }

      return {
        error:
          "current_password_incorrect"
      };
    }

    await SecurityRateLimit.clear({
      env: ctx.env,
      scope:
        "admin-restore-password-failure",
      key:
        passwordLimitKey,
    });

    const executionToken =
      generateRestoreExecutionToken();

    const executionTokenHash =
      await sha256Hex(
        executionToken
      );

    const now =
      new Date();

    const armedAt =
      now.toISOString();

    const expiresAt =
      new Date(
        now.getTime() +
        RESTORE_EXECUTION_ARM_TTL_MINUTES *
          60 *
          1000
      ).toISOString();

    let insertResult;

    try {
      insertResult =
        await ctx.env.DB.prepare(`
          INSERT INTO restore_execution_arms (
            restore_request_id,
            readiness_id,
            status,
            execution_token_hash,
            armed_by,
            armed_at,
            expires_at,
            created_at,
            updated_at
          )
          VALUES (
            ?, ?, 'armed', ?, ?, ?, ?, ?, ?
          )
        `)
          .bind(
            restoreRequestId,
            readiness.id,
            executionTokenHash,
            admin.user_id,
            armedAt,
            expiresAt,
            armedAt,
            armedAt
          )
          .run();
    } catch (error) {
      const concurrentArm =
        await getActiveRestoreExecutionArm(
          ctx.env,
          admin.user_id
        );

      if (concurrentArm) {
        return {
          error:
            "restore_execution_arm_already_active",
          active_execution_arm:
            concurrentArm,
        };
      }

      throw error;
    }

    const armId =
      normalizePositiveInteger(
        insertResult?.meta?.last_row_id
      );

    if (!armId) {
      throw new Error(
        "restore_execution_arm_insert_failed"
      );
    }

    const arm =
      await getActiveRestoreExecutionArm(
        ctx.env,
        admin.user_id
      );

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.restore_execution_arm",
        targetType:
          "restore_execution_arm",
        targetId:
          String(armId),
        result:
          "success",
        details: {
          restore_request_id:
            restoreRequestId,
          readiness_id:
            readiness.id,
          ttl_minutes:
            RESTORE_EXECUTION_ARM_TTL_MINUTES,
          raw_execution_token_stored:
            false,
          restore_execution_enabled:
            false,
        },
      }
    );

    return {
      ok: true,
      mode:
        "restore_execution_armed",
      execution_arm:
        arm,
      execution_token:
        executionToken,
      execution_token_returned_once:
        true,
      token_storage:
        "sha256_only",
      restore_execution_started:
        false,
      restore_execution_enabled:
        false,
      destructive_operations_exposed:
        false,
      warning:
        "Keep the execution token private. It expires in 5 minutes and is intended only for a later protected restore-execution phase.",
    };
  }
);


// =========================
// ADMIN RESTORE EXECUTION DRY RUN
// Stage 2I-SR14F-D5B-1
//
// Verifies the final execution barrier without consuming the arm and
// without starting any restore. The supplied raw token is hashed in memory
// and compared with the SHA-256 digest stored in D1. The raw token is never
// persisted, returned, or included in audit details.
// =========================
Router.register(
  "POST",
  "/api/admin/restore/execution-dry-run",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const dryRunLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-restore-execution-dry-run",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_RESTORE_EXECUTION_DRY_RUN_LIMIT,
      });

    if (!dryRunLimit.allowed) {
      return SecurityRateLimit.response(
        dryRunLimit
      );
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const restoreRequestId =
      normalizePositiveInteger(
        body.restore_request_id
      );

    const armId =
      normalizePositiveInteger(
        body.arm_id
      );

    const executionToken =
      typeof body.execution_token ===
        "string"
        ? body.execution_token
        : "";

    if (!restoreRequestId) {
      return {
        error:
          "invalid_restore_request_id",
        execution_allowed:
          false,
      };
    }

    if (!armId) {
      return {
        error:
          "invalid_restore_execution_arm_id",
        execution_allowed:
          false,
      };
    }

    // A generated token is 32 random bytes encoded as base64url.
    // Keep the validation deliberately narrow and never echo the value.
    if (
      executionToken.length < 40 ||
      executionToken.length > 64 ||
      !/^[A-Za-z0-9_-]+$/.test(
        executionToken
      )
    ) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_execution_dry_run",
          targetType:
            "restore_execution_arm",
          targetId:
            String(armId),
          result:
            "failure",
          details: {
            restore_request_id:
              restoreRequestId,
            failure_type:
              "execution_token_invalid_format",
            execution_allowed:
              false,
            token_logged:
              false,
            restore_execution_enabled:
              false,
          },
        }
      );

      return {
        error:
          "execution_token_invalid",
        execution_allowed:
          false,
        restore_execution_started:
          false,
        restore_execution_enabled:
          false,
        destructive_operations_exposed:
          false,
      };
    }

    await ensureRestoreRequestSchema(
      ctx.env
    );

    await expireRestoreRequests(
      ctx.env,
      admin.user_id
    );

    await expireRestoreExecutionArms(
      ctx.env,
      admin.user_id
    );

    const restoreRequest =
      await getRestoreRequestById(
        ctx.env,
        restoreRequestId,
        admin.user_id
      );

    if (
      !restoreRequest ||
      restoreRequest.status !==
        "pending"
    ) {
      return {
        error:
          "restore_request_not_active",
        execution_allowed:
          false,
        restore_execution_started:
          false,
        restore_execution_enabled:
          false,
        destructive_operations_exposed:
          false,
      };
    }

    if (
      restoreRequest.restore_type !==
        "offsite_backup"
    ) {
      return {
        error:
          "restore_type_not_enabled",
        execution_allowed:
          false,
        restore_execution_started:
          false,
        restore_execution_enabled:
          false,
        destructive_operations_exposed:
          false,
      };
    }

    const arm =
      await getRestoreExecutionArmForDryRun(
        ctx.env,
        armId,
        admin.user_id
      );

    if (
      !arm ||
      arm.status !== "armed" ||
      Number(
        arm.restore_request_id
      ) !== restoreRequestId
    ) {
      return {
        error:
          "restore_execution_arm_not_active",
        execution_allowed:
          false,
        restore_execution_started:
          false,
        restore_execution_enabled:
          false,
        destructive_operations_exposed:
          false,
      };
    }

    const armExpiresAt =
      Date.parse(
        arm.expires_at
      );

    if (
      !Number.isFinite(
        armExpiresAt
      ) ||
      armExpiresAt <= Date.now()
    ) {
      await expireRestoreExecutionArms(
        ctx.env,
        admin.user_id
      );

      return {
        error:
          "restore_execution_arm_expired",
        execution_allowed:
          false,
        restore_execution_started:
          false,
        restore_execution_enabled:
          false,
        destructive_operations_exposed:
          false,
      };
    }

    const readiness =
      await getLatestRestoreReadiness(
        ctx.env,
        restoreRequestId,
        admin.user_id
      );

    if (
      !readiness ||
      Number(readiness.id) !==
        Number(arm.readiness_id) ||
      readiness.status !== "ready"
    ) {
      return {
        error:
          "restore_readiness_not_ready",
        execution_allowed:
          false,
        restore_execution_started:
          false,
        restore_execution_enabled:
          false,
        destructive_operations_exposed:
          false,
      };
    }

    if (
      !isRestoreReadinessFresh(
        readiness
      )
    ) {
      return {
        error:
          "restore_readiness_stale",
        max_age_minutes:
          RESTORE_READINESS_MAX_AGE_MINUTES,
        execution_allowed:
          false,
        restore_execution_started:
          false,
        restore_execution_enabled:
          false,
        destructive_operations_exposed:
          false,
      };
    }

    const readinessStillComplete =
      readiness.request_active === true &&
      readiness.preview_ready === true &&
      readiness.offsite_present === true &&
      readiness.sha256_verified === true &&
      readiness.decryption_verified === true &&
      readiness.archive_structure_verified === true &&
      readiness.internal_checksums_verified === true &&
      readiness.main_sql_integrity === "ok" &&
      readiness.pii_sql_integrity === "ok" &&
      Boolean(
        readiness.main_checkpoint_bookmark
      ) &&
      Boolean(
        readiness.pii_checkpoint_bookmark
      ) &&
      !readiness.failure_code;

    if (!readinessStillComplete) {
      return {
        error:
          "restore_readiness_incomplete",
        execution_allowed:
          false,
        restore_execution_started:
          false,
        restore_execution_enabled:
          false,
        destructive_operations_exposed:
          false,
      };
    }

    const suppliedTokenHash =
      await sha256Hex(
        executionToken
      );

    const tokenMatches =
      constantTimeEqualHex(
        suppliedTokenHash,
        arm.execution_token_hash
      );

    if (!tokenMatches) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_execution_dry_run",
          targetType:
            "restore_execution_arm",
          targetId:
            String(armId),
          result:
            "failure",
          details: {
            restore_request_id:
              restoreRequestId,
            readiness_id:
              readiness.id,
            failure_type:
              "execution_token_mismatch",
            execution_allowed:
              false,
            token_logged:
              false,
            arm_consumed:
              false,
            restore_execution_enabled:
              false,
          },
        }
      );

      return {
        error:
          "execution_token_incorrect",
        execution_allowed:
          false,
        arm_consumed:
          false,
        restore_execution_started:
          false,
        restore_execution_enabled:
          false,
        destructive_operations_exposed:
          false,
      };
    }

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.restore_execution_dry_run",
        targetType:
          "restore_execution_arm",
        targetId:
          String(armId),
        result:
          "success",
        details: {
          restore_request_id:
            restoreRequestId,
          readiness_id:
            readiness.id,
          execution_allowed:
            true,
          token_verified:
            true,
          token_logged:
            false,
          arm_consumed:
            false,
          restore_execution_enabled:
            false,
        },
      }
    );

    return {
      ok: true,
      mode:
        "restore_execution_dry_run",
      execution_allowed:
        true,
      token_verified:
        true,
      execution_arm: {
        id:
          Number(arm.id),
        restore_request_id:
          Number(
            arm.restore_request_id
          ),
        readiness_id:
          Number(
            arm.readiness_id
          ),
        status:
          arm.status,
        expires_at:
          arm.expires_at,
      },
      arm_consumed:
        false,
      restore_request_status:
        restoreRequest.status,
      readiness_status:
        readiness.status,
      restore_execution_started:
        false,
      restore_execution_enabled:
        false,
      destructive_operations_exposed:
        false,
      dry_run_only:
        true,
    };
  }
);


// =========================
// ADMIN DISPATCH RESTORE EXECUTION
// Stage 2I-SR14F-D5B-2B
//
// CONTROL-PLANE ONLY in this stage.
// Consumes the arm exactly once, creates restore_executions journal entry,
// and dispatches a dedicated GitHub workflow. The workflow used in D5B-2B
// still performs NO destructive restore.
// =========================
Router.register(
  "POST",
  "/api/admin/restore/execution/dispatch",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const dispatchLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-restore-execution-dispatch",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_RESTORE_EXECUTION_DISPATCH_LIMIT,
      });

    if (!dispatchLimit.allowed) {
      return SecurityRateLimit.response(
        dispatchLimit
      );
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const restoreRequestId =
      normalizePositiveInteger(
        body.restore_request_id
      );

    const armId =
      normalizePositiveInteger(
        body.arm_id
      );

    const currentPassword =
      typeof body.current_password ===
        "string"
        ? body.current_password
        : "";

    const executionToken =
      typeof body.execution_token ===
        "string"
        ? body.execution_token
        : "";

    const confirmationPhrase =
      typeof body.confirmation_phrase ===
        "string"
        ? body.confirmation_phrase
        : "";

    if (!restoreRequestId) {
      return {
        error:
          "invalid_restore_request_id"
      };
    }

    if (!armId) {
      return {
        error:
          "invalid_restore_execution_arm_id"
      };
    }

    if (
      !currentPassword ||
      currentPassword.length > 1024
    ) {
      return {
        error:
          "current_password_required"
      };
    }

    if (
      executionToken.length < 40 ||
      executionToken.length > 64 ||
      !/^[A-Za-z0-9_-]+$/.test(
        executionToken
      )
    ) {
      return {
        error:
          "execution_token_invalid"
      };
    }

    const expectedConfirmationPhrase =
      getRestoreExecutionDispatchConfirmationPhrase(
        restoreRequestId
      );

    if (
      confirmationPhrase !==
        expectedConfirmationPhrase
    ) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_execution_dispatch",
          targetType:
            "restore_execution_arm",
          targetId:
            String(armId),
          result:
            "failure",
          details: {
            restore_request_id:
              restoreRequestId,
            failure_type:
              "confirmation_phrase_mismatch",
            token_logged:
              false,
            destructive_restore_enabled:
              false,
          },
        }
      );

      return {
        error:
          "restore_execution_dispatch_confirmation_incorrect",
        required_confirmation_phrase:
          expectedConfirmationPhrase,
      };
    }

    const github =
      getGitHubRestoreExecutionConfiguration(
        ctx.env
      );

    if (!github.ok) {
      return {
        error:
          github.error
      };
    }

    await ensureRestoreRequestSchema(
      ctx.env
    );

    await expireRestoreRequests(
      ctx.env,
      admin.user_id
    );

    await expireRestoreExecutionArms(
      ctx.env,
      admin.user_id
    );

    const restoreRequest =
      await getRestoreRequestById(
        ctx.env,
        restoreRequestId,
        admin.user_id
      );

    if (
      !restoreRequest ||
      restoreRequest.status !==
        "pending"
    ) {
      return {
        error:
          "restore_request_not_active"
      };
    }

    if (
      restoreRequest.restore_type !==
        "offsite_backup"
    ) {
      return {
        error:
          "restore_type_not_enabled"
      };
    }

    const arm =
      await getRestoreExecutionArmForDryRun(
        ctx.env,
        armId,
        admin.user_id
      );

    if (
      !arm ||
      arm.status !== "armed" ||
      Number(
        arm.restore_request_id
      ) !== restoreRequestId
    ) {
      return {
        error:
          "restore_execution_arm_not_active"
      };
    }

    const readiness =
      await getLatestRestoreReadiness(
        ctx.env,
        restoreRequestId,
        admin.user_id
      );

    if (
      !readiness ||
      Number(readiness.id) !==
        Number(arm.readiness_id) ||
      readiness.status !== "ready"
    ) {
      return {
        error:
          "restore_readiness_not_ready"
      };
    }

    if (
      !isRestoreReadinessFresh(
        readiness
      )
    ) {
      return {
        error:
          "restore_readiness_stale",
        max_age_minutes:
          RESTORE_READINESS_MAX_AGE_MINUTES,
      };
    }

    const readinessStillComplete =
      readiness.request_active === true &&
      readiness.preview_ready === true &&
      readiness.offsite_present === true &&
      readiness.sha256_verified === true &&
      readiness.decryption_verified === true &&
      readiness.archive_structure_verified === true &&
      readiness.internal_checksums_verified === true &&
      readiness.main_sql_integrity === "ok" &&
      readiness.pii_sql_integrity === "ok" &&
      Boolean(
        readiness.main_checkpoint_bookmark
      ) &&
      Boolean(
        readiness.pii_checkpoint_bookmark
      ) &&
      !readiness.failure_code;

    if (!readinessStillComplete) {
      return {
        error:
          "restore_readiness_incomplete"
      };
    }

    const suppliedTokenHash =
      await sha256Hex(
        executionToken
      );

    if (
      !constantTimeEqualHex(
        suppliedTokenHash,
        arm.execution_token_hash
      )
    ) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_execution_dispatch",
          targetType:
            "restore_execution_arm",
          targetId:
            String(armId),
          result:
            "failure",
          details: {
            restore_request_id:
              restoreRequestId,
            readiness_id:
              readiness.id,
            failure_type:
              "execution_token_mismatch",
            token_logged:
              false,
            destructive_restore_enabled:
              false,
          },
        }
      );

      return {
        error:
          "execution_token_incorrect"
      };
    }

    const passwordLimitKey =
      `user:${admin.user_id}`;

    const passwordLimitCheck =
      await SecurityRateLimit.check({
        env: ctx.env,
        scope:
          "admin-restore-password-failure",
        key:
          passwordLimitKey,
        windowSeconds:
          ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT
            .windowSeconds,
      });

    if (!passwordLimitCheck.allowed) {
      return SecurityRateLimit.response(
        passwordLimitCheck
      );
    }

    const user =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          password_hash,
          is_active
        FROM users
        WHERE id = ?
        LIMIT 1
      `)
        .bind(
          admin.user_id
        )
        .first();

    if (
      !user ||
      Number(user.is_active) !== 1
    ) {
      return {
        error:
          "user_not_found_or_inactive"
      };
    }

    const passwordCheck =
      await verifyPassword(
        currentPassword,
        user.password_hash || ""
      );

    if (!passwordCheck.ok) {
      const failureResult =
        await SecurityRateLimit.recordFailure({
          env: ctx.env,
          scope:
            "admin-restore-password-failure",
          key:
            passwordLimitKey,
          ...ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT,
        });

      if (!failureResult.allowed) {
        return SecurityRateLimit.response(
          failureResult
        );
      }

      return {
        error:
          "current_password_incorrect"
      };
    }

    await SecurityRateLimit.clear({
      env: ctx.env,
      scope:
        "admin-restore-password-failure",
      key:
        passwordLimitKey,
    });

    const backupRun =
      await getBackupRunById(
        ctx.env,
        restoreRequest.backup_run_id
      );

    if (
      !backupRun ||
      backupRun.status !== "success" ||
      !backupRun.archive_name ||
      !backupRun.archive_sha256 ||
      backupRun.archive_name !==
        restoreRequest.archive_name ||
      backupRun.archive_sha256 !==
        restoreRequest.archive_sha256 ||
      backupRun.main_integrity !== "ok" ||
      backupRun.pii_integrity !== "ok"
    ) {
      return {
        error:
          "backup_run_not_restorable"
      };
    }

    const targetTimestamp =
      backupRun.completed_at ||
      backupRun.created_at;

    if (!targetTimestamp) {
      return {
        error:
          "restore_target_timestamp_unavailable"
      };
    }

    const nowIso =
      new Date().toISOString();

    let batchResults;

    try {
      batchResults =
        await ctx.env.DB.batch([
          ctx.env.DB.prepare(`
            INSERT INTO restore_executions (
              restore_request_id,
              readiness_id,
              execution_arm_id,
              backup_run_id,
              status,
              archive_name,
              archive_sha256,
              main_pre_restore_bookmark,
              pii_pre_restore_bookmark,
              target_timestamp,
              requested_by,
              requested_at,
              created_at,
              updated_at
            )
            SELECT
              rr.restore_request_id,
              rr.id,
              arm.id,
              rq.backup_run_id,
              'requested',
              rq.archive_name,
              rq.archive_sha256,
              rr.main_checkpoint_bookmark,
              rr.pii_checkpoint_bookmark,
              ?,
              ?,
              ?,
              ?,
              ?
            FROM restore_execution_arms arm
            JOIN restore_readiness rr
              ON rr.id = arm.readiness_id
            JOIN restore_requests rq
              ON rq.id = arm.restore_request_id
            WHERE arm.id = ?
              AND arm.armed_by = ?
              AND arm.status = 'armed'
              AND datetime(arm.expires_at) >
                  datetime(?)
              AND rq.id = ?
              AND rq.status = 'pending'
              AND rr.status = 'ready'
              AND rr.request_active = 1
              AND rr.preview_ready = 1
              AND rr.offsite_present = 1
              AND rr.sha256_verified = 1
              AND rr.decryption_verified = 1
              AND rr.archive_structure_verified = 1
              AND rr.internal_checksums_verified = 1
              AND rr.main_sql_integrity = 'ok'
              AND rr.pii_sql_integrity = 'ok'
              AND rr.failure_code IS NULL
          `)
            .bind(
              targetTimestamp,
              admin.user_id,
              nowIso,
              nowIso,
              nowIso,
              armId,
              admin.user_id,
              nowIso,
              restoreRequestId
            ),

          ctx.env.DB.prepare(`
            UPDATE restore_execution_arms
            SET
              status = 'consumed',
              consumed_at = ?,
              updated_at = ?
            WHERE id = ?
              AND armed_by = ?
              AND status = 'armed'
              AND EXISTS (
                SELECT 1
                FROM restore_executions re
                WHERE re.execution_arm_id =
                  restore_execution_arms.id
              )
          `)
            .bind(
              nowIso,
              nowIso,
              armId,
              admin.user_id
            ),
        ]);
    } catch (error) {
      const existing =
        await ctx.env.DB.prepare(`
          SELECT id, status
          FROM restore_executions
          WHERE execution_arm_id = ?
          LIMIT 1
        `)
          .bind(
            armId
          )
          .first();

      if (existing) {
        return {
          error:
            "restore_execution_arm_already_consumed",
          restore_execution_id:
            Number(existing.id),
          status:
            existing.status,
        };
      }

      throw error;
    }

    const insertChanges =
      Number(
        batchResults?.[0]?.meta
          ?.changes || 0
      );

    const armChanges =
      Number(
        batchResults?.[1]?.meta
          ?.changes || 0
      );

    if (
      insertChanges !== 1 ||
      armChanges !== 1
    ) {
      return {
        error:
          "restore_execution_authorization_failed"
      };
    }

    const execution =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          status
        FROM restore_executions
        WHERE execution_arm_id = ?
        LIMIT 1
      `)
        .bind(
          armId
        )
        .first();

    if (!execution) {
      throw new Error(
        "restore_execution_journal_missing"
      );
    }

    const executionId =
      Number(execution.id);

    const dispatchUrl =
      `https://api.github.com/repos/${encodeURIComponent(
        github.owner
      )}/${encodeURIComponent(
        github.repo
      )}/actions/workflows/${encodeURIComponent(
        github.workflow
      )}/dispatches`;

    let dispatchResponse;

    try {
      dispatchResponse =
        await fetch(
          dispatchUrl,
          {
            method: "POST",
            headers: {
              "Accept":
                "application/vnd.github+json",
              "Authorization":
                `Bearer ${github.token}`,
              "Content-Type":
                "application/json",
              "X-GitHub-Api-Version":
                "2022-11-28",
              "User-Agent":
                "MVX-Housing-System",
            },
            body:
              JSON.stringify({
                ref: "main",
                inputs: {
                  restore_execution_id:
                    String(
                      executionId
                    ),
                  control_plane_only:
                    "true",
                },
              }),
          }
        );
    } catch (error) {
      const failedAt =
        new Date().toISOString();

      await ctx.env.DB.prepare(`
        UPDATE restore_executions
        SET
          status = 'failed',
          failure_code =
            'GITHUB_DISPATCH_ERROR',
          completed_at = ?,
          updated_at = ?
        WHERE id = ?
          AND status = 'requested'
      `)
        .bind(
          failedAt,
          failedAt,
          executionId
        )
        .run();

      return {
        error:
          "restore_execution_dispatch_failed",
        restore_execution_id:
          executionId,
        arm_consumed:
          true,
        destructive_restore_enabled:
          false,
      };
    }

    if (!dispatchResponse.ok) {
      const failedAt =
        new Date().toISOString();

      await ctx.env.DB.prepare(`
        UPDATE restore_executions
        SET
          status = 'failed',
          failure_code =
            'GITHUB_DISPATCH_FAILED',
          completed_at = ?,
          updated_at = ?
        WHERE id = ?
          AND status = 'requested'
      `)
        .bind(
          failedAt,
          failedAt,
          executionId
        )
        .run();

      return {
        error:
          "restore_execution_dispatch_failed",
        restore_execution_id:
          executionId,
        github_status:
          Number(
            dispatchResponse.status
          ),
        arm_consumed:
          true,
        destructive_restore_enabled:
          false,
      };
    }

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.restore_execution_dispatch",
        targetType:
          "restore_execution",
        targetId:
          String(executionId),
        result:
          "success",
        details: {
          restore_request_id:
            restoreRequestId,
          readiness_id:
            readiness.id,
          execution_arm_id:
            armId,
          backup_run_id:
            restoreRequest.backup_run_id,
          arm_consumed:
            true,
          token_verified:
            true,
          token_logged:
            false,
          control_plane_only:
            true,
          destructive_restore_enabled:
            false,
        },
      }
    );

    return {
      ok: true,
      mode:
        "restore_execution_dispatched_control_plane",
      restore_execution_id:
        executionId,
      restore_request_id:
        restoreRequestId,
      execution_arm_id:
        armId,
      arm_consumed:
        true,
      github_workflow:
        github.workflow,
      dispatch_accepted:
        true,
      control_plane_only:
        true,
      destructive_restore_started:
        false,
      destructive_restore_enabled:
        false,
      restore_execution_enabled:
        false,
    };
  }
);


// =========================
// ADMIN RECONCILE ROLLBACK DISPATCH
// Stage 2I-SR14F-D5B-2I
//
// Non-destructive recovery reconciliation:
// - admin authorization + dedicated rate limit;
// - exact restore_execution_id;
// - dispatching rows use exact run-name correlation;
// - running/failed rows use their persisted rollback_github_run_id;
// - GitHub Actions is queried read-only;
// - only diagnostic recovery fields in OPS_DB are updated;
// - rollback_status, restore status, rollback_github_run_id, bookmarks,
//   maintenance state and Main/PII D1 data are deliberately NOT changed.
// =========================
Router.register(
  "POST",
  "/api/admin/restore/rollback/reconcile",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const reconcileLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-restore-rollback-reconcile",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_RESTORE_ROLLBACK_RECONCILE_LIMIT,
      });

    if (!reconcileLimit.allowed) {
      return SecurityRateLimit.response(
        reconcileLimit
      );
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const restoreExecutionId =
      normalizePositiveInteger(
        body.restore_execution_id
      );

    if (!restoreExecutionId) {
      return {
        error:
          "invalid_restore_execution_id"
      };
    }

    if (!ctx.env?.OPS_DB) {
      return {
        error:
          "ops_database_not_configured"
      };
    }

    const github =
      getGitHubRollbackConfiguration(
        ctx.env
      );

    if (!github.ok) {
      return {
        error:
          github.error
      };
    }

    const journal =
      await ctx.env.OPS_DB.prepare(`
        SELECT
          restore_execution_id,
          status,
          rollback_status,
          rollback_github_run_id,
          rollback_dispatch_requested_at,
          rollback_started_at,
          main_rollback_bookmark,
          pii_rollback_bookmark,
          main_rollback_status,
          pii_rollback_status,
          rollback_schema_status,
          rollback_verify_status
        FROM restore_execution_journal
        WHERE restore_execution_id = ?
        LIMIT 1
      `)
        .bind(
          restoreExecutionId
        )
        .first();

    if (!journal) {
      return {
        error:
          "restore_execution_journal_not_found"
      };
    }

    const journalRestoreStatus =
      String(
        journal.status || ""
      );

    const journalRollbackStatus =
      String(
        journal.rollback_status || ""
      );

    if (
      journalRestoreStatus ===
        "rollback_required" &&
      (
        journalRollbackStatus ===
          "running" ||
        journalRollbackStatus ===
          "failed"
      )
    ) {
      const rollbackGithubRunId =
        normalizePositiveInteger(
          journal.rollback_github_run_id
        );

      if (!rollbackGithubRunId) {
        return {
          error:
            "rollback_github_run_id_missing",
          restore_execution_id:
            restoreExecutionId,
          restore_status:
            journal.status || null,
          rollback_status:
            journal.rollback_status || null,
          manual_review_required:
            true,
        };
      }

      const githubLookup =
        await getGitHubRollbackRunById(
          ctx.env,
          rollbackGithubRunId
        );

      const checkedAt =
        new Date().toISOString();

      let recoveryStatus =
        "github_run_state_unknown";

      let githubRunStatus = null;
      let githubRunConclusion = null;
      let githubRunUpdatedAt = null;

      if (!githubLookup.configured) {
        return {
          error:
            githubLookup.error ||
            "github_rollback_not_configured",
          restore_execution_id:
            restoreExecutionId,
          manual_review_required:
            true,
        };
      }

      if (githubLookup.error) {
        recoveryStatus =
          "github_run_lookup_error";
      } else if (
        !githubLookup.found ||
        !githubLookup.run
      ) {
        recoveryStatus =
          "github_run_not_found";
      } else {
        githubRunStatus =
          githubLookup.run.status
            ? String(
                githubLookup.run.status
              )
            : null;

        githubRunConclusion =
          githubLookup.run.conclusion
            ? String(
                githubLookup.run.conclusion
              )
            : null;

        githubRunUpdatedAt =
          githubLookup.run.updated_at
            ? String(
                githubLookup.run.updated_at
              )
            : null;

        const githubRunActive =
          [
            "queued",
            "waiting",
            "pending",
            "requested",
            "in_progress",
          ].includes(
            githubRunStatus
          );

        if (
          journalRollbackStatus ===
            "running"
        ) {
          if (githubRunActive) {
            recoveryStatus =
              "github_run_active_ops_running";
          } else if (
            githubRunStatus ===
              "completed"
          ) {
            recoveryStatus =
              githubRunConclusion ===
                "success"
                ? "github_run_completed_success_ops_running"
                : "github_run_completed_failure_ops_running";
          }
        } else if (
          journalRollbackStatus ===
            "failed"
        ) {
          if (githubRunActive) {
            recoveryStatus =
              "github_run_active_ops_failed";
          } else if (
            githubRunStatus ===
              "completed"
          ) {
            recoveryStatus =
              githubRunConclusion ===
                "success"
                ? "github_run_completed_success_ops_failed"
                : "github_run_completed_failure_ops_failed";
          }
        }
      }

      // Running/failed reconciliation is intentionally diagnostic-only.
      // It records fresh GitHub evidence in OPS_DB but does not alter
      // rollback_status, restore status, bookmarks, maintenance state,
      // or any Main/PII D1 data.
      await ctx.env.OPS_DB.prepare(`
        UPDATE restore_execution_journal
        SET
          rollback_recovery_status = ?,
          rollback_recovery_checked_at = ?,
          updated_at = ?
        WHERE restore_execution_id = ?
          AND status = 'rollback_required'
          AND rollback_status = ?
          AND rollback_github_run_id = ?
      `)
        .bind(
          recoveryStatus,
          checkedAt,
          checkedAt,
          restoreExecutionId,
          journalRollbackStatus,
          String(
            rollbackGithubRunId
          )
        )
        .run();

      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_rollback_reconcile_running_failed",
          targetType:
            "restore_execution",
          targetId:
            String(
              restoreExecutionId
            ),
          result:
            "success",
          details: {
            rollback_status:
              journalRollbackStatus,
            recovery_status:
              recoveryStatus,
            github_run_id:
              String(
                rollbackGithubRunId
              ),
            github_run_status:
              githubRunStatus,
            github_run_conclusion:
              githubRunConclusion,
            core_restore_state_mutated:
              false,
            destructive_rollback_started_by_worker:
              false,
            retry_started:
              false,
            reset_started:
              false,
          },
        }
      );

      return {
        ok: true,
        mode:
          "rollback_running_failed_reconcile_diagnostic_only",
        restore_execution_id:
          restoreExecutionId,
        restore_status:
          journal.status || null,
        rollback_status:
          journal.rollback_status || null,
        recovery_status:
          recoveryStatus,
        github_run: {
          id:
            String(
              rollbackGithubRunId
            ),
          found:
            Boolean(
              githubLookup.found
            ),
          status:
            githubRunStatus,
          conclusion:
            githubRunConclusion,
          updated_at:
            githubRunUpdatedAt,
          error:
            githubLookup.error ||
            null,
        },
        progress: {
          main:
            journal.main_rollback_status ||
            null,
          pii:
            journal.pii_rollback_status ||
            null,
          schema:
            journal.rollback_schema_status ||
            null,
          verify:
            journal.rollback_verify_status ||
            null,
        },
        manual_review_required:
          true,
        rollback_status_changed:
          false,
        restore_status_changed:
          false,
        rollback_github_run_id_changed:
          false,
        destructive_rollback_started:
          false,
        retry_started:
          false,
        reset_started:
          false,
      };
    }

    if (
      journalRestoreStatus !==
        "rollback_required" ||
      journalRollbackStatus !==
        "dispatching"
    ) {
      return {
        error:
          "rollback_recovery_not_applicable",
        restore_status:
          journal.status || null,
        rollback_status:
          journal.rollback_status || null,
      };
    }

    if (
      journal.rollback_github_run_id
    ) {
      return {
        error:
          "rollback_already_claimed",
        rollback_github_run_id:
          journal.rollback_github_run_id,
      };
    }

    if (
      journal.main_rollback_bookmark ||
      journal.pii_rollback_bookmark
    ) {
      return {
        error:
          "rollback_destructive_progress_detected",
        manual_review_required:
          true,
      };
    }

    const expectedRunName =
      `MVX rollback execution ${restoreExecutionId}`;

    const runsUrl =
      `https://api.github.com/repos/${encodeURIComponent(
        github.owner
      )}/${encodeURIComponent(
        github.repo
      )}/actions/workflows/${encodeURIComponent(
        github.workflow
      )}/runs?event=workflow_dispatch&branch=main&per_page=50`;

    let runsResponse;

    try {
      runsResponse =
        await fetch(
          runsUrl,
          {
            method: "GET",
            headers: {
              "Accept":
                "application/vnd.github+json",
              "Authorization":
                `Bearer ${github.token}`,
              "X-GitHub-Api-Version":
                "2022-11-28",
              "User-Agent":
                "MVX-Housing-System",
            },
          }
        );
    } catch (error) {
      App.logError(
        "rollback_reconcile_github_lookup_failed",
        error,
        {
          restore_execution_id:
            restoreExecutionId,
        }
      );

      return {
        error:
          "rollback_reconcile_github_lookup_failed",
        restore_execution_id:
          restoreExecutionId,
        manual_review_required:
          true,
      };
    }

    if (!runsResponse.ok) {
      return {
        error:
          "rollback_reconcile_github_lookup_rejected",
        restore_execution_id:
          restoreExecutionId,
        github_status:
          Number(
            runsResponse.status
          ),
        manual_review_required:
          true,
      };
    }

    const runsPayload =
      await runsResponse
        .json()
        .catch(() => ({}));

    const workflowRuns =
      Array.isArray(
        runsPayload?.workflow_runs
      )
        ? runsPayload.workflow_runs
        : [];

    const matchingRuns =
      workflowRuns
        .filter((run) => {
          if (
            String(
              run?.event || ""
            ) !== "workflow_dispatch"
          ) {
            return false;
          }

          return (
            String(
              run?.display_title ||
              run?.run_name ||
              ""
            ).trim() ===
            expectedRunName
          );
        })
        .sort((a, b) => {
          const aMs =
            Date.parse(
              a?.created_at || ""
            );
          const bMs =
            Date.parse(
              b?.created_at || ""
            );

          return (
            (Number.isFinite(bMs)
              ? bMs
              : 0) -
            (Number.isFinite(aMs)
              ? aMs
              : 0)
          );
        });

    const checkedAt =
      new Date().toISOString();

    let recoveryStatus;
    let matchedRun = null;
    let manualReviewRequired = true;

    if (matchingRuns.length === 0) {
      recoveryStatus =
        "github_run_not_found";
    } else if (
      matchingRuns.length > 1
    ) {
      recoveryStatus =
        "github_run_ambiguous";
    } else {
      matchedRun =
        matchingRuns[0];

      const runStatus =
        String(
          matchedRun?.status || ""
        ).trim();

      const conclusion =
        matchedRun?.conclusion == null
          ? null
          : String(
              matchedRun.conclusion
            ).trim();

      if (
        runStatus === "queued" ||
        runStatus ===
          "waiting" ||
        runStatus ===
          "pending"
      ) {
        recoveryStatus =
          "github_run_queued";
      } else if (
        runStatus ===
          "in_progress"
      ) {
        recoveryStatus =
          "github_run_in_progress";
      } else if (
        runStatus ===
          "completed"
      ) {
        recoveryStatus =
          conclusion === "success"
            ? "github_run_completed_success_without_claim"
            : "github_run_completed_failure_without_claim";
      } else {
        recoveryStatus =
          "github_run_state_unknown";
      }
    }

    // Diagnostic metadata only. Core rollback authorization/execution state
    // is intentionally immutable here.
    await ctx.env.OPS_DB.prepare(`
      UPDATE restore_execution_journal
      SET
        rollback_recovery_status = ?,
        rollback_recovery_checked_at = ?,
        updated_at = ?
      WHERE restore_execution_id = ?
        AND status = 'rollback_required'
        AND rollback_status = 'dispatching'
        AND rollback_github_run_id IS NULL
    `)
      .bind(
        recoveryStatus,
        checkedAt,
        checkedAt,
        restoreExecutionId
      )
      .run();

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.restore_rollback_reconcile",
        targetType:
          "restore_execution",
        targetId:
          String(
            restoreExecutionId
          ),
        result:
          "success",
        details: {
          recovery_status:
            recoveryStatus,
          matching_run_count:
            matchingRuns.length,
          github_run_id:
            matchedRun?.id == null
              ? null
              : String(
                  matchedRun.id
                ),
          github_run_status:
            matchedRun?.status ||
            null,
          github_run_conclusion:
            matchedRun?.conclusion ||
            null,
          destructive_rollback_started_by_worker:
            false,
          rollback_state_mutated:
            false,
        },
      }
    );

    return {
      ok: true,
      mode:
        "rollback_reconcile_diagnostic_only",
      restore_execution_id:
        restoreExecutionId,
      expected_run_name:
        expectedRunName,
      recovery_status:
        recoveryStatus,
      matching_run_count:
        matchingRuns.length,
      github_run:
        matchedRun
          ? {
              id:
                matchedRun.id == null
                  ? null
                  : String(
                      matchedRun.id
                    ),
              status:
                matchedRun.status ||
                null,
              conclusion:
                matchedRun.conclusion ||
                null,
              created_at:
                matchedRun.created_at ||
                null,
              run_started_at:
                matchedRun.run_started_at ||
                null,
              updated_at:
                matchedRun.updated_at ||
                null,
            }
          : null,
      manual_review_required:
        manualReviewRequired,
      rollback_status_changed:
        false,
      rollback_github_run_id_changed:
        false,
      destructive_rollback_started:
        false,
      retry_started:
        false,
      reset_started:
        false,
    };
  }
);


// =========================
// ADMIN RELEASE UNCERTAIN ROLLBACK DISPATCH
// Stage 2I-SR14F-D5B-2I
//
// This recovery action is intentionally non-destructive. It can only move
// an old, unclaimed rollback dispatch from "dispatching" back to "required"
// after a fresh GitHub Actions lookup proves that no correlated workflow run
// is present. It never starts a rollback and never touches Main/PII D1 data.
// =========================
Router.register(
  "POST",
  "/api/admin/restore/rollback/release-uncertain",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const releaseLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-restore-rollback-release",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_RESTORE_ROLLBACK_RELEASE_LIMIT,
      });

    if (!releaseLimit.allowed) {
      return SecurityRateLimit.response(
        releaseLimit
      );
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const restoreExecutionId =
      normalizePositiveInteger(
        body.restore_execution_id
      );

    const currentPassword =
      typeof body.current_password ===
        "string"
        ? body.current_password
        : "";

    const confirmationPhrase =
      typeof body.confirmation_phrase ===
        "string"
        ? body.confirmation_phrase.trim()
        : "";

    if (!restoreExecutionId) {
      return {
        error:
          "invalid_restore_execution_id"
      };
    }

    if (
      !currentPassword ||
      currentPassword.length > 1024
    ) {
      return {
        error:
          "current_password_required"
      };
    }

    const expectedConfirmationPhrase =
      `RELEASE ROLLBACK DISPATCH ${restoreExecutionId}`;

    if (
      confirmationPhrase !==
      expectedConfirmationPhrase
    ) {
      return {
        error:
          "rollback_release_confirmation_phrase_incorrect",
        required_confirmation_phrase:
          expectedConfirmationPhrase,
      };
    }

    if (!ctx.env?.OPS_DB) {
      return {
        error:
          "ops_database_not_configured"
      };
    }

    const github =
      getGitHubRollbackConfiguration(
        ctx.env
      );

    if (!github.ok) {
      return {
        error:
          github.error
      };
    }

    const journal =
      await ctx.env.OPS_DB.prepare(`
        SELECT
          restore_execution_id,
          status,
          rollback_status,
          rollback_github_run_id,
          rollback_dispatch_requested_at,
          rollback_recovery_status,
          rollback_recovery_checked_at,
          main_rollback_bookmark,
          pii_rollback_bookmark
        FROM restore_execution_journal
        WHERE restore_execution_id = ?
        LIMIT 1
      `)
        .bind(
          restoreExecutionId
        )
        .first();

    if (!journal) {
      return {
        error:
          "restore_execution_journal_not_found"
      };
    }

    if (
      String(journal.status || "") !==
        "rollback_required" ||
      String(
        journal.rollback_status || ""
      ) !== "dispatching"
    ) {
      return {
        error:
          "rollback_release_not_applicable",
        restore_status:
          journal.status || null,
        rollback_status:
          journal.rollback_status || null,
      };
    }

    if (
      journal.rollback_github_run_id
    ) {
      return {
        error:
          "rollback_already_claimed",
        rollback_github_run_id:
          journal.rollback_github_run_id,
      };
    }

    if (
      journal.main_rollback_bookmark ||
      journal.pii_rollback_bookmark
    ) {
      return {
        error:
          "rollback_destructive_progress_detected",
        manual_review_required:
          true,
      };
    }

    const dispatchRequestedMs =
      Date.parse(
        journal.rollback_dispatch_requested_at ||
        ""
      );

    const dispatchAgeMinutes =
      Number.isFinite(
        dispatchRequestedMs
      )
        ? Math.max(
            0,
            Math.floor(
              (
                Date.now() -
                dispatchRequestedMs
              ) /
              60000
            )
          )
        : null;

    if (
      dispatchAgeMinutes === null ||
      dispatchAgeMinutes <
        ROLLBACK_DISPATCH_STALE_MINUTES
    ) {
      return {
        error:
          "rollback_dispatch_not_stale",
        age_minutes:
          dispatchAgeMinutes,
        required_age_minutes:
          ROLLBACK_DISPATCH_STALE_MINUTES,
      };
    }

    // Require a prior diagnostic reconcile result before allowing release.
    if (
      String(
        journal.rollback_recovery_status ||
        ""
      ) !== "github_run_not_found"
    ) {
      return {
        error:
          "rollback_release_requires_no_run_reconcile",
        last_reconcile_status:
          journal.rollback_recovery_status ||
          null,
      };
    }

    // Re-verify the administrator's current password.
    const passwordLimitKey =
      `user:${admin.user_id}`;

    const passwordLimitCheck =
      await SecurityRateLimit.check({
        env: ctx.env,
        scope:
          "admin-restore-password-failure",
        key:
          passwordLimitKey,
        windowSeconds:
          ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT
            .windowSeconds,
      });

    if (!passwordLimitCheck.allowed) {
      return SecurityRateLimit.response(
        passwordLimitCheck
      );
    }

    const user =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          password_hash,
          is_active
        FROM users
        WHERE id = ?
        LIMIT 1
      `)
        .bind(
          admin.user_id
        )
        .first();

    if (
      !user ||
      Number(user.is_active) !== 1
    ) {
      return {
        error:
          "user_not_found_or_inactive"
      };
    }

    const passwordCheck =
      await verifyPassword(
        currentPassword,
        user.password_hash || ""
      );

    if (!passwordCheck.ok) {
      const failureResult =
        await SecurityRateLimit.recordFailure({
          env: ctx.env,
          scope:
            "admin-restore-password-failure",
          key:
            passwordLimitKey,
          ...ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT,
        });

      if (!failureResult.allowed) {
        return SecurityRateLimit.response(
          failureResult
        );
      }

      return {
        error:
          "current_password_incorrect"
      };
    }

    await SecurityRateLimit.clear({
      env: ctx.env,
      scope:
        "admin-restore-password-failure",
      key:
        passwordLimitKey,
    });

    // Fresh GitHub lookup immediately before mutation.
    const expectedRunName =
      `MVX rollback execution ${restoreExecutionId}`;

    const runsUrl =
      `https://api.github.com/repos/${encodeURIComponent(
        github.owner
      )}/${encodeURIComponent(
        github.repo
      )}/actions/workflows/${encodeURIComponent(
        github.workflow
      )}/runs?event=workflow_dispatch&branch=main&per_page=50`;

    let runsResponse;

    try {
      runsResponse =
        await fetch(
          runsUrl,
          {
            method: "GET",
            headers: {
              "Accept":
                "application/vnd.github+json",
              "Authorization":
                `Bearer ${github.token}`,
              "X-GitHub-Api-Version":
                "2022-11-28",
              "User-Agent":
                "MVX-Housing-System",
            },
          }
        );
    } catch (error) {
      App.logError(
        "rollback_release_github_lookup_failed",
        error,
        {
          restore_execution_id:
            restoreExecutionId,
        }
      );

      return {
        error:
          "rollback_release_github_lookup_failed",
        manual_review_required:
          true,
      };
    }

    if (!runsResponse.ok) {
      return {
        error:
          "rollback_release_github_lookup_rejected",
        github_status:
          Number(
            runsResponse.status
          ),
        manual_review_required:
          true,
      };
    }

    const runsPayload =
      await runsResponse
        .json()
        .catch(() => ({}));

    const workflowRuns =
      Array.isArray(
        runsPayload?.workflow_runs
      )
        ? runsPayload.workflow_runs
        : [];

    const matchingRuns =
      workflowRuns.filter((run) => (
        String(
          run?.event || ""
        ) === "workflow_dispatch" &&
        String(
          run?.display_title ||
          run?.run_name ||
          ""
        ).trim() ===
          expectedRunName
      ));

    if (matchingRuns.length > 0) {
      const checkedAt =
        new Date().toISOString();

      await ctx.env.OPS_DB.prepare(`
        UPDATE restore_execution_journal
        SET
          rollback_recovery_status =
            'github_run_found_release_blocked',
          rollback_recovery_checked_at = ?,
          updated_at = ?
        WHERE restore_execution_id = ?
          AND status = 'rollback_required'
          AND rollback_status = 'dispatching'
          AND rollback_github_run_id IS NULL
      `)
        .bind(
          checkedAt,
          checkedAt,
          restoreExecutionId
        )
        .run();

      return {
        error:
          "rollback_release_blocked_github_run_found",
        matching_run_count:
          matchingRuns.length,
        manual_review_required:
          true,
      };
    }

    const releasedAt =
      new Date().toISOString();

    // Atomic release. Core safety conditions are repeated in SQL to prevent
    // stale reads or concurrent workflow claims.
    const releaseResult =
      await ctx.env.OPS_DB.prepare(`
        UPDATE restore_execution_journal
        SET
          rollback_status = 'required',
          rollback_recovery_status =
            'uncertain_dispatch_released',
          rollback_recovery_checked_at = ?,
          rollback_recovery_action =
            'release_uncertain_dispatch',
          rollback_recovery_action_at = ?,
          rollback_recovery_action_by = ?,
          rollback_dispatch_requested_at = NULL,
          updated_at = ?
        WHERE restore_execution_id = ?
          AND status = 'rollback_required'
          AND rollback_status = 'dispatching'
          AND rollback_github_run_id IS NULL
          AND main_rollback_bookmark IS NULL
          AND pii_rollback_bookmark IS NULL
          AND rollback_recovery_status =
            'github_run_not_found'
      `)
        .bind(
          releasedAt,
          releasedAt,
          admin.user_id,
          releasedAt,
          restoreExecutionId
        )
        .run();

    if (
      Number(
        releaseResult?.meta?.changes ||
        0
      ) !== 1
    ) {
      return {
        error:
          "rollback_release_authorization_failed",
        manual_review_required:
          true,
      };
    }

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.restore_rollback_release_uncertain",
        targetType:
          "restore_execution",
        targetId:
          String(
            restoreExecutionId
          ),
        result:
          "success",
        details: {
          previous_rollback_status:
            "dispatching",
          new_rollback_status:
            "required",
          fresh_github_run_count:
            0,
          destructive_rollback_started:
            false,
          retry_started:
            false,
        },
      }
    );

    return {
      ok: true,
      mode:
        "rollback_uncertain_dispatch_released",
      restore_execution_id:
        restoreExecutionId,
      rollback_status:
        "required",
      recovery_status:
        "uncertain_dispatch_released",
      destructive_rollback_started:
        false,
      retry_started:
        false,
      reset_scope:
        "dispatch_claim_only",
    };
  }
);


// =========================
// ADMIN DISPATCH ONE AUTHORIZED ROLLBACK RETRY
// Stage 2I-SR14F-D5B-2I
//
// This endpoint is the only path that may consume the short-lived retry
// authorization. The authorization is atomically consumed before GitHub
// workflow_dispatch. The previous rollback run id is moved into
// previous_rollback_github_run_id, rollback_retry_attempt becomes 1, and
// rollback_status becomes dispatching.
//
// A definitive GitHub HTTP rejection rolls the claim back to the exact
// pre-dispatch safe-control state. A network/transport ambiguity does NOT
// roll back the claim: the execution remains dispatching so the existing
// reconcile/recovery machinery can determine whether GitHub accepted it.
// =========================
Router.register(
  "POST",
  "/api/admin/restore/rollback/retry/dispatch",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const dispatchLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-restore-rollback-retry-dispatch",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_RESTORE_ROLLBACK_RETRY_DISPATCH_LIMIT,
      });

    if (!dispatchLimit.allowed) {
      return SecurityRateLimit.response(
        dispatchLimit
      );
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const restoreExecutionId =
      normalizePositiveInteger(
        body.restore_execution_id
      );

    const currentPassword =
      typeof body.current_password ===
        "string"
        ? body.current_password
        : "";

    const confirmationPhrase =
      typeof body.confirmation_phrase ===
        "string"
        ? body.confirmation_phrase.trim()
        : "";

    if (!restoreExecutionId) {
      return {
        error:
          "invalid_restore_execution_id"
      };
    }

    if (
      !currentPassword ||
      currentPassword.length > 1024
    ) {
      return {
        error:
          "current_password_required"
      };
    }

    const expectedConfirmationPhrase =
      `DISPATCH AUTHORIZED ROLLBACK RETRY ${restoreExecutionId}`;

    if (
      confirmationPhrase !==
      expectedConfirmationPhrase
    ) {
      return {
        error:
          "rollback_retry_dispatch_confirmation_phrase_incorrect",
        required_confirmation_phrase:
          expectedConfirmationPhrase,
      };
    }

    if (!ctx.env?.OPS_DB) {
      return {
        error:
          "ops_database_not_configured"
      };
    }

    const journal =
      await ctx.env.OPS_DB.prepare(`
        SELECT
          restore_execution_id,
          status,
          rollback_status,
          rollback_github_run_id,
          rollback_recovery_action,
          rollback_retry_authorized_at,
          rollback_retry_authorized_by,
          rollback_retry_authorization_expires_at,
          rollback_retry_attempt,
          previous_rollback_github_run_id,
          rollback_retry_consumed_at,
          rollback_retry_dispatch_requested_at,
          main_rollback_bookmark,
          pii_rollback_bookmark,
          main_rollback_status,
          pii_rollback_status,
          rollback_schema_status,
          rollback_verify_status
        FROM restore_execution_journal
        WHERE restore_execution_id = ?
        LIMIT 1
      `)
        .bind(
          restoreExecutionId
        )
        .first();

    if (!journal) {
      return {
        error:
          "restore_execution_journal_not_found"
      };
    }

    if (
      String(journal.status || "") !==
        "rollback_required" ||
      String(
        journal.rollback_status || ""
      ) !== "required" ||
      String(
        journal.rollback_recovery_action ||
        ""
      ) !== "safe_control_reset"
    ) {
      return {
        error:
          "rollback_retry_dispatch_not_applicable",
        restore_status:
          journal.status || null,
        rollback_status:
          journal.rollback_status || null,
        recovery_action:
          journal.rollback_recovery_action ||
          null,
      };
    }

    const retryAttempt =
      Number(
        journal.rollback_retry_attempt ||
        0
      );

    if (
      !Number.isInteger(retryAttempt) ||
      retryAttempt !== 0
    ) {
      return {
        error:
          "rollback_retry_attempt_limit_reached",
        retry_attempt:
          Number.isFinite(retryAttempt)
            ? retryAttempt
            : null,
        retry_prohibited:
          true,
      };
    }

    if (
      journal.previous_rollback_github_run_id ||
      journal.rollback_retry_consumed_at ||
      journal.rollback_retry_dispatch_requested_at
    ) {
      return {
        error:
          "rollback_retry_already_consumed",
        retry_prohibited:
          true,
      };
    }

    const authorizedAt =
      journal.rollback_retry_authorized_at
        ? String(
            journal.rollback_retry_authorized_at
          )
        : null;

    const authorizationExpiresAt =
      journal.rollback_retry_authorization_expires_at
        ? String(
            journal.rollback_retry_authorization_expires_at
          )
        : null;

    const authorizationExpiresMs =
      authorizationExpiresAt
        ? Date.parse(
            authorizationExpiresAt
          )
        : NaN;

    if (
      !authorizedAt ||
      !authorizationExpiresAt ||
      !Number.isFinite(
        authorizationExpiresMs
      ) ||
      authorizationExpiresMs <=
        Date.now()
    ) {
      return {
        error:
          "rollback_retry_authorization_missing_or_expired",
        authorized_at:
          authorizedAt,
        expires_at:
          authorizationExpiresAt,
        retry_prohibited:
          true,
      };
    }

    const rollbackGithubRunId =
      normalizePositiveInteger(
        journal.rollback_github_run_id
      );

    if (!rollbackGithubRunId) {
      return {
        error:
          "rollback_github_run_id_missing",
        retry_prohibited:
          true,
      };
    }

    const anyRollbackStageStarted =
      Boolean(
        journal.main_rollback_status ||
        journal.pii_rollback_status ||
        journal.rollback_schema_status ||
        journal.rollback_verify_status
      );

    const destructiveProgressDetected =
      Boolean(
        journal.main_rollback_bookmark ||
        journal.pii_rollback_bookmark
      );

    if (
      anyRollbackStageStarted ||
      destructiveProgressDetected
    ) {
      return {
        error:
          "rollback_retry_dispatch_progress_detected",
        destructive_progress_detected:
          destructiveProgressDetected,
        rollback_stage_started:
          anyRollbackStageStarted,
        retry_prohibited:
          true,
      };
    }

    // Freshly prove again that the previous rollback run is completed
    // unsuccessfully. Authorization evidence alone is not trusted.
    const githubLookup =
      await getGitHubRollbackRunById(
        ctx.env,
        rollbackGithubRunId
      );

    if (!githubLookup.configured) {
      return {
        error:
          githubLookup.error ||
          "github_rollback_not_configured",
        retry_prohibited:
          true,
      };
    }

    if (githubLookup.error) {
      return {
        error:
          "rollback_retry_dispatch_github_lookup_failed",
        github_error:
          githubLookup.error,
        retry_prohibited:
          true,
      };
    }

    if (
      !githubLookup.found ||
      !githubLookup.run
    ) {
      return {
        error:
          "rollback_retry_dispatch_previous_run_not_found",
        retry_prohibited:
          true,
      };
    }

    const previousRunStatus =
      githubLookup.run.status
        ? String(
            githubLookup.run.status
          )
        : null;

    const previousRunConclusion =
      githubLookup.run.conclusion
        ? String(
            githubLookup.run.conclusion
          )
        : null;

    if (
      previousRunStatus !==
        "completed" ||
      !previousRunConclusion ||
      previousRunConclusion ===
        "success"
    ) {
      return {
        error:
          "rollback_retry_dispatch_previous_failure_not_proven",
        github_run_status:
          previousRunStatus,
        github_run_conclusion:
          previousRunConclusion,
        retry_prohibited:
          true,
      };
    }

    // Re-verify current administrator password immediately before claim.
    const passwordLimitKey =
      `user:${admin.user_id}`;

    const passwordLimitCheck =
      await SecurityRateLimit.check({
        env: ctx.env,
        scope:
          "admin-restore-password-failure",
        key:
          passwordLimitKey,
        windowSeconds:
          ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT
            .windowSeconds,
      });

    if (!passwordLimitCheck.allowed) {
      return SecurityRateLimit.response(
        passwordLimitCheck
      );
    }

    const user =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          password_hash,
          is_active
        FROM users
        WHERE id = ?
        LIMIT 1
      `)
        .bind(
          admin.user_id
        )
        .first();

    if (
      !user ||
      Number(user.is_active) !== 1
    ) {
      return {
        error:
          "user_not_found_or_inactive"
      };
    }

    const passwordCheck =
      await verifyPassword(
        currentPassword,
        user.password_hash || ""
      );

    if (!passwordCheck.ok) {
      const failureResult =
        await SecurityRateLimit.recordFailure({
          env: ctx.env,
          scope:
            "admin-restore-password-failure",
          key:
            passwordLimitKey,
          ...ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT,
        });

      if (!failureResult.allowed) {
        return SecurityRateLimit.response(
          failureResult
        );
      }

      return {
        error:
          "current_password_incorrect"
      };
    }

    await SecurityRateLimit.clear({
      env: ctx.env,
      scope:
        "admin-restore-password-failure",
      key:
        passwordLimitKey,
    });

    const github =
      getGitHubRollbackConfiguration(
        ctx.env
      );

    if (!github.ok) {
      return {
        error:
          github.error ||
          "github_rollback_not_configured"
      };
    }

    const claimedAt =
      new Date().toISOString();

    // Atomic one-time consumption. The previous run id is retained in its
    // dedicated history field while the current run slot is cleared for the
    // retry workflow to claim with GITHUB_RUN_ID.
    const claimResult =
      await ctx.env.OPS_DB.prepare(`
        UPDATE restore_execution_journal
        SET
          previous_rollback_github_run_id =
            rollback_github_run_id,
          rollback_github_run_id = NULL,
          rollback_retry_attempt = 1,
          rollback_retry_consumed_at = ?,
          rollback_retry_dispatch_requested_at = ?,
          rollback_status = 'dispatching',
          rollback_recovery_status =
            'retry_dispatching',
          rollback_recovery_checked_at = ?,
          rollback_recovery_action =
            'retry_dispatch',
          rollback_recovery_action_at = ?,
          rollback_recovery_action_by = ?,
          updated_at = ?
        WHERE restore_execution_id = ?
          AND status = 'rollback_required'
          AND rollback_status = 'required'
          AND rollback_recovery_action =
            'safe_control_reset'
          AND rollback_github_run_id = ?
          AND rollback_retry_authorized_at IS NOT NULL
          AND rollback_retry_authorization_expires_at > ?
          AND COALESCE(
            rollback_retry_attempt,
            0
          ) = 0
          AND previous_rollback_github_run_id IS NULL
          AND rollback_retry_consumed_at IS NULL
          AND rollback_retry_dispatch_requested_at IS NULL
          AND main_rollback_bookmark IS NULL
          AND pii_rollback_bookmark IS NULL
          AND main_rollback_status IS NULL
          AND pii_rollback_status IS NULL
          AND rollback_schema_status IS NULL
          AND rollback_verify_status IS NULL
      `)
        .bind(
          claimedAt,
          claimedAt,
          claimedAt,
          claimedAt,
          admin.user_id,
          claimedAt,
          restoreExecutionId,
          String(
            rollbackGithubRunId
          ),
          claimedAt
        )
        .run();

    if (
      Number(
        claimResult?.meta?.changes ||
        0
      ) !== 1
    ) {
      return {
        error:
          "rollback_retry_dispatch_claim_failed",
        retry_prohibited:
          true,
      };
    }

    const dispatchUrl =
      `https://api.github.com/repos/${encodeURIComponent(
        github.owner
      )}/${encodeURIComponent(
        github.repo
      )}/actions/workflows/${encodeURIComponent(
        github.workflow
      )}/dispatches`;

    const dispatchPayload = {
      ref: "main",
      inputs: {
        restore_execution_id:
          String(
            restoreExecutionId
          ),
        confirmation:
          `ROLLBACK PRODUCTION EXECUTION ${restoreExecutionId}`,
      },
    };

    let dispatchResponse;

    try {
      dispatchResponse =
        await fetch(
          dispatchUrl,
          {
            method: "POST",
            headers: {
              "Accept":
                "application/vnd.github+json",
              "Authorization":
                `Bearer ${github.token}`,
              "Content-Type":
                "application/json",
              "X-GitHub-Api-Version":
                "2022-11-28",
              "User-Agent":
                "MVX-Housing-System",
            },
            body:
              JSON.stringify(
                dispatchPayload
              ),
          }
        );
    } catch (error) {
      App.logError(
        "rollback_retry_dispatch_network_uncertain",
        error,
        {
          restore_execution_id:
            restoreExecutionId,
        }
      );

      await ctx.env.OPS_DB.prepare(`
        UPDATE restore_execution_journal
        SET
          rollback_recovery_status =
            'retry_dispatch_uncertain',
          rollback_recovery_checked_at = ?,
          updated_at = ?
        WHERE restore_execution_id = ?
          AND status = 'rollback_required'
          AND rollback_status = 'dispatching'
          AND rollback_retry_attempt = 1
          AND previous_rollback_github_run_id = ?
          AND rollback_github_run_id IS NULL
      `)
        .bind(
          claimedAt,
          claimedAt,
          restoreExecutionId,
          String(
            rollbackGithubRunId
          )
        )
        .run();

      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_rollback_retry_dispatch",
          targetType:
            "restore_execution",
          targetId:
            String(
              restoreExecutionId
            ),
          result:
            "uncertain",
          details: {
            previous_github_run_id:
              String(
                rollbackGithubRunId
              ),
            retry_attempt: 1,
            authorization_consumed:
              true,
            network_ambiguity:
              true,
            destructive_rollback_started_by_worker:
              false,
          },
        }
      );

      return {
        ok: false,
        error:
          "rollback_retry_dispatch_uncertain",
        restore_execution_id:
          restoreExecutionId,
        rollback_status:
          "dispatching",
        retry_attempt: 1,
        authorization_consumed:
          true,
        retry_dispatch_uncertain:
          true,
        retry_again_prohibited:
          true,
      };
    }

    if (!dispatchResponse.ok) {
      const githubErrorText =
        await dispatchResponse
          .text()
          .catch(() => "");

      // GitHub definitively rejected the dispatch. Restore the exact
      // pre-claim safe-control state, including the original run id and
      // the still-valid authorization. No retry attempt is consumed.
      const rollbackAt =
        new Date().toISOString();

      await ctx.env.OPS_DB.prepare(`
        UPDATE restore_execution_journal
        SET
          rollback_github_run_id =
            previous_rollback_github_run_id,
          previous_rollback_github_run_id =
            NULL,
          rollback_retry_attempt = 0,
          rollback_retry_consumed_at = NULL,
          rollback_retry_dispatch_requested_at =
            NULL,
          rollback_status = 'required',
          rollback_recovery_status =
            'retry_dispatch_rejected',
          rollback_recovery_checked_at = ?,
          rollback_recovery_action =
            'safe_control_reset',
          rollback_recovery_action_at = ?,
          rollback_recovery_action_by = ?,
          updated_at = ?
        WHERE restore_execution_id = ?
          AND status = 'rollback_required'
          AND rollback_status = 'dispatching'
          AND rollback_retry_attempt = 1
          AND previous_rollback_github_run_id = ?
          AND rollback_github_run_id IS NULL
      `)
        .bind(
          rollbackAt,
          rollbackAt,
          admin.user_id,
          rollbackAt,
          restoreExecutionId,
          String(
            rollbackGithubRunId
          )
        )
        .run();

      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_rollback_retry_dispatch",
          targetType:
            "restore_execution",
          targetId:
            String(
              restoreExecutionId
            ),
          result:
            "rejected",
          details: {
            github_http_status:
              dispatchResponse.status,
            github_error:
              githubErrorText
                ? githubErrorText.slice(
                    0,
                    500
                  )
                : null,
            previous_github_run_id:
              String(
                rollbackGithubRunId
              ),
            claim_rolled_back:
              true,
            retry_attempt_consumed:
              false,
            destructive_rollback_started_by_worker:
              false,
          },
        }
      );

      return {
        ok: false,
        error:
          "rollback_retry_dispatch_rejected",
        github_http_status:
          dispatchResponse.status,
        restore_execution_id:
          restoreExecutionId,
        rollback_status:
          "required",
        retry_attempt: 0,
        authorization_consumed:
          false,
        claim_rolled_back:
          true,
      };
    }

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.restore_rollback_retry_dispatch",
        targetType:
          "restore_execution",
        targetId:
          String(
            restoreExecutionId
          ),
        result:
          "accepted",
        details: {
          previous_github_run_id:
            String(
              rollbackGithubRunId
            ),
          retry_attempt: 1,
          authorization_consumed:
            true,
          github_http_status:
            dispatchResponse.status,
          destructive_rollback_started_by_worker:
            false,
        },
      }
    );

    return {
      ok: true,
      mode:
        "rollback_retry_dispatch",
      restore_execution_id:
        restoreExecutionId,
      rollback_status:
        "dispatching",
      retry_attempt: 1,
      authorization_consumed:
        true,
      previous_github_run_id:
        String(
          rollbackGithubRunId
        ),
      rollback_github_run_id:
        null,
      github_dispatch_accepted:
        true,
      destructive_rollback_started_by_worker:
        false,
      retry_again_prohibited:
        true,
    };
  }
);


// =========================
// ADMIN AUTHORIZE ONE EXPLICIT ROLLBACK RETRY
// Stage 2I-SR14F-D5B-2I
//
// Authorization only. This endpoint does NOT dispatch GitHub Actions,
// does NOT clear rollback_github_run_id, does NOT change rollback_status,
// and does NOT execute D1 Time Travel. It creates a single short-lived
// authorization marker only after a prior safe_control_reset and a fresh
// proof that the previous rollback run completed unsuccessfully before any
// destructive rollback stage started.
// =========================
Router.register(
  "POST",
  "/api/admin/restore/rollback/retry/authorize",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const authorizeLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-restore-rollback-retry-authorize",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_RESTORE_ROLLBACK_RETRY_AUTHORIZE_LIMIT,
      });

    if (!authorizeLimit.allowed) {
      return SecurityRateLimit.response(
        authorizeLimit
      );
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const restoreExecutionId =
      normalizePositiveInteger(
        body.restore_execution_id
      );

    const currentPassword =
      typeof body.current_password ===
        "string"
        ? body.current_password
        : "";

    const confirmationPhrase =
      typeof body.confirmation_phrase ===
        "string"
        ? body.confirmation_phrase.trim()
        : "";

    if (!restoreExecutionId) {
      return {
        error:
          "invalid_restore_execution_id"
      };
    }

    if (
      !currentPassword ||
      currentPassword.length > 1024
    ) {
      return {
        error:
          "current_password_required"
      };
    }

    const expectedConfirmationPhrase =
      `AUTHORIZE ROLLBACK RETRY ${restoreExecutionId}`;

    if (
      confirmationPhrase !==
      expectedConfirmationPhrase
    ) {
      return {
        error:
          "rollback_retry_authorization_confirmation_phrase_incorrect",
        required_confirmation_phrase:
          expectedConfirmationPhrase,
      };
    }

    if (!ctx.env?.OPS_DB) {
      return {
        error:
          "ops_database_not_configured"
      };
    }

    const journal =
      await ctx.env.OPS_DB.prepare(`
        SELECT
          restore_execution_id,
          status,
          rollback_status,
          rollback_github_run_id,
          rollback_recovery_action,
          rollback_retry_authorized_at,
          rollback_retry_authorization_expires_at,
          rollback_retry_attempt,
          previous_rollback_github_run_id,
          main_rollback_bookmark,
          pii_rollback_bookmark,
          main_rollback_status,
          pii_rollback_status,
          rollback_schema_status,
          rollback_verify_status
        FROM restore_execution_journal
        WHERE restore_execution_id = ?
        LIMIT 1
      `)
        .bind(
          restoreExecutionId
        )
        .first();

    if (!journal) {
      return {
        error:
          "restore_execution_journal_not_found"
      };
    }

    if (
      String(journal.status || "") !==
        "rollback_required" ||
      String(
        journal.rollback_status || ""
      ) !== "required" ||
      String(
        journal.rollback_recovery_action ||
        ""
      ) !== "safe_control_reset"
    ) {
      return {
        error:
          "rollback_retry_authorization_not_applicable",
        restore_status:
          journal.status || null,
        rollback_status:
          journal.rollback_status || null,
        recovery_action:
          journal.rollback_recovery_action ||
          null,
      };
    }

    const retryAttempt =
      Number(
        journal.rollback_retry_attempt ||
        0
      );

    if (
      !Number.isInteger(retryAttempt) ||
      retryAttempt !== 0
    ) {
      return {
        error:
          "rollback_retry_attempt_limit_reached",
        retry_attempt:
          Number.isFinite(retryAttempt)
            ? retryAttempt
            : null,
        retry_prohibited:
          true,
      };
    }

    if (
      journal.previous_rollback_github_run_id
    ) {
      return {
        error:
          "rollback_retry_history_already_initialized",
        retry_prohibited:
          true,
      };
    }

    const existingExpiresAt =
      journal.rollback_retry_authorization_expires_at
        ? String(
            journal.rollback_retry_authorization_expires_at
          )
        : null;

    if (
      existingExpiresAt &&
      Number.isFinite(
        Date.parse(existingExpiresAt)
      ) &&
      Date.parse(existingExpiresAt) >
        Date.now()
    ) {
      return {
        error:
          "rollback_retry_authorization_already_active",
        expires_at:
          existingExpiresAt,
      };
    }

    const rollbackGithubRunId =
      normalizePositiveInteger(
        journal.rollback_github_run_id
      );

    if (!rollbackGithubRunId) {
      return {
        error:
          "rollback_github_run_id_missing",
        retry_prohibited:
          true,
      };
    }

    const anyRollbackStageStarted =
      Boolean(
        journal.main_rollback_status ||
        journal.pii_rollback_status ||
        journal.rollback_schema_status ||
        journal.rollback_verify_status
      );

    const destructiveProgressDetected =
      Boolean(
        journal.main_rollback_bookmark ||
        journal.pii_rollback_bookmark
      );

    if (
      anyRollbackStageStarted ||
      destructiveProgressDetected
    ) {
      return {
        error:
          "rollback_retry_authorization_progress_detected",
        destructive_progress_detected:
          destructiveProgressDetected,
        rollback_stage_started:
          anyRollbackStageStarted,
        retry_prohibited:
          true,
      };
    }

    const githubLookup =
      await getGitHubRollbackRunById(
        ctx.env,
        rollbackGithubRunId
      );

    if (!githubLookup.configured) {
      return {
        error:
          githubLookup.error ||
          "github_rollback_not_configured",
        retry_prohibited:
          true,
      };
    }

    if (githubLookup.error) {
      return {
        error:
          "rollback_retry_authorization_github_lookup_failed",
        github_error:
          githubLookup.error,
        retry_prohibited:
          true,
      };
    }

    if (
      !githubLookup.found ||
      !githubLookup.run
    ) {
      return {
        error:
          "rollback_retry_authorization_github_run_not_found",
        retry_prohibited:
          true,
      };
    }

    const githubRunStatus =
      githubLookup.run.status
        ? String(
            githubLookup.run.status
          )
        : null;

    const githubRunConclusion =
      githubLookup.run.conclusion
        ? String(
            githubLookup.run.conclusion
          )
        : null;

    if (
      githubRunStatus !==
        "completed" ||
      !githubRunConclusion ||
      githubRunConclusion ===
        "success"
    ) {
      return {
        error:
          "rollback_retry_authorization_previous_failure_not_proven",
        github_run_status:
          githubRunStatus,
        github_run_conclusion:
          githubRunConclusion,
        retry_prohibited:
          true,
      };
    }

    const passwordLimitKey =
      `user:${admin.user_id}`;

    const passwordLimitCheck =
      await SecurityRateLimit.check({
        env: ctx.env,
        scope:
          "admin-restore-password-failure",
        key:
          passwordLimitKey,
        windowSeconds:
          ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT
            .windowSeconds,
      });

    if (!passwordLimitCheck.allowed) {
      return SecurityRateLimit.response(
        passwordLimitCheck
      );
    }

    const user =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          password_hash,
          is_active
        FROM users
        WHERE id = ?
        LIMIT 1
      `)
        .bind(
          admin.user_id
        )
        .first();

    if (
      !user ||
      Number(user.is_active) !== 1
    ) {
      return {
        error:
          "user_not_found_or_inactive"
      };
    }

    const passwordCheck =
      await verifyPassword(
        currentPassword,
        user.password_hash || ""
      );

    if (!passwordCheck.ok) {
      const failureResult =
        await SecurityRateLimit.recordFailure({
          env: ctx.env,
          scope:
            "admin-restore-password-failure",
          key:
            passwordLimitKey,
          ...ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT,
        });

      if (!failureResult.allowed) {
        return SecurityRateLimit.response(
          failureResult
        );
      }

      return {
        error:
          "current_password_incorrect"
      };
    }

    await SecurityRateLimit.clear({
      env: ctx.env,
      scope:
        "admin-restore-password-failure",
      key:
        passwordLimitKey,
    });

    const authorizedAt =
      new Date();

    const expiresAt =
      new Date(
        authorizedAt.getTime() +
        ROLLBACK_RETRY_AUTHORIZATION_TTL_MINUTES *
          60 *
          1000
      );

    const authorizedAtIso =
      authorizedAt.toISOString();

    const expiresAtIso =
      expiresAt.toISOString();

    const authorizationResult =
      await ctx.env.OPS_DB.prepare(`
        UPDATE restore_execution_journal
        SET
          rollback_retry_authorized_at = ?,
          rollback_retry_authorized_by = ?,
          rollback_retry_authorization_expires_at = ?,
          rollback_recovery_status =
            'retry_authorized',
          rollback_recovery_checked_at = ?,
          updated_at = ?
        WHERE restore_execution_id = ?
          AND status = 'rollback_required'
          AND rollback_status = 'required'
          AND rollback_recovery_action =
            'safe_control_reset'
          AND rollback_github_run_id = ?
          AND COALESCE(
            rollback_retry_attempt,
            0
          ) = 0
          AND previous_rollback_github_run_id IS NULL
          AND main_rollback_bookmark IS NULL
          AND pii_rollback_bookmark IS NULL
          AND main_rollback_status IS NULL
          AND pii_rollback_status IS NULL
          AND rollback_schema_status IS NULL
          AND rollback_verify_status IS NULL
          AND (
            rollback_retry_authorization_expires_at IS NULL
            OR rollback_retry_authorization_expires_at <= ?
          )
      `)
        .bind(
          authorizedAtIso,
          admin.user_id,
          expiresAtIso,
          authorizedAtIso,
          authorizedAtIso,
          restoreExecutionId,
          String(
            rollbackGithubRunId
          ),
          authorizedAtIso
        )
        .run();

    if (
      Number(
        authorizationResult?.meta?.changes ||
        0
      ) !== 1
    ) {
      return {
        error:
          "rollback_retry_authorization_failed",
        retry_prohibited:
          true,
      };
    }

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.restore_rollback_retry_authorize",
        targetType:
          "restore_execution",
        targetId:
          String(
            restoreExecutionId
          ),
        result:
          "success",
        details: {
          previous_github_run_id:
            String(
              rollbackGithubRunId
            ),
          previous_github_run_status:
            githubRunStatus,
          previous_github_run_conclusion:
            githubRunConclusion,
          authorization_ttl_minutes:
            ROLLBACK_RETRY_AUTHORIZATION_TTL_MINUTES,
          authorization_expires_at:
            expiresAtIso,
          rollback_status_changed:
            false,
          rollback_github_run_id_changed:
            false,
          retry_attempt_changed:
            false,
          destructive_rollback_started_by_worker:
            false,
          retry_dispatched:
            false,
        },
      }
    );

    return {
      ok: true,
      mode:
        "rollback_retry_authorization_only",
      restore_execution_id:
        restoreExecutionId,
      rollback_status:
        "required",
      previous_github_run_id:
        String(
          rollbackGithubRunId
        ),
      authorized_at:
        authorizedAtIso,
      expires_at:
        expiresAtIso,
      ttl_minutes:
        ROLLBACK_RETRY_AUTHORIZATION_TTL_MINUTES,
      retry_attempt:
        0,
      retry_dispatch_enabled:
        false,
      rollback_github_run_id_changed:
        false,
      destructive_rollback_started:
        false,
      retry_dispatched:
        false,
    };
  }
);


// =========================
// ADMIN SAFE CONTROL RESET AFTER PRE-DESTRUCTIVE ROLLBACK FAILURE
// Stage 2I-SR14F-D5B-2I
//
// This endpoint never starts or retries rollback. It is available only when
// a rollback workflow is proven to have completed unsuccessfully before any
// Main/PII rollback stage started. It changes only the control-state marker
// from failed -> required while deliberately preserving rollback_github_run_id
// and the failure evidence. Preserving the run id, plus the recovery-action
// lock, keeps rollback dispatch prohibited until a separate future recovery
// authorization is explicitly designed.
// =========================
Router.register(
  "POST",
  "/api/admin/restore/rollback/safe-control-reset",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const resetLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-restore-rollback-safe-reset",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_RESTORE_ROLLBACK_SAFE_RESET_LIMIT,
      });

    if (!resetLimit.allowed) {
      return SecurityRateLimit.response(
        resetLimit
      );
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const restoreExecutionId =
      normalizePositiveInteger(
        body.restore_execution_id
      );

    const currentPassword =
      typeof body.current_password ===
        "string"
        ? body.current_password
        : "";

    const confirmationPhrase =
      typeof body.confirmation_phrase ===
        "string"
        ? body.confirmation_phrase.trim()
        : "";

    if (!restoreExecutionId) {
      return {
        error:
          "invalid_restore_execution_id"
      };
    }

    if (
      !currentPassword ||
      currentPassword.length > 1024
    ) {
      return {
        error:
          "current_password_required"
      };
    }

    const expectedConfirmationPhrase =
      `RESET FAILED ROLLBACK CONTROL ${restoreExecutionId}`;

    if (
      confirmationPhrase !==
      expectedConfirmationPhrase
    ) {
      return {
        error:
          "rollback_safe_reset_confirmation_phrase_incorrect",
        required_confirmation_phrase:
          expectedConfirmationPhrase,
      };
    }

    if (!ctx.env?.OPS_DB) {
      return {
        error:
          "ops_database_not_configured"
      };
    }

    const journal =
      await ctx.env.OPS_DB.prepare(`
        SELECT
          restore_execution_id,
          status,
          rollback_status,
          rollback_github_run_id,
          main_rollback_bookmark,
          pii_rollback_bookmark,
          main_rollback_status,
          pii_rollback_status,
          rollback_schema_status,
          rollback_verify_status,
          rollback_recovery_status,
          rollback_recovery_action
        FROM restore_execution_journal
        WHERE restore_execution_id = ?
        LIMIT 1
      `)
        .bind(
          restoreExecutionId
        )
        .first();

    if (!journal) {
      return {
        error:
          "restore_execution_journal_not_found"
      };
    }

    if (
      String(journal.status || "") !==
        "rollback_required" ||
      String(
        journal.rollback_status || ""
      ) !== "failed"
    ) {
      return {
        error:
          "rollback_safe_reset_not_applicable",
        restore_status:
          journal.status || null,
        rollback_status:
          journal.rollback_status || null,
      };
    }

    const rollbackGithubRunId =
      normalizePositiveInteger(
        journal.rollback_github_run_id
      );

    if (!rollbackGithubRunId) {
      return {
        error:
          "rollback_github_run_id_missing",
        manual_review_required:
          true,
      };
    }

    const anyRollbackStageStarted =
      Boolean(
        journal.main_rollback_status ||
        journal.pii_rollback_status ||
        journal.rollback_schema_status ||
        journal.rollback_verify_status
      );

    const destructiveProgressDetected =
      Boolean(
        journal.main_rollback_bookmark ||
        journal.pii_rollback_bookmark
      );

    if (
      anyRollbackStageStarted ||
      destructiveProgressDetected
    ) {
      return {
        error:
          "rollback_safe_reset_progress_detected",
        manual_review_required:
          true,
        retry_prohibited:
          true,
      };
    }

    // Fresh GitHub run lookup is mandatory immediately before authorization.
    const githubLookup =
      await getGitHubRollbackRunById(
        ctx.env,
        rollbackGithubRunId
      );

    if (!githubLookup.configured) {
      return {
        error:
          githubLookup.error ||
          "github_rollback_not_configured",
        manual_review_required:
          true,
      };
    }

    if (githubLookup.error) {
      return {
        error:
          "rollback_safe_reset_github_lookup_failed",
        github_error:
          githubLookup.error,
        manual_review_required:
          true,
      };
    }

    if (
      !githubLookup.found ||
      !githubLookup.run
    ) {
      return {
        error:
          "rollback_safe_reset_github_run_not_found",
        manual_review_required:
          true,
      };
    }

    const githubRunStatus =
      githubLookup.run.status
        ? String(
            githubLookup.run.status
          )
        : null;

    const githubRunConclusion =
      githubLookup.run.conclusion
        ? String(
            githubLookup.run.conclusion
          )
        : null;

    if (
      githubRunStatus !==
        "completed" ||
      !githubRunConclusion ||
      githubRunConclusion ===
        "success"
    ) {
      return {
        error:
          "rollback_safe_reset_github_failure_not_proven",
        github_run_status:
          githubRunStatus,
        github_run_conclusion:
          githubRunConclusion,
        manual_review_required:
          true,
      };
    }

    // Re-verify the administrator's current password.
    const passwordLimitKey =
      `user:${admin.user_id}`;

    const passwordLimitCheck =
      await SecurityRateLimit.check({
        env: ctx.env,
        scope:
          "admin-restore-password-failure",
        key:
          passwordLimitKey,
        windowSeconds:
          ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT
            .windowSeconds,
      });

    if (!passwordLimitCheck.allowed) {
      return SecurityRateLimit.response(
        passwordLimitCheck
      );
    }

    const user =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          password_hash,
          is_active
        FROM users
        WHERE id = ?
        LIMIT 1
      `)
        .bind(
          admin.user_id
        )
        .first();

    if (
      !user ||
      Number(user.is_active) !== 1
    ) {
      return {
        error:
          "user_not_found_or_inactive"
      };
    }

    const passwordCheck =
      await verifyPassword(
        currentPassword,
        user.password_hash || ""
      );

    if (!passwordCheck.ok) {
      const failureResult =
        await SecurityRateLimit.recordFailure({
          env: ctx.env,
          scope:
            "admin-restore-password-failure",
          key:
            passwordLimitKey,
          ...ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT,
        });

      if (!failureResult.allowed) {
        return SecurityRateLimit.response(
          failureResult
        );
      }

      return {
        error:
          "current_password_incorrect"
      };
    }

    await SecurityRateLimit.clear({
      env: ctx.env,
      scope:
        "admin-restore-password-failure",
      key:
        passwordLimitKey,
    });

    const resetAt =
      new Date().toISOString();

    // Atomic authorization repeats every safety guard. The GitHub run id is
    // deliberately preserved, so existing dispatch guards continue to block
    // any retry after this control reset.
    const resetResult =
      await ctx.env.OPS_DB.prepare(`
        UPDATE restore_execution_journal
        SET
          rollback_status = 'required',
          rollback_recovery_status =
            'safe_control_reset',
          rollback_recovery_checked_at = ?,
          rollback_recovery_action =
            'safe_control_reset',
          rollback_recovery_action_at = ?,
          rollback_recovery_action_by = ?,
          updated_at = ?
        WHERE restore_execution_id = ?
          AND status = 'rollback_required'
          AND rollback_status = 'failed'
          AND rollback_github_run_id = ?
          AND main_rollback_bookmark IS NULL
          AND pii_rollback_bookmark IS NULL
          AND main_rollback_status IS NULL
          AND pii_rollback_status IS NULL
          AND rollback_schema_status IS NULL
          AND rollback_verify_status IS NULL
      `)
        .bind(
          resetAt,
          resetAt,
          admin.user_id,
          resetAt,
          restoreExecutionId,
          String(
            rollbackGithubRunId
          )
        )
        .run();

    if (
      Number(
        resetResult?.meta?.changes ||
        0
      ) !== 1
    ) {
      return {
        error:
          "rollback_safe_reset_authorization_failed",
        manual_review_required:
          true,
      };
    }

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.restore_rollback_safe_control_reset",
        targetType:
          "restore_execution",
        targetId:
          String(
            restoreExecutionId
          ),
        result:
          "success",
        details: {
          previous_rollback_status:
            "failed",
          new_rollback_status:
            "required",
          github_run_id:
            String(
              rollbackGithubRunId
            ),
          github_run_status:
            githubRunStatus,
          github_run_conclusion:
            githubRunConclusion,
          destructive_progress_detected:
            false,
          rollback_stage_started:
            false,
          rollback_github_run_id_preserved:
            true,
          destructive_rollback_started_by_worker:
            false,
          retry_started:
            false,
          retry_prohibited:
            true,
        },
      }
    );

    return {
      ok: true,
      mode:
        "rollback_safe_control_reset",
      restore_execution_id:
        restoreExecutionId,
      rollback_status:
        "required",
      recovery_status:
        "safe_control_reset",
      rollback_github_run_id:
        String(
          rollbackGithubRunId
        ),
      rollback_github_run_id_preserved:
        true,
      destructive_progress_detected:
        false,
      rollback_stage_started:
        false,
      destructive_rollback_started:
        false,
      retry_started:
        false,
      retry_prohibited:
        true,
      future_retry_requires_separate_authorization:
        true,
    };
  }
);


// =========================
// ADMIN DISPATCH CONTROLLED ROLLBACK
// Stage 2I-SR14F-D5B-2H
//
// Security barriers:
// - administrator authorization;
// - dedicated rate limit;
// - exact restore_execution_id;
// - exact confirmation phrase;
// - current-password re-verification;
// - independent OPS_DB journal must require rollback;
// - both protected previous bookmarks must exist;
// - rollback must not already have been dispatched;
// - atomic required -> dispatching claim prevents duplicate dispatch.
//
// The Worker itself performs NO D1 restore. It only dispatches the dedicated
// GitHub rollback workflow, which performs the protected Time Travel actions.
// =========================
Router.register(
  "POST",
  "/api/admin/restore/rollback/dispatch",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const dispatchLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-restore-rollback-dispatch",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_RESTORE_ROLLBACK_DISPATCH_LIMIT,
      });

    if (!dispatchLimit.allowed) {
      return SecurityRateLimit.response(
        dispatchLimit
      );
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const restoreExecutionId =
      normalizePositiveInteger(
        body.restore_execution_id
      );

    const currentPassword =
      typeof body.current_password ===
        "string"
        ? body.current_password
        : "";

    const confirmationPhrase =
      typeof body.confirmation_phrase ===
        "string"
        ? body.confirmation_phrase.trim()
        : "";

    if (!restoreExecutionId) {
      return {
        error:
          "invalid_restore_execution_id"
      };
    }

    if (
      !currentPassword ||
      currentPassword.length > 1024
    ) {
      return {
        error:
          "current_password_required"
      };
    }

    const expectedConfirmationPhrase =
      `ROLLBACK PRODUCTION EXECUTION ${restoreExecutionId}`;

    if (
      confirmationPhrase !==
      expectedConfirmationPhrase
    ) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_rollback_dispatch",
          targetType:
            "restore_execution",
          targetId:
            String(
              restoreExecutionId
            ),
          result:
            "failure",
          details: {
            failure_type:
              "confirmation_phrase_mismatch",
            destructive_rollback_started:
              false,
          },
        }
      );

      return {
        error:
          "rollback_confirmation_phrase_incorrect",
        required_confirmation_phrase:
          expectedConfirmationPhrase,
      };
    }

    if (!ctx.env?.OPS_DB) {
      return {
        error:
          "ops_database_not_configured"
      };
    }

    const github =
      getGitHubRollbackConfiguration(
        ctx.env
      );

    if (!github.ok) {
      return {
        error:
          github.error
      };
    }

    // First state read from the independent OPS database.
    const journal =
      await ctx.env.OPS_DB.prepare(`
        SELECT
          restore_execution_id,
          status,
          rollback_status,
          main_previous_bookmark,
          pii_previous_bookmark,
          rollback_github_run_id,
          rollback_recovery_action
        FROM restore_execution_journal
        WHERE restore_execution_id = ?
        LIMIT 1
      `)
        .bind(
          restoreExecutionId
        )
        .first();

    if (!journal) {
      return {
        error:
          "restore_execution_journal_not_found"
      };
    }

    if (
      String(journal.status || "") !==
        "rollback_required" ||
      String(
        journal.rollback_status || ""
      ) !== "required"
    ) {
      return {
        error:
          "rollback_not_required",
        restore_status:
          journal.status || null,
        rollback_status:
          journal.rollback_status || null,
      };
    }

    if (
      !journal.main_previous_bookmark ||
      !journal.pii_previous_bookmark
    ) {
      return {
        error:
          "rollback_previous_bookmarks_unavailable"
      };
    }

    if (
      journal.rollback_github_run_id
    ) {
      return {
        error:
          "rollback_already_dispatched",
        rollback_github_run_id:
          journal.rollback_github_run_id,
      };
    }

    if (
      String(
        journal.rollback_recovery_action ||
        ""
      ) === "safe_control_reset"
    ) {
      return {
        error:
          "rollback_retry_requires_separate_authorization",
        retry_prohibited:
          true,
      };
    }

    // Re-verify the administrator's current password before claiming the
    // rollback dispatch state.
    const passwordLimitKey =
      `user:${admin.user_id}`;

    const passwordLimitCheck =
      await SecurityRateLimit.check({
        env: ctx.env,
        scope:
          "admin-restore-password-failure",
        key:
          passwordLimitKey,
        windowSeconds:
          ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT
            .windowSeconds,
      });

    if (!passwordLimitCheck.allowed) {
      return SecurityRateLimit.response(
        passwordLimitCheck
      );
    }

    const user =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          password_hash,
          is_active
        FROM users
        WHERE id = ?
        LIMIT 1
      `)
        .bind(
          admin.user_id
        )
        .first();

    if (
      !user ||
      Number(user.is_active) !== 1
    ) {
      return {
        error:
          "user_not_found_or_inactive"
      };
    }

    const passwordCheck =
      await verifyPassword(
        currentPassword,
        user.password_hash || ""
      );

    if (!passwordCheck.ok) {
      const failureResult =
        await SecurityRateLimit.recordFailure({
          env: ctx.env,
          scope:
            "admin-restore-password-failure",
          key:
            passwordLimitKey,
          ...ADMIN_RESTORE_PASSWORD_FAILURE_LIMIT,
        });

      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_rollback_dispatch",
          targetType:
            "restore_execution",
          targetId:
            String(
              restoreExecutionId
            ),
          result:
            "failure",
          details: {
            failure_type:
              "password_incorrect",
            destructive_rollback_started:
              false,
          },
        }
      );

      if (!failureResult.allowed) {
        return SecurityRateLimit.response(
          failureResult
        );
      }

      return {
        error:
          "current_password_incorrect"
      };
    }

    await SecurityRateLimit.clear({
      env: ctx.env,
      scope:
        "admin-restore-password-failure",
      key:
        passwordLimitKey,
    });

    // Atomic dispatch claim in OPS_DB. Only one caller can move the row from
    // required -> dispatching. The GitHub workflow itself subsequently moves
    // dispatching -> running while recording its own run id.
    const claimedAt =
      new Date().toISOString();

    const claimResult =
      await ctx.env.OPS_DB.prepare(`
        UPDATE restore_execution_journal
        SET
          rollback_status = 'dispatching',
          rollback_dispatch_requested_at = ?,
          rollback_recovery_status = NULL,
          rollback_recovery_checked_at = NULL,
          updated_at = ?
        WHERE restore_execution_id = ?
          AND status = 'rollback_required'
          AND rollback_status = 'required'
          AND main_previous_bookmark IS NOT NULL
          AND pii_previous_bookmark IS NOT NULL
          AND rollback_github_run_id IS NULL
          AND COALESCE(
            rollback_recovery_action,
            ''
          ) <> 'safe_control_reset'
      `)
        .bind(
          claimedAt,
          claimedAt,
          restoreExecutionId
        )
        .run();

    if (
      Number(
        claimResult?.meta?.changes ||
        0
      ) !== 1
    ) {
      return {
        error:
          "rollback_dispatch_authorization_failed"
      };
    }

    const dispatchUrl =
      `https://api.github.com/repos/${encodeURIComponent(
        github.owner
      )}/${encodeURIComponent(
        github.repo
      )}/actions/workflows/${encodeURIComponent(
        github.workflow
      )}/dispatches`;

    let dispatchResponse;

    try {
      dispatchResponse =
        await fetch(
          dispatchUrl,
          {
            method: "POST",
            headers: {
              "Accept":
                "application/vnd.github+json",
              "Authorization":
                `Bearer ${github.token}`,
              "Content-Type":
                "application/json",
              "X-GitHub-Api-Version":
                "2022-11-28",
              "User-Agent":
                "MVX-Housing-System",
            },
            body:
              JSON.stringify({
                ref: "main",
                inputs: {
                  restore_execution_id:
                    String(
                      restoreExecutionId
                    ),
                  confirmation_phrase:
                    expectedConfirmationPhrase,
                },
              }),
          }
        );
    } catch (error) {
      // Network failure after dispatch submission is ambiguous: GitHub may
      // have accepted the workflow even though the Worker did not receive a
      // response. Keep "dispatching" to prevent an unsafe duplicate request.
      App.logError(
        "rollback_github_dispatch_uncertain",
        error,
        {
          restore_execution_id:
            restoreExecutionId,
        }
      );

      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_rollback_dispatch",
          targetType:
            "restore_execution",
          targetId:
            String(
              restoreExecutionId
            ),
          result:
            "failure",
          details: {
            failure_type:
              "github_dispatch_uncertain",
            rollback_status:
              "dispatching",
            duplicate_dispatch_blocked:
              true,
          },
        }
      );

      return {
        error:
          "rollback_dispatch_uncertain",
        restore_execution_id:
          restoreExecutionId,
        rollback_status:
          "dispatching",
        manual_verification_required:
          true,
      };
    }

    if (!dispatchResponse.ok) {
      const failedAt =
        new Date().toISOString();

      // A definitive non-2xx response means GitHub did not accept this
      // dispatch. Release the atomic claim so the administrator can correct
      // configuration/authentication and retry.
      await ctx.env.OPS_DB.prepare(`
        UPDATE restore_execution_journal
        SET
          rollback_status = 'required',
          updated_at = ?
        WHERE restore_execution_id = ?
          AND rollback_status = 'dispatching'
          AND rollback_github_run_id IS NULL
      `)
        .bind(
          failedAt,
          restoreExecutionId
        )
        .run();

      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_rollback_dispatch",
          targetType:
            "restore_execution",
          targetId:
            String(
              restoreExecutionId
            ),
          result:
            "failure",
          details: {
            failure_type:
              "github_dispatch_rejected",
            github_status:
              Number(
                dispatchResponse.status
              ),
            destructive_rollback_started:
              false,
          },
        }
      );

      return {
        error:
          "rollback_dispatch_failed",
        restore_execution_id:
          restoreExecutionId,
        github_status:
          Number(
            dispatchResponse.status
          ),
        rollback_status:
          "required",
      };
    }

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.restore_rollback_dispatch",
        targetType:
          "restore_execution",
        targetId:
          String(
            restoreExecutionId
          ),
        result:
          "success",
        details: {
          github_workflow:
            github.workflow,
          dispatch_accepted:
            true,
          rollback_status:
            "dispatching",
          destructive_rollback_started_by_worker:
            false,
        },
      }
    );

    return {
      ok: true,
      mode:
        "rollback_dispatch_accepted",
      restore_execution_id:
        restoreExecutionId,
      github_workflow:
        github.workflow,
      dispatch_accepted:
        true,
      rollback_status:
        "dispatching",
      destructive_rollback_started_by_worker:
        false,
      warning:
        "The dedicated GitHub rollback workflow has been dispatched. Maintenance remains controlled by the rollback workflow.",
    };
  }
);


// =========================
// ADMIN CANCEL RESTORE EXECUTION ARM
// Stage 2I-SR14F-D5A
//
// Cancels only the administrator's own still-live arm.
// No restore execution is performed.
// =========================
Router.register(
  "POST",
  "/api/admin/restore/arm/cancel",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const armId =
      normalizePositiveInteger(
        body.arm_id
      );

    if (!armId) {
      return {
        error:
          "invalid_restore_execution_arm_id"
      };
    }

    await expireRestoreExecutionArms(
      ctx.env,
      admin.user_id
    );

    const nowIso =
      new Date().toISOString();

    const updateResult =
      await ctx.env.DB.prepare(`
        UPDATE restore_execution_arms
        SET
          status = 'cancelled',
          cancelled_at = ?,
          updated_at = ?
        WHERE id = ?
          AND armed_by = ?
          AND status = 'armed'
          AND datetime(expires_at) > datetime(?)
      `)
        .bind(
          nowIso,
          nowIso,
          armId,
          admin.user_id,
          nowIso
        )
        .run();

    if (
      Number(
        updateResult?.meta?.changes ||
        0
      ) !== 1
    ) {
      return {
        error:
          "restore_execution_arm_not_active"
      };
    }

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.restore_execution_arm_cancel",
        targetType:
          "restore_execution_arm",
        targetId:
          String(armId),
        result:
          "success",
        details: {
          restore_execution_enabled:
            false,
        },
      }
    );

    return {
      ok: true,
      restore_execution_started:
        false,
      restore_execution_enabled:
        false,
      destructive_operations_exposed:
        false,
    };
  }
);


// =========================
// ADMIN CANCEL PROTECTED RESTORE REQUEST
// Stage 2I-SR14F-B
//
// Cancellation is deliberately non-destructive. It can only revoke
// the requesting administrator's own still-pending intent record.
// No restore execution, Cloudflare write, MEGA write, or R2 write
// is performed by this route.
// =========================
Router.register(
  "POST",
  "/api/admin/restore/cancel",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const cancelLimit =
      await SecurityRateLimit.consume({
        env: ctx.env,
        scope:
          "admin-restore-cancel",
        key:
          `user:${admin.user_id}`,
        ...ADMIN_RESTORE_CANCEL_LIMIT,
      });

    if (!cancelLimit.allowed) {
      return SecurityRateLimit.response(
        cancelLimit
      );
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const restoreRequestId =
      normalizePositiveInteger(
        body.restore_request_id
      );

    if (!restoreRequestId) {
      return {
        error:
          "invalid_restore_request_id"
      };
    }

    await ensureRestoreRequestSchema(
      ctx.env
    );

    // Move an already elapsed request to 'expired' first. This keeps
    // cancellation semantics strict: only a live pending request can
    // become cancelled.
    await expireRestoreRequests(
      ctx.env,
      admin.user_id
    );

    const existingRequest =
      await getRestoreRequestById(
        ctx.env,
        restoreRequestId,
        admin.user_id
      );

    if (
      !existingRequest ||
      existingRequest.status !==
        "pending"
    ) {
      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_request_cancel",
          targetType:
            "restore_request",
          targetId:
            String(
              restoreRequestId
            ),
          result:
            "failure",
          details: {
            failure_type:
              "request_not_active",
            restore_execution_enabled:
              false,
          },
        }
      );

      return {
        error:
          "restore_request_not_active"
      };
    }

    const nowIso =
      new Date().toISOString();

    const updateResult =
      await ctx.env.DB.prepare(`
        UPDATE restore_requests
        SET
          status = 'cancelled',
          cancelled_at = ?,
          updated_at = ?
        WHERE id = ?
          AND requested_by = ?
          AND status = 'pending'
          AND datetime(expires_at) >
            datetime(?)
      `)
        .bind(
          nowIso,
          nowIso,
          restoreRequestId,
          admin.user_id,
          nowIso
        )
        .run();

    if (
      Number(
        updateResult?.meta?.changes ||
        0
      ) !== 1
    ) {
      // A race or expiry between the read and update must never turn
      // into a successful-looking cancellation.
      await expireRestoreRequests(
        ctx.env,
        admin.user_id
      );

      await SecurityAudit.recordSafe(
        ctx,
        {
          actorUserId:
            admin.user_id,
          action:
            "admin.restore_request_cancel",
          targetType:
            "restore_request",
          targetId:
            String(
              restoreRequestId
            ),
          result:
            "failure",
          details: {
            failure_type:
              "request_not_active",
            restore_execution_enabled:
              false,
          },
        }
      );

      return {
        error:
          "restore_request_not_active"
      };
    }

    const cancelledRequest =
      await getRestoreRequestById(
        ctx.env,
        restoreRequestId,
        admin.user_id
      );

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.restore_request_cancel",
        targetType:
          "restore_request",
        targetId:
          String(
            restoreRequestId
          ),
        details: {
          restore_type:
            cancelledRequest
              ?.restore_type ||
            existingRequest
              .restore_type,
          backup_run_id:
            cancelledRequest
              ?.backup_run_id ||
            existingRequest
              .backup_run_id,
          restore_execution_enabled:
            false,
        },
      }
    );

    return {
      ok: true,
      restore_execution_started:
        false,
      restore_execution_enabled:
        false,
      request:
        cancelledRequest,
    };
  }
);

// =========================
// ADMIN WATER REPORTING SETTINGS
// =========================
Router.register(
  "GET",
  "/api/admin/water-reporting-settings",
  async (ctx) => {
    const admin = await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    await syncWaterReportingPeriodStatuses(ctx.env);

    const settings = await getWaterReportingSettings(ctx.env);

    const managedMonth = await resolveManagedWaterReportingMonth(
      ctx.env,
      settings.timezone
    );

    const calculatedPeriod = calculateWaterReportingPeriod({
      year: managedMonth.year,
      month: managedMonth.month,
      daysBeforeMonthEnd: Number(
        settings.days_before_month_end
      ),
      daysAfterMonthEnd: Number(
        settings.days_after_month_end
      ),
      timeZone: settings.timezone,
    });

    return {
      ok: true,
      settings,
      managed_period: managedMonth.existing_period,
      calculated_period: calculatedPeriod,
    };
  }
);

Router.register(
  "POST",
  "/api/admin/water-reporting-settings",
  async (ctx) => {
    const admin = await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const body = await ctx.request
      .json()
      .catch(() => ({}));

    const daysBeforeMonthEnd = Number(
      body.days_before_month_end
    );

    const daysAfterMonthEnd = Number(
      body.days_after_month_end
    );

    const timeZone = String(
      body.timezone || DEFAULT_WATER_REPORTING_TIMEZONE
    ).trim();

    if (
      !Number.isInteger(daysBeforeMonthEnd) ||
      daysBeforeMonthEnd < 0 ||
      daysBeforeMonthEnd > 31
    ) {
      return {
        error: "invalid_days_before_month_end"
      };
    }

    if (
      !Number.isInteger(daysAfterMonthEnd) ||
      daysAfterMonthEnd < 0 ||
      daysAfterMonthEnd > 31
    ) {
      return {
        error: "invalid_days_after_month_end"
      };
    }

    try {
      new Intl.DateTimeFormat("en-US", {
        timeZone,
      }).format(new Date());
    } catch (error) {
      return {
        error: "invalid_water_reporting_timezone"
      };
    }

    await ensureWaterReportingSettingsTable(ctx.env);

    let periodResult;

    try {
      periodResult = await upsertManagedWaterReportingPeriod({
        env: ctx.env,
        adminUserId: admin.user_id,
        daysBeforeMonthEnd,
        daysAfterMonthEnd,
        timeZone,
      });
    } catch (error) {
      const message = String(error?.message || error);

      // Only the deliberate SQL gate inside the Admin batch
      // is classified as a business write conflict.
      // Unexpected D1 errors must reach App.handle().
      const isPeriodWriteConflict =
        /CHECK constraint failed:\s*id\s*=\s*1\s*:/.test(
          message
        ) &&
        message.includes("SQLITE_CONSTRAINT_CHECK");

      if (!isPeriodWriteConflict) {
        throw error;
      }

      return {
        ok: false,
        error: "water_reporting_period_write_conflict",
      };
    }

    if (!periodResult.ok) {
      return periodResult;
    }


    return {
      ok: true,
      settings: await getWaterReportingSettings(ctx.env),
      period_result: periodResult,
    };
  }
);

// =========================
// ADMIN WATER READING ENTRY PERIODS
// Current open period + latest closed period
// =========================
Router.register(
  "GET",
  "/api/admin/water-reading-entry-periods",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const syncResult =
      await syncWaterReportingPeriodStatuses(
        ctx.env
      );

    if (syncResult.skipped || !syncResult.ok) {
      return {
        ok: false,
        error: syncResult.reason ||
          "water_reporting_lifecycle_unavailable",
        open_period: null,
        latest_closed_period: null,
      };
    }

    const nowIso =
      new Date().toISOString();

    const openPeriod =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          period_year,
          period_month,
          status,
          collection_opens_at,
          collection_closes_at
        FROM water_reporting_periods
        WHERE status = 'open'
          AND datetime(?) >=
            datetime(collection_opens_at)
          AND datetime(?) <=
            datetime(collection_closes_at)
        ORDER BY
          period_year DESC,
          period_month DESC
        LIMIT 1
      `)
        .bind(
          nowIso,
          nowIso
        )
        .first();

    const latestClosedPeriod =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          period_year,
          period_month,
          status,
          collection_opens_at,
          collection_closes_at
        FROM water_reporting_periods
        WHERE status = 'closed'
        ORDER BY
          period_year DESC,
          period_month DESC
        LIMIT 1
      `)
        .first();

    const periods = [];

    if (openPeriod) {
      periods.push(openPeriod);
    }

    if (
      latestClosedPeriod &&
      !periods.some(
        (period) =>
          Number(period.id) ===
          Number(
            latestClosedPeriod.id
          )
      )
    ) {
      periods.push(
        latestClosedPeriod
      );
    }

    return {
      ok: true,
      periods,
    };
  }
);

// =========================
// ADMIN SUBMIT WATER READING
// Open period or latest closed period only
// =========================
Router.register(
  "POST",
  "/api/admin/submit-water-reading",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    await syncWaterReportingPeriodStatuses(
      ctx.env
    );

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const meterId =
      Number(body.meter_id);

    const readingValue =
      Number(body.reading_value);

    const reportingPeriodId =
      Number(
        body.reporting_period_id
      );

    const readingDate =
      String(
        body.reading_date || ""
      ).trim();

    const submissionSource =
      String(
        body.submission_source || ""
      )
        .trim()
        .toLowerCase();

    const sourceNote =
      String(
        body.source_note || ""
      ).trim();

    const confirmClosedPeriod =
      body.confirm_closed_period ===
        true;

    const allowedSources = [
      "paper_note",
      "email",
      "phone",
      "admin_manual",
    ];

    if (
      !Number.isInteger(meterId) ||
      meterId <= 0
    ) {
      return {
        error: "invalid_meter_id"
      };
    }

    if (
      !Number.isInteger(
        readingValue
      ) ||
      readingValue < 0
    ) {
      return {
        error:
          "invalid_reading_value"
      };
    }

    if (
      !Number.isInteger(
        reportingPeriodId
      ) ||
      reportingPeriodId <= 0
    ) {
      return {
        error:
          "invalid_reporting_period_id"
      };
    }

    if (
      !isValidIsoDate(
        readingDate
      )
    ) {
      return {
        error:
          "invalid_reading_date"
      };
    }

    if (
      !allowedSources.includes(
        submissionSource
      )
    ) {
      return {
        error:
          "invalid_submission_source"
      };
    }

    if (!sourceNote) {
      return {
        error: "missing_source_note"
      };
    }

    const nowIso =
      new Date().toISOString();

    const openPeriod =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          period_year,
          period_month,
          status,
          collection_opens_at,
          collection_closes_at
        FROM water_reporting_periods
        WHERE status = 'open'
          AND datetime(?) >=
            datetime(collection_opens_at)
          AND datetime(?) <=
            datetime(collection_closes_at)
        ORDER BY
          period_year DESC,
          period_month DESC
        LIMIT 1
      `)
        .bind(
          nowIso,
          nowIso
        )
        .first();

    const latestClosedPeriod =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          period_year,
          period_month,
          status,
          collection_opens_at,
          collection_closes_at
        FROM water_reporting_periods
        WHERE status = 'closed'
        ORDER BY
          period_year DESC,
          period_month DESC
        LIMIT 1
      `)
        .first();

    const availablePeriods = [
      openPeriod,
      latestClosedPeriod,
    ].filter(Boolean);

    const selectedPeriod =
      availablePeriods.find(
        (period) =>
          Number(period.id) ===
          reportingPeriodId
      );

    if (!selectedPeriod) {
      return {
        error:
          "reporting_period_not_available_for_admin_entry"
      };
    }

    if (
      selectedPeriod.status ===
        "closed" &&
      !confirmClosedPeriod
    ) {
      return {
        error:
          "closed_period_confirmation_required"
      };
    }

    const expectedPrefix =
      `${selectedPeriod.period_year}-${String(
        selectedPeriod.period_month
      ).padStart(2, "0")}-`;

    if (
      !readingDate.startsWith(
        expectedPrefix
      )
    ) {
      return {
        error:
          "reading_date_outside_reporting_month"
      };
    }

    const meter =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          active
        FROM water_meters
        WHERE id = ?
      `)
        .bind(meterId)
        .first();

    if (
      !meter ||
      Number(meter.active) !== 1
    ) {
      return {
        error:
          "meter_not_found_or_inactive"
      };
    }

    const existingReading =
      await ctx.env.DB.prepare(`
        SELECT id
        FROM water_meter_readings
        WHERE meter_id = ?
          AND reporting_period_id = ?
          AND status = 'active'
        ORDER BY id DESC
        LIMIT 1
      `)
        .bind(
          meterId,
          selectedPeriod.id
        )
        .first();

    if (existingReading) {
      return {
        error:
          "reading_already_submitted_for_period"
      };
    }

    const result =
      await ctx.env.DB.prepare(`
        INSERT INTO water_meter_readings (
          meter_id,
          reading_value,
          reading_date,
          submitted_by,
          status,
          reporting_period_id,
          submitted_at,
          submission_source,
          source_note
        )
        VALUES (
          ?,
          ?,
          ?,
          ?,
          'active',
          ?,
          ?,
          ?,
          ?
        )
      `)
        .bind(
          meterId,
          readingValue,
          readingDate,
          admin.user_id,
          selectedPeriod.id,
          nowIso,
          submissionSource,
          sourceNote
        )
        .run();

    const readingId =
      Number(
        result.meta.last_row_id
      );

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.water_reading_submit",
        targetType:
          "water_reading",
        targetId:
          String(readingId),
        details: {
          meter_id:
            meterId,
          reporting_period_id:
            Number(
              selectedPeriod.id
            ),
          period_status:
            selectedPeriod.status,
          submission_source:
            submissionSource,
          late_entry:
            selectedPeriod.status ===
              "closed",
        },
      }
    );

    return {
      ok: true,
      reading_id:
        readingId,
      reporting_period_id:
        selectedPeriod.id,
      period_status:
        selectedPeriod.status,
      late_entry:
        selectedPeriod.status ===
        "closed",
    };
  }
);

// =========================
// ADMIN CURRENT WATER REPORTING PERIOD
// =========================
Router.register(
  "GET",
  "/api/admin/current-water-reporting-period",
  async (ctx) => {

    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const syncResult =
      await syncWaterReportingPeriodStatuses(
        ctx.env
      );

    if (syncResult.skipped || !syncResult.ok) {
      return {
        ok: false,
        error: syncResult.reason ||
          "water_reporting_lifecycle_unavailable",
        open_period: null,
        latest_closed_period: null,
      };
    }

    const nowIso =
      new Date().toISOString();

    const openPeriod =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          period_year,
          period_month,
          status,
          collection_opens_at,
          collection_closes_at,
          opened_at,
          opened_by,
          closed_at,
          closed_by,
          finalized_at,
          finalized_by,
          notes

        FROM water_reporting_periods

        WHERE status = 'open'
          AND datetime(?) >=
            datetime(collection_opens_at)
          AND datetime(?) <=
            datetime(collection_closes_at)

        ORDER BY
          period_year DESC,
          period_month DESC

        LIMIT 1
      `)
        .bind(
          nowIso,
          nowIso
        )
        .first();

    if (openPeriod) {
      return {
        period: openPeriod,
        selection_reason:
          "current_open"
      };
    }

    const unfinishedPeriod =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          period_year,
          period_month,
          status,
          collection_opens_at,
          collection_closes_at,
          opened_at,
          opened_by,
          closed_at,
          closed_by,
          finalized_at,
          finalized_by,
          notes

        FROM water_reporting_periods

        WHERE status IN (
          'scheduled',
          'closed'
        )

        ORDER BY
          CASE
            WHEN status = 'scheduled'
              THEN 0
            ELSE 1
          END,
          period_year DESC,
          period_month DESC

        LIMIT 1
      `)
        .first();

    if (unfinishedPeriod) {
      return {
        period: unfinishedPeriod,
        selection_reason:
          unfinishedPeriod.status ===
            "scheduled"
            ? "latest_scheduled"
            : "latest_closed"
      };
    }

    const finalizedPeriod =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          period_year,
          period_month,
          status,
          collection_opens_at,
          collection_closes_at,
          opened_at,
          opened_by,
          closed_at,
          closed_by,
          finalized_at,
          finalized_by,
          notes

        FROM water_reporting_periods

        WHERE status = 'finalized'

        ORDER BY
          period_year DESC,
          period_month DESC

        LIMIT 1
      `)
        .first();

    if (finalizedPeriod) {
      return {
        period: finalizedPeriod,
        selection_reason:
          "latest_finalized"
      };
    }

    return {
      error:
        "reporting_period_not_found"
    };
  }
);

// =========================
// ADMIN MONTHLY REPORT PERIOD LIST (READ ONLY)
// Independent of administrative reading-entry permissions.
// =========================
Router.register(
  "GET",
  "/api/admin/water-monthly-report-periods",
  async (ctx) => {
    const admin = await Auth.requireAdmin(ctx);
    if (!admin) {
      return { error: "forbidden" };
    }

    const result = await ctx.env.DB.prepare(`
      SELECT
        id,
        period_year,
        period_month,
        status,
        collection_opens_at,
        collection_closes_at
      FROM water_reporting_periods
      WHERE status IN ('scheduled', 'open', 'closed', 'finalized')
      ORDER BY period_year DESC, period_month DESC, id DESC
    `).all();

    return { ok: true, periods: result.results || [] };
  }
);

// =========================
// PR-10K.8B5C: TEST-only external source server preview; commit always disabled.
registerExternalWaterImportRoutes({ Router, Auth });
  registerExternalWaterImportAdminReviewRoute({ Router, Auth });
// PR-10K.8B5E.4 TEST: Prepare writes audit only; Commit remains disabled.
registerExternalWaterImportPrepareRoute({ Router, Auth });
// ADMIN WATER MONTHLY REPORT
// =========================
Router.register(
  "GET",
  "/api/admin/water-monthly-report",
  async (ctx) => {

    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    await syncWaterReportingPeriodStatuses(
      ctx.env
    );

    const year =
      Number(
        ctx.url.searchParams.get(
          "year"
        )
      );

    const month =
      Number(
        ctx.url.searchParams.get(
          "month"
        )
      );

    if (
      !Number.isInteger(year) ||
      year < 2000 ||
      year > 2100
    ) {
      return {
        error: "invalid_year"
      };
    }

    if (
      !Number.isInteger(month) ||
      month < 1 ||
      month > 12
    ) {
      return {
        error: "invalid_month"
      };
    }

    const period =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          period_year,
          period_month,
          status,
          collection_opens_at,
          collection_closes_at,
          opened_at,
          opened_by,
          closed_at,
          closed_by,
          finalized_at,
          finalized_by,
          notes

        FROM water_reporting_periods

        WHERE period_year = ?
          AND period_month = ?
      `)
        .bind(
          year,
          month
        )
        .first();

    if (!period) {
      return {
        error:
          "reporting_period_not_found"
      };
    }

    const periodStart =
      `${year}-${String(
        month
      ).padStart(2, "0")}-01`;

    const result =
      await ctx.env.DB.prepare(`
        SELECT
          a.id AS apartment_id,
          a.number AS apartment_number,
          a.section AS apartment_section,
          a.floor AS apartment_floor,

          wm.id AS meter_id,
          wm.type,
          wm.serial_number,
          wm.source_slot,

          r.code AS riser_code,
          ar.local_label,

          (
            SELECT wmr.id
            FROM water_meter_readings wmr
            WHERE wmr.meter_id = wm.id
              AND wmr.status = 'active'
              AND wmr.reporting_period_id = ?
            ORDER BY
              wmr.reading_date DESC,
              wmr.id DESC
            LIMIT 1
          ) AS current_reading_id,

          (
            SELECT wmr.reading_value
            FROM water_meter_readings wmr
            WHERE wmr.meter_id = wm.id
              AND wmr.status = 'active'
              AND wmr.reporting_period_id = ?
            ORDER BY
              wmr.reading_date DESC,
              wmr.id DESC
            LIMIT 1
          ) AS current_reading,

          (
            SELECT wmr.reading_date
            FROM water_meter_readings wmr
            WHERE wmr.meter_id = wm.id
              AND wmr.status = 'active'
              AND wmr.reporting_period_id = ?
            ORDER BY
              wmr.reading_date DESC,
              wmr.id DESC
            LIMIT 1
          ) AS current_reading_date,

          (
            SELECT previous.reading_value

            FROM water_meter_readings previous

            LEFT JOIN water_reporting_periods previous_period
              ON previous_period.id =
                previous.reporting_period_id

            WHERE previous.meter_id = wm.id
              AND previous.status = 'active'
              AND (
                (
                  previous_period.id IS NOT NULL
                  AND (
                    previous_period.period_year < ?
                    OR (
                      previous_period.period_year = ?
                      AND previous_period.period_month < ?
                    )
                  )
                )
                OR (
                  previous.reporting_period_id IS NULL
                  AND date(previous.reading_date) <= date((
                    SELECT printf(
                      '%04d-%02d-01',
                      current_period.period_year,
                      current_period.period_month
                    )
                    FROM water_meter_readings current_initial_target
                    JOIN water_reporting_periods current_period
                      ON current_period.id =
                        current_initial_target.reporting_period_id
                    WHERE current_initial_target.meter_id = wm.id
                      AND current_initial_target.status = 'active'
                      AND current_initial_target.reporting_period_id = ?
                    ORDER BY
                      current_initial_target.reading_date DESC,
                      current_initial_target.id DESC
                    LIMIT 1
                  ))
                )
              )

            ORDER BY
              COALESCE(
                previous_period.period_year,
                CAST(
                  substr(previous.reading_date, 1, 4)
                  AS INTEGER
                )
              ) DESC,
              COALESCE(
                previous_period.period_month,
                CAST(
                  substr(previous.reading_date, 6, 2)
                  AS INTEGER
                )
              ) DESC,
              previous.submitted_at DESC,
              previous.id DESC

            LIMIT 1
          ) AS previous_reading,

          (
            SELECT previous.reading_date

            FROM water_meter_readings previous

            LEFT JOIN water_reporting_periods previous_period
              ON previous_period.id =
                previous.reporting_period_id

            WHERE previous.meter_id = wm.id
              AND previous.status = 'active'
              AND (
                (
                  previous_period.id IS NOT NULL
                  AND (
                    previous_period.period_year < ?
                    OR (
                      previous_period.period_year = ?
                      AND previous_period.period_month < ?
                    )
                  )
                )
                OR (
                  previous.reporting_period_id IS NULL
                  AND date(previous.reading_date) <= date((
                    SELECT printf(
                      '%04d-%02d-01',
                      current_period.period_year,
                      current_period.period_month
                    )
                    FROM water_meter_readings current_initial_target
                    JOIN water_reporting_periods current_period
                      ON current_period.id =
                        current_initial_target.reporting_period_id
                    WHERE current_initial_target.meter_id = wm.id
                      AND current_initial_target.status = 'active'
                      AND current_initial_target.reporting_period_id = ?
                    ORDER BY
                      current_initial_target.reading_date DESC,
                      current_initial_target.id DESC
                    LIMIT 1
                  ))
                )
              )

            ORDER BY
              COALESCE(
                previous_period.period_year,
                CAST(
                  substr(previous.reading_date, 1, 4)
                  AS INTEGER
                )
              ) DESC,
              COALESCE(
                previous_period.period_month,
                CAST(
                  substr(previous.reading_date, 6, 2)
                  AS INTEGER
                )
              ) DESC,
              previous.submitted_at DESC,
              previous.id DESC

            LIMIT 1
          ) AS previous_reading_date

        FROM water_meters wm

        JOIN apartments a
          ON a.id = wm.apartment_id

        LEFT JOIN apartment_risers ar
          ON ar.id =
            wm.apartment_riser_id

        LEFT JOIN risers r
          ON r.id = ar.riser_id

        WHERE wm.active = 1

        ORDER BY
          a.number ASC,
          wm.type ASC,
          r.code ASC,
          wm.id ASC
      `)
        .bind(
          period.id,
          period.id,
          period.id,

          year,
          year,
          month,
          period.id,

          year,
          year,
          month,
          period.id
        )
        .all();

    const rows =
      (result.results || [])
        .map((row) => {

          const current =
            row.current_reading ===
              null ||
            row.current_reading ===
              undefined
              ? null
              : Number(
                  row.current_reading
                );

          const previous =
            row.previous_reading ===
              null ||
            row.previous_reading ===
              undefined
              ? null
              : Number(
                  row.previous_reading
                );

          const consumption =
            current !== null &&
            previous !== null
              ? current - previous
              : null;

          let status = "complete";

          if (current === null) {
            status =
              "missing_current";
          } else if (
            previous === null
          ) {
            status =
              "missing_previous";
          } else if (
            consumption < 0
          ) {
            status =
              "negative_consumption";
          }

          return {
            ...row,
            consumption,
            status,
          };
        });

    const apartmentIds =
      new Set(
        rows.map(
          (row) =>
            row.apartment_id
        )
      );

    const apartmentSubmissionMap =
      new Map();

    for (const row of rows) {

      if (
        !apartmentSubmissionMap.has(
          row.apartment_id
        )
      ) {
        apartmentSubmissionMap.set(
          row.apartment_id,
          {
            apartment_number:
              row.apartment_number,
            total: 0,
            submitted: 0,
          }
        );
      }

      const item =
        apartmentSubmissionMap.get(
          row.apartment_id
        );

      item.total += 1;

      if (
        row.current_reading !== null
      ) {
        item.submitted += 1;
      }
    }

    const submittedApartments =
      Array.from(
        apartmentSubmissionMap.values()
      ).filter(
        (item) =>
          item.total > 0 &&
          item.submitted ===
            item.total
      );

    const missingApartments =
      Array.from(
        apartmentSubmissionMap.entries()
      )
        .filter(
          ([, item]) =>
            item.submitted <
            item.total
        )
        .map(
          ([
            apartmentId,
            item,
          ]) => ({
            apartment_id:
              apartmentId,
            apartment_number:
              item.apartment_number,
            missing_meter_count:
              item.total -
              item.submitted,
          })
        )
        .sort(
          (a, b) =>
            Number(
              a.apartment_number
            ) -
            Number(
              b.apartment_number
            )
        );

    const sumConsumption =
      (type) =>
        rows
          .filter(
            (row) =>
              row.type === type &&
              typeof row.consumption ===
                "number" &&
              row.consumption >= 0
          )
          .reduce(
            (
              total,
              row
            ) =>
              total +
              row.consumption,
            0
          );

    const countMeters =
      (predicate) =>
        rows.filter(predicate).length;

    return {
      period,

      summary: {
        apartments_total:
          apartmentIds.size,

        apartments_submitted:
          submittedApartments.length,

        apartments_missing:
          missingApartments.length,

        meters_total:
          rows.length,

        meters_submitted:
          countMeters(
            (row) =>
              row.current_reading !==
              null
          ),

        meters_missing:
          countMeters(
            (row) =>
              row.current_reading ===
              null
          ),

        meters_missing_previous:
          countMeters(
            (row) =>
              row.status ===
              "missing_previous"
          ),

        meters_negative_consumption:
          countMeters(
            (row) =>
              row.status ===
              "negative_consumption"
          ),

        cold_consumption:
          sumConsumption("cold"),

        hot_consumption:
          sumConsumption("hot"),
      },

      missing_apartments:
        missingApartments,

      rows,
    };
  }
);

// =========================
// ADMIN WATER READING HISTORY
// =========================
Router.register(
  "GET",
  "/api/admin/water-readings",
  async (ctx) => {

    const admin =
      await Auth.requireAdminReader(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const result =
      await ctx.env.DB.prepare(`
        SELECT
          wmr.id AS reading_id,

          a.id AS apartment_id,
          a.number AS apartment_number,

          wm.id AS meter_id,
          wm.type,
          wm.serial_number,

          r.code AS riser_code,
          ar.local_label,

          wmr.reading_value,
          wmr.reading_date,
          wmr.created_at,
          wmr.submitted_at,

          wmr.status,
          wmr.submission_source,
          wmr.source_note,

          wmr.superseded_by_reading_id,
          wmr.correction_reason,
          wmr.corrected_at,

          wmr.reporting_period_id,
          wrp.period_year,
          wrp.period_month,

          wmr.submitted_by AS submitted_by_user_id,
          submitter.nick AS submitted_by_nick,

          wmr.corrected_by AS corrected_by_user_id,
          corrector.nick AS corrected_by_nick,

          replacement.reading_value
            AS replacement_reading_value,

          replacement.submitted_at
            AS replacement_submitted_at

        FROM water_meter_readings wmr

        JOIN water_meters wm
          ON wm.id = wmr.meter_id

        JOIN apartments a
          ON a.id = wm.apartment_id

        LEFT JOIN apartment_risers ar
          ON ar.id =
            wm.apartment_riser_id

        LEFT JOIN risers r
          ON r.id = ar.riser_id

        LEFT JOIN water_reporting_periods wrp
          ON wrp.id =
            wmr.reporting_period_id

        LEFT JOIN water_meter_readings replacement
          ON replacement.id =
            wmr.superseded_by_reading_id

        LEFT JOIN users submitter
          ON submitter.id =
            wmr.submitted_by

        LEFT JOIN users corrector
          ON corrector.id =
            wmr.corrected_by

        ORDER BY
          COALESCE(
            wmr.submitted_at,
            wmr.created_at,
            wmr.reading_date
          ) DESC,
          wmr.id DESC
      `)
        .all();

    // Stage 2I-2C2:
    // Water Reading History uses only pseudonymous user identity
    // from Main D1. No PII_DB read or decryption is performed here.
    return result.results || [];
  }
);

// =========================
// ADMIN APARTMENT RISERS
// =========================
Router.register(
  "GET",
  "/api/admin/apartment-risers",
  async (ctx) => {

    const admin =
      await Auth.requireAdminReader(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const apartmentId =
      Number(
        ctx.url.searchParams.get(
          "apartment_id"
        )
      );

    if (
      !Number.isInteger(
        apartmentId
      ) ||
      apartmentId <= 0
    ) {
      return {
        error:
          "invalid_apartment_id"
      };
    }

    const result =
      await ctx.env.DB.prepare(`
        SELECT
          ar.id AS apartment_riser_id,
          ar.apartment_id,
          ar.local_label,

          r.id AS riser_id,
          r.code AS riser_code,
          r.system_type

        FROM apartment_risers ar

        JOIN risers r
          ON r.id = ar.riser_id

        WHERE ar.apartment_id = ?

        ORDER BY
          r.system_type ASC,
          r.code ASC,
          ar.local_label ASC
      `)
        .bind(
          apartmentId
        )
        .all();

    return result.results || [];
  }
);

// =========================
// ADMIN WATER METERS
// =========================
Router.register(
  "GET",
  "/api/admin/water-meters",
  async (ctx) => {

    const admin =
      await Auth.requireAdminReader(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const result =
      await ctx.env.DB.prepare(`

        SELECT

          wm.id,

          wm.apartment_id,
          a.number AS apartment_number,

          wm.apartment_riser_id,
          wm.source_slot,
          wm.riser_assignment_status,
          wm.riser_assignment_method,

          r.code AS riser_code,
          ar.local_label,

          wm.type,
          wm.serial_number,
          wm.manufacturer,
          wm.model,

          wm.installed_at,

          (
            SELECT wmr.id
            FROM water_meter_readings wmr
            WHERE wmr.meter_id = wm.id
              AND wmr.reporting_period_id IS NULL
              AND wmr.status = 'active'
            ORDER BY wmr.id DESC
            LIMIT 1
          ) AS initial_reading_id,

          (
            SELECT wmr.reading_value
            FROM water_meter_readings wmr
            WHERE wmr.meter_id = wm.id
              AND wmr.reporting_period_id IS NULL
              AND wmr.status = 'active'
            ORDER BY wmr.id DESC
            LIMIT 1
          ) AS initial_reading,

          (
            SELECT wmr.reading_date
            FROM water_meter_readings wmr
            WHERE wmr.meter_id = wm.id
              AND wmr.reporting_period_id IS NULL
              AND wmr.status = 'active'
            ORDER BY wmr.id DESC
            LIMIT 1
          ) AS initial_reading_date,

          wm.active,

          wm.deactivated_at,
          wm.deactivation_reason,

          (
            SELECT wmc.id
            FROM water_meter_calibrations wmc
            WHERE wmc.meter_id = wm.id
            ORDER BY
              wmc.calibration_date DESC,
              wmc.id DESC
            LIMIT 1
          ) AS calibration_id,

          (
            SELECT wmc.calibration_date
            FROM water_meter_calibrations wmc
            WHERE wmc.meter_id = wm.id
            ORDER BY
              wmc.calibration_date DESC,
              wmc.id DESC
            LIMIT 1
          ) AS calibration_date,

          (
            SELECT wmc.validity_months
            FROM water_meter_calibrations wmc
            WHERE wmc.meter_id = wm.id
            ORDER BY
              wmc.calibration_date DESC,
              wmc.id DESC
            LIMIT 1
          ) AS calibration_validity_months,

          (
            SELECT wmc.expires_at
            FROM water_meter_calibrations wmc
            WHERE wmc.meter_id = wm.id
            ORDER BY
              wmc.calibration_date DESC,
              wmc.id DESC
            LIMIT 1
          ) AS calibration_expires_at,

          (
            SELECT wmc.certificate_file_name
            FROM water_meter_calibrations wmc
            WHERE wmc.meter_id = wm.id
            ORDER BY
              wmc.calibration_date DESC,
              wmc.id DESC
            LIMIT 1
          ) AS calibration_document_name,

          (
            SELECT wmc.certificate_mime_type
            FROM water_meter_calibrations wmc
            WHERE wmc.meter_id = wm.id
            ORDER BY
              wmc.calibration_date DESC,
              wmc.id DESC
            LIMIT 1
          ) AS calibration_document_mime_type,

          (
            SELECT wmc.certificate_size_bytes
            FROM water_meter_calibrations wmc
            WHERE wmc.meter_id = wm.id
            ORDER BY
              wmc.calibration_date DESC,
              wmc.id DESC
            LIMIT 1
          ) AS calibration_document_size_bytes,

          (
            SELECT wmc.certificate_number
            FROM water_meter_calibrations wmc
            WHERE wmc.meter_id = wm.id
            ORDER BY
              wmc.calibration_date DESC,
              wmc.id DESC
            LIMIT 1
          ) AS calibration_certificate_number,

          (
            SELECT wmc.calibration_laboratory
            FROM water_meter_calibrations wmc
            WHERE wmc.meter_id = wm.id
            ORDER BY
              wmc.calibration_date DESC,
              wmc.id DESC
            LIMIT 1
          ) AS calibration_laboratory,

          (
            SELECT reading_value
            FROM water_meter_readings
            WHERE meter_id = wm.id
              AND status = 'active'
            ORDER BY
              reading_date DESC,
              id DESC
            LIMIT 1
          ) AS last_reading,

          (
            SELECT reading_date
            FROM water_meter_readings
            WHERE meter_id = wm.id
              AND status = 'active'
            ORDER BY
              reading_date DESC,
              id DESC
            LIMIT 1
          ) AS last_reading_date

        FROM water_meters wm

        JOIN apartments a
          ON a.id = wm.apartment_id

        LEFT JOIN apartment_risers ar
          ON ar.id =
            wm.apartment_riser_id

        LEFT JOIN risers r
          ON r.id = ar.riser_id

        ORDER BY
          a.number ASC,
          wm.active DESC,
          wm.type ASC,
          r.code ASC,
          wm.id DESC

      `).all();

    return result.results;
  }
);


// =========================
// ADMIN WATER METER CALIBRATIONS
// =========================
Router.register(
  "GET",
  "/api/admin/water-meter-calibrations",
  async (ctx) => {

    const admin =
      await Auth.requireAdminReader(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const meterId =
      Number(
        ctx.url.searchParams.get(
          "meter_id"
        )
      );

    if (
      !Number.isInteger(
        meterId
      ) ||
      meterId <= 0
    ) {
      return {
        error:
          "invalid_meter_id"
      };
    }

    const meter =
      await ctx.env.DB.prepare(`
        SELECT
          wm.id,
          wm.serial_number,
          wm.type,
          wm.manufacturer,
          wm.model,
          wm.apartment_id,
          a.number AS apartment_number

        FROM water_meters wm

        JOIN apartments a
          ON a.id = wm.apartment_id

        WHERE wm.id = ?
      `)
        .bind(
          meterId
        )
        .first();

    if (!meter) {
      return {
        error:
          "water_meter_not_found"
      };
    }

    const result =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          meter_id,
          calibration_date,
          validity_months,
          expires_at,
          certificate_file_name,
          certificate_mime_type,
          certificate_size_bytes,
          certificate_number,
          calibration_laboratory,
          uploaded_by,
          created_at,
          notes

        FROM water_meter_calibrations

        WHERE meter_id = ?

        ORDER BY
          calibration_date DESC,
          id DESC
      `)
        .bind(
          meterId
        )
        .all();

    return {
      meter,
      calibrations:
        result.results || []
    };
  }
);

// =========================
// ADMIN GET WATER METER CERTIFICATE
// =========================
Router.register(
  "GET",
  "/api/admin/water-meter-certificate",
  async (ctx) => {

    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return new Response(
        JSON.stringify({
          error: "forbidden"
        }),
        {
          status: 403,
          headers: {
            "Content-Type":
              "application/json",
            ...ctx.cors,
          },
        }
      );
    }

    if (
      !hasWaterCertificateStorage(
        ctx.env
      )
    ) {
      return new Response(
        JSON.stringify({
          error:
            "water_certificate_storage_unavailable"
        }),
        {
          status: 503,
          headers: {
            "Content-Type":
              "application/json",
            ...ctx.cors,
          },
        }
      );
    }

    const calibrationId =
      Number(
        ctx.url.searchParams.get(
          "id"
        )
      );

    if (
      !Number.isInteger(
        calibrationId
      ) ||
      calibrationId <= 0
    ) {
      return new Response(
        JSON.stringify({
          error:
            "invalid_calibration_id"
        }),
        {
          status: 400,
          headers: {
            "Content-Type":
              "application/json",
            ...ctx.cors,
          },
        }
      );
    }

    const calibration =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          meter_id,
          certificate_file_key,
          certificate_file_name,
          certificate_mime_type

        FROM water_meter_calibrations

        WHERE id = ?
      `)
        .bind(
          calibrationId
        )
        .first();

    if (
      !calibration ||
      !calibration
        .certificate_file_key
    ) {
      return new Response(
        JSON.stringify({
          error:
            "calibration_document_not_found"
        }),
        {
          status: 404,
          headers: {
            "Content-Type":
              "application/json",
            ...ctx.cors,
          },
        }
      );
    }

    const object =
      await ctx.env
        .WATER_CERTIFICATES
        .get(
          calibration
            .certificate_file_key
        );

    if (!object) {
      return new Response(
        JSON.stringify({
          error:
            "calibration_document_object_not_found"
        }),
        {
          status: 404,
          headers: {
            "Content-Type":
              "application/json",
            ...ctx.cors,
          },
        }
      );
    }

    const headers =
      new Headers();

    object.writeHttpMetadata(
      headers
    );

    headers.set(
      "Content-Type",
      calibration
        .certificate_mime_type ||
        headers.get(
          "Content-Type"
        ) ||
        "application/octet-stream"
    );

    const extension =
      getCertificateFileExtension(
        calibration
          .certificate_file_name
      );

    headers.set(
      "Content-Disposition",
      extension === ".pdf"
        ? `inline; filename="${calibration.certificate_file_name}"`
        : `attachment; filename="${calibration.certificate_file_name}"`
    );

    headers.set(
      "ETag",
      object.httpEtag
    );

    headers.set(
      "Cache-Control",
      "private, no-store"
    );

    headers.set(
      "X-Content-Type-Options",
      "nosniff"
    );

    headers.set(
      "Referrer-Policy",
      "no-referrer"
    );

    headers.set(
      "X-Frame-Options",
      "DENY"
    );

    Object.entries(
      ctx.cors
    ).forEach(
      ([
        key,
        value,
      ]) => {

        headers.set(
          key,
          value
        );
      }
    );

    return new Response(
      object.body,
      {
        headers,
      }
    );
  }
);


// PR-9K.3F-R4: supplementary slot metadata, backwards-compatible with legacy meters.
function normalizeMvXMeterSlot(raw, meterType) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const slot = String(raw).trim().toUpperCase();
  if (!/^[AK][123]$/.test(slot)) return { error: "invalid_source_slot" };
  if ((slot.startsWith("A") ? "cold" : "hot") !== meterType) {
    return { error: "source_slot_type_mismatch" };
  }
  return slot;
}

function normalizeMvXRiserKind(riser) {
  const system = String(riser?.system_type || "").trim().toLowerCase();
  const code = String(riser?.code || "").trim().toUpperCase();
  const kindFromSystem = ["cw", "cold", "cold_water", "cold-water"].includes(system)
    ? "cold" : (["hw", "hot", "hot_water", "hot-water"].includes(system) ? "hot" : null);
  const kindFromCode = /^CW(?:-|$)/.test(code) ? "cold" : (/^HW(?:-|$)/.test(code) ? "hot" : null);
  if (kindFromSystem && kindFromCode && kindFromSystem !== kindFromCode) return null;
  return kindFromSystem || kindFromCode;
}

function normalizeMvXAssignmentMethod(raw, fallback = null) {
  if (raw === undefined) return fallback;
  if (raw === null || String(raw).trim() === "") return null;
  const method = String(raw).trim().toUpperCase();
  const allowed = ["HISTORICAL_SERIAL_ANCHOR", "HEURISTIC_TYPE_AND_ROOM", "HEURISTIC_OLD_RECORD_CONFLICT", "HEURISTIC_SHARED_LINK", "HEURISTIC_ONLY_ELIGIBLE_LINK", "ADMIN_MANUAL", "ADMIN_MANUAL_CHANGE"];
  return allowed.includes(method) ? method : { error: "invalid_riser_assignment_method" };
}

// =========================
// CREATE WATER METER
// =========================
Router.register(
  "POST",
  "/api/admin/water-meters",
  async (ctx) => {

    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    if (
      !body.apartment_id ||
      !body.type
    ) {
      return {
        error: "missing_fields"
      };
    }

    const apartmentId =
      normalizePositiveInteger(
        body.apartment_id
      );

    const apartmentRiserId =
      body.apartment_riser_id
        ? Number(
            body.apartment_riser_id
          )
        : null;

    const sourceSlot = normalizeMvXMeterSlot(body.source_slot, String(body.type || "").trim().toLowerCase());
    if (sourceSlot && typeof sourceSlot === "object") return sourceSlot;
    const assignmentMethod = normalizeMvXAssignmentMethod(body.riser_assignment_method,
      apartmentRiserId === null ? null : "ADMIN_MANUAL");
    if (assignmentMethod && typeof assignmentMethod === "object") return assignmentMethod;
    // Until documented verification UI is implemented, imported/manual assignments remain provisional.
    if (body.riser_assignment_status && body.riser_assignment_status !== "provisional") {
      return { error: "riser_assignment_verification_not_supported" };
    }
    const assignmentStatus = apartmentRiserId === null ? null : "provisional";

    const initialReading =
      body.initial_reading ===
        null ||
      body.initial_reading ===
        undefined ||
      body.initial_reading ===
        ""
        ? null
        : Number(
            body.initial_reading
          );

    const initialReadingDate =
      String(
        body.initial_reading_date ||
        body.installed_at ||
        new Date()
          .toISOString()
          .slice(0, 10)
      ).trim();

    if (!apartmentId) {
      return {
        error:
          "invalid_apartment_id"
      };
    }

    const meterType =
      String(
        body.type || ""
      )
        .trim()
        .toLowerCase();

    if (
      !["cold", "hot"]
        .includes(meterType)
    ) {
      return {
        error:
          "invalid_water_meter_type"
      };
    }

    const serialNumber =
      normalizeBoundedText(
        body.serial_number,
        {
          maxLength: 128,
          fallback: "",
        }
      );

    const manufacturer =
      normalizeBoundedText(
        body.manufacturer,
        {
          maxLength: 128,
          fallback: "",
        }
      );

    const model =
      normalizeBoundedText(
        body.model,
        {
          maxLength: 128,
          fallback: "",
        }
      );

    const installedAt =
      normalizeBoundedText(
        body.installed_at,
        {
          maxLength: 10,
          fallback: "",
        }
      );

    if (
      serialNumber === null ||
      manufacturer === null ||
      model === null ||
      installedAt === null ||
      (
        installedAt &&
        !isValidIsoDate(
          installedAt
        )
      )
    ) {
      return {
        error:
          "invalid_water_meter_fields"
      };
    }

    const apartmentExists =
      await ctx.env.DB.prepare(`
        SELECT id
        FROM apartments
        WHERE id = ?
        LIMIT 1
      `)
        .bind(apartmentId)
        .first();

    if (!apartmentExists) {
      return {
        error:
          "apartment_not_found"
      };
    }

    if (
      apartmentRiserId !== null &&
      (
        !Number.isInteger(
          apartmentRiserId
        ) ||
        apartmentRiserId <= 0
      )
    ) {
      return {
        error:
          "invalid_apartment_riser_id"
      };
    }

    if (
      initialReading !== null &&
      (
        !Number.isInteger(
          initialReading
        ) ||
        initialReading < 0
      )
    ) {
      return {
        error:
          "invalid_initial_reading"
      };
    }

    if (
      initialReading !== null &&
      !isValidIsoDate(
        initialReadingDate
      )
    ) {
      return {
        error:
          "invalid_initial_reading_date"
      };
    }

    if (
      apartmentRiserId !== null
    ) {

      const validRiser =
        await ctx.env.DB.prepare(`
          SELECT ar.id, r.code, r.system_type
          FROM apartment_risers ar JOIN risers r ON r.id = ar.riser_id
          WHERE ar.id = ? AND ar.apartment_id = ?
        `)
          .bind(
            apartmentRiserId,
            apartmentId
          )
          .first();

      if (!validRiser) {
         return { error: "apartment_riser_not_allowed" };
       }
       if (normalizeMvXRiserKind(validRiser) !== meterType) {
         return { error: "apartment_riser_water_type_mismatch" };
       }
    }

    if (sourceSlot !== null) {
      const existingSlot = await ctx.env.DB.prepare(`
        SELECT id FROM water_meters WHERE apartment_id = ? AND source_slot = ? AND active = 1 LIMIT 1
      `).bind(apartmentId, sourceSlot).first();
      if (existingSlot) return { error: "active_apartment_slot_taken" };
    }

    const result =
       await ctx.env.DB.prepare(`

        INSERT INTO water_meters (

          apartment_id,
          apartment_riser_id,
          type,
          serial_number,
          manufacturer,
          model,
          installed_at,
           source_slot,
           riser_assignment_status,
           riser_assignment_method,
           active

        )

        VALUES (

          ?,
          ?,
          ?,
          ?,
          ?,
          ?,
          ?,
           ?,
           ?,
           ?,
           1

         )

      `)
      .bind(
        apartmentId,
        apartmentRiserId,
        meterType,
        serialNumber || null,
        manufacturer || null,
        model || null,
        installedAt || null,
         sourceSlot,
         assignmentStatus,
         assignmentMethod
       )
      .run();

    const meterId =
      result.meta.last_row_id;

    let initialReadingId =
      null;

    if (
      initialReading !== null
    ) {

      const readingResult =
        await ctx.env.DB.prepare(`
          INSERT INTO water_meter_readings (
            meter_id,
            reading_value,
            reading_date,
            submitted_by,
            status,
            reporting_period_id,
            submitted_at
          )
          VALUES (
            ?,
            ?,
            ?,
            ?,
            'active',
            NULL,
            ?
          )
        `)
          .bind(
            meterId,
            initialReading,
            initialReadingDate,
            admin.user_id,
            new Date()
              .toISOString()
          )
          .run();

      initialReadingId =
        readingResult.meta
          .last_row_id;
    }

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.water_meter_create",
        targetType:
          "water_meter",
        targetId:
          String(meterId),
        details: {
          apartment_id:
            apartmentId,
          meter_type:
            meterType,
          initial_reading_created:
            initialReadingId !== null,
        },
      }
    );

    return {

      ok: true,

      meter_id:
        meterId,

      initial_reading_id:
        initialReadingId

    };
  }
);


// =========================
// UPDATE WATER METER
// =========================
Router.register(
  "POST",
  "/api/admin/update-water-meter",
  async (ctx) => {

    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return { error: "forbidden" };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const meterId = Number(body.meter_id);
    const apartmentId = Number(body.apartment_id);
    const apartmentRiserId =
      body.apartment_riser_id
        ? Number(body.apartment_riser_id)
        : null;
    const type = String(body.type || "").trim().toLowerCase();
    const serialNumber = String(body.serial_number || "").trim();
    const installedAt = body.installed_at ? String(body.installed_at).trim() : null;
    const initialReading =
      body.initial_reading === null ||
      body.initial_reading === undefined ||
      body.initial_reading === ""
        ? null
        : Number(body.initial_reading);
    const initialReadingDate = body.initial_reading_date ? String(body.initial_reading_date).trim() : null;
    const correctionReason = String(body.correction_reason || "").trim();

    if (!Number.isInteger(meterId) || meterId <= 0) {
      return { error: "invalid_meter_id" };
    }
    if (!Number.isInteger(apartmentId) || apartmentId <= 0) {
      return { error: "invalid_apartment_id" };
    }
    if (!["cold", "hot"].includes(type)) {
      return { error: "invalid_water_meter_type" };
    }
    if (!serialNumber) {
      return { error: "serial_number_required" };
    }
    if (installedAt && !isValidIsoDate(installedAt)) {
      return { error: "invalid_installed_at" };
    }
    if (initialReading !== null && (!Number.isInteger(initialReading) || initialReading < 0)) {
      return { error: "invalid_initial_reading" };
    }
    if (initialReadingDate && !isValidIsoDate(initialReadingDate)) {
      return { error: "invalid_initial_reading_date" };
    }

    const meter = await ctx.env.DB.prepare(`
      SELECT id, apartment_id, apartment_riser_id, source_slot, riser_assignment_status, riser_assignment_method
       FROM water_meters
      WHERE id = ?
    `).bind(meterId).first();

    if (!meter) {
      return { error: "water_meter_not_found" };
    }

    const sourceSlot = normalizeMvXMeterSlot(
      Object.prototype.hasOwnProperty.call(body, "source_slot") ? body.source_slot : meter.source_slot, type
    );
    if (sourceSlot && typeof sourceSlot === "object") return sourceSlot;
    const riserChanged = apartmentRiserId !== meter.apartment_riser_id;
    const method = normalizeMvXAssignmentMethod(
      riserChanged ? "ADMIN_MANUAL_CHANGE" : body.riser_assignment_method,
      meter.riser_assignment_method
    );
    if (method && typeof method === "object") return method;
    if (body.riser_assignment_status && body.riser_assignment_status !== "provisional") {
      return { error: "riser_assignment_verification_not_supported" };
    }
    const assignmentStatus = apartmentRiserId === null ? null :
      (riserChanged ? "provisional" : (meter.riser_assignment_status || "provisional"));
    if (sourceSlot !== null) {
      const occupied = await ctx.env.DB.prepare(`
        SELECT id FROM water_meters WHERE apartment_id = ? AND source_slot = ? AND active = 1 AND id <> ? LIMIT 1
      `).bind(apartmentId, sourceSlot, meterId).first();
      if (occupied) return { error: "active_apartment_slot_taken" };
    }

    if (apartmentRiserId !== null) {
       const riser = await ctx.env.DB.prepare(`
        SELECT ar.id, r.code, r.system_type
         FROM apartment_risers ar JOIN risers r ON r.id = ar.riser_id
         WHERE ar.id = ? AND ar.apartment_id = ?
      `).bind(apartmentRiserId, apartmentId).first();
      if (!riser) {
         return { error: "apartment_riser_not_allowed" };
       }
       if (normalizeMvXRiserKind(riser) !== type) {
         return { error: "apartment_riser_water_type_mismatch" };
       }
    }

    const currentInitial = await ctx.env.DB.prepare(`
      SELECT id, reading_value, reading_date
      FROM water_meter_readings
      WHERE meter_id = ?
        AND reporting_period_id IS NULL
        AND status = 'active'
      ORDER BY id DESC
      LIMIT 1
    `).bind(meterId).first();

    const normalizedInitialDate =
      initialReading === null
        ? null
        : initialReadingDate || currentInitial?.reading_date || installedAt || new Date().toISOString().slice(0, 10);

    const readingChanged =
      (currentInitial ? Number(currentInitial.reading_value) : null) !== initialReading ||
      (currentInitial?.reading_date || null) !== normalizedInitialDate;

    if (readingChanged && !correctionReason) {
      return { error: "correction_reason_required" };
    }

    await ctx.env.DB.prepare(`
      UPDATE water_meters
      SET apartment_id = ?, apartment_riser_id = ?, type = ?, serial_number = ?, manufacturer = ?, model = ?, installed_at = ?, source_slot = ?, riser_assignment_status = ?, riser_assignment_method = ?
      WHERE id = ?
    `).bind(
      apartmentId,
      apartmentRiserId,
      type,
      serialNumber,
      String(body.manufacturer || "").trim() || null,
      String(body.model || "").trim() || null,
      installedAt,
       sourceSlot,
       assignmentStatus,
       method,
       meterId
    ).run();

    let newInitialReadingId = currentInitial?.id || null;

    if (readingChanged) {
      if (initialReading === null) {
        if (currentInitial) {
          await ctx.env.DB.prepare(`
            UPDATE water_meter_readings
            SET status = 'superseded', correction_reason = ?, corrected_by = ?, corrected_at = CURRENT_TIMESTAMP
            WHERE id = ? AND status = 'active'
          `).bind(correctionReason, admin.user_id, currentInitial.id).run();
        }
        newInitialReadingId = null;
      } else {
        const inserted = await ctx.env.DB.prepare(`
          INSERT INTO water_meter_readings (
            meter_id, reading_value, reading_date, submitted_by, status, reporting_period_id, submitted_at, submission_source, source_note
          ) VALUES (?, ?, ?, ?, 'active', NULL, ?, 'admin_manual', ?)
        `).bind(
          meterId,
          initialReading,
          normalizedInitialDate,
          admin.user_id,
          new Date().toISOString(),
          correctionReason
        ).run();

        newInitialReadingId = inserted.meta.last_row_id;

        if (currentInitial) {
          await ctx.env.DB.prepare(`
            UPDATE water_meter_readings
            SET status = 'superseded', superseded_by_reading_id = ?, correction_reason = ?, corrected_by = ?, corrected_at = CURRENT_TIMESTAMP
            WHERE id = ? AND status = 'active'
          `).bind(newInitialReadingId, correctionReason, admin.user_id, currentInitial.id).run();
        }
      }
    }

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.water_meter_update",
        targetType:
          "water_meter",
        targetId:
          String(meterId),
        details: {
          apartment_id:
            apartmentId,
          meter_type:
            type,
          initial_reading_changed:
            readingChanged,
        },
      }
    );

    return {
      ok: true,
      meter_id: meterId,
      initial_reading_id: newInitialReadingId,
      initial_reading_changed: readingChanged,
    };
  }
);

// =========================
// DEACTIVATE WATER METER
// =========================
Router.register(
  "POST",
  "/api/admin/deactivate-water-meter",
  async (ctx) => {
    const admin =
      await Auth.requireAdmin(ctx);

    if (!admin) {
      return {
        error: "forbidden"
      };
    }

    const body =
      await ctx.request
        .json()
        .catch(() => ({}));

    const meterId =
      normalizePositiveInteger(
        body.meter_id
      );

    if (!meterId) {
      return {
        error:
          "invalid_meter_id"
      };
    }

    const reason =
      normalizeBoundedText(
        body.reason,
        {
          maxLength: 500,
          fallback: "other",
        }
      );

    if (reason === null) {
      return {
        error:
          "invalid_deactivation_reason"
      };
    }

    const meter =
      await ctx.env.DB.prepare(`
        SELECT
          id,
          active
        FROM water_meters
        WHERE id = ?
        LIMIT 1
      `)
        .bind(meterId)
        .first();

    if (!meter) {
      return {
        error:
          "water_meter_not_found"
      };
    }

    if (
      Number(meter.active) !== 1
    ) {
      return {
        error:
          "water_meter_already_inactive"
      };
    }

    const result =
      await ctx.env.DB.prepare(`
        UPDATE water_meters
        SET
          active = 0,
          deactivated_at =
            CURRENT_TIMESTAMP,
          deactivation_reason = ?
        WHERE id = ?
          AND active = 1
      `)
        .bind(
          reason || "other",
          meterId
        )
        .run();

    if (
      Number(
        result?.meta?.changes || 0
      ) !== 1
    ) {
      return {
        error:
          "water_meter_deactivation_failed"
      };
    }

    await SecurityAudit.recordSafe(
      ctx,
      {
        actorUserId:
          admin.user_id,
        action:
          "admin.water_meter_deactivate",
        targetType:
          "water_meter",
        targetId:
          String(meterId),
      }
    );

    return {
      ok: true
    };
  }
);

// =========================
// ADMIN DASHBOARD
// =========================
Router.register("GET", "/api/admin/dashboard", async (ctx) => {

  const admin = await Auth.requireAdmin(ctx);

  if (!admin) {
    return { error: "forbidden" };
  }

  const apartments = await ctx.env.DB.prepare(`
    SELECT COUNT(*) as count
    FROM apartments
  `).first();

  const users = await ctx.env.DB.prepare(`
    SELECT COUNT(*) as count
    FROM users
  `).first();

  const meters = await ctx.env.DB.prepare(`
    SELECT COUNT(*) as count
    FROM water_meters
  `).first();

  const readings = await ctx.env.DB.prepare(`
    SELECT COUNT(*) as count
    FROM water_meter_readings
  `).first();

  const lastApartment = await ctx.env.DB.prepare(`
    SELECT id, number
    FROM apartments
    ORDER BY id DESC
    LIMIT 1
  `).first();

  const lastUser = await ctx.env.DB.prepare(`
    SELECT
      id,
      nick
    FROM users
    ORDER BY id DESC
    LIMIT 1
  `).first();

  const lastReading = await ctx.env.DB.prepare(`
    SELECT
      r.reading_value,
      r.reading_date,
      a.number AS apartment_number,
      m.serial_number,
      m.type
    FROM water_meter_readings r
    JOIN water_meters m
      ON m.id = r.meter_id
    JOIN apartments a
      ON a.id = m.apartment_id
    ORDER BY r.reading_date DESC
    LIMIT 1
  `).first();

  const recentReadings = await ctx.env.DB.prepare(`
    SELECT
      r.id,
      r.reading_value,
      r.reading_date,
      a.number AS apartment_number,
      m.serial_number,
      m.type
    FROM water_meter_readings r
    JOIN water_meters m
      ON m.id = r.meter_id
    JOIN apartments a
      ON a.id = m.apartment_id
    ORDER BY r.reading_date DESC
    LIMIT 10
  `).all();

  return {
    stats: {
      apartments: apartments.count,
      users: users.count,
      meters: meters.count,
      readings: readings.count
    },

    lastApartment,

    // Stage 2I-2D:
    // Admin Dashboard uses only pseudonymous user identity.
    // No PII_DB read or decryption is performed here.
    lastUser: lastUser
      ? {
          id: lastUser.id,
          nick:
            lastUser.nick || null,
        }
      : null,

    lastReading,

    recentReadings:
      recentReadings.results || []
  };
});

// =========================
// ADMIN CREATE USER
// =========================
Router.register("POST", "/api/admin/create-user", async (ctx) => {
  const admin = await Auth.requireAdmin(ctx);

  if (!admin) {
    return { error: "forbidden" };
  }

  const body = await ctx.request.json().catch(() => ({}));

  const nick =
    String(body.nick || "").trim();

  const firstName =
    String(body.first_name || "").trim();

  const lastName =
    String(body.last_name || "").trim();

  const email =
    PiiCrypto.normalizeEmail(
      body.email
    );

  const phone =
    String(body.phone || "").trim();

  const password =
    String(body.password || "");

  if (
    !nick ||
    !firstName ||
    !lastName ||
    !email ||
    !password
  ) {
    return {
      error:
        "missing_required_user_fields"
    };
  }

  if (password.length < 8) {
    return {
      error:
        "password_too_short"
    };
  }

  const existingNick =
    await ctx.env.DB.prepare(`
      SELECT id
      FROM users
      WHERE nick = ? COLLATE NOCASE
      LIMIT 1
    `)
      .bind(nick)
      .first();

  if (existingNick) {
    return {
      error:
        "user_nick_exists"
    };
  }

  const existingEmailUserId =
    await PiiStore.findUserIdByEmail(
      email,
      ctx.env
    );

  if (existingEmailUserId) {
    return {
      error:
        "user_email_exists"
    };
  }

  const passwordHash =
    await hashPassword(
      password
    );

  const nowIso =
    new Date().toISOString();

  // Stage 2H-4C stable create for the final Main D1 schema.
  // personal_code remains NULL and email remains a technical placeholder.
  // Real PII is written exclusively to PII_DB.
  const technicalEmail =
    `mvx-user-${crypto.randomUUID()}@invalid.local`;

  const result =
    await ctx.env.DB.prepare(`
      INSERT INTO users (
        personal_code,
        email,
        password_hash,
        is_active,
        must_change_password,
        created_at,
        updated_at,
        nick
      )
      VALUES (NULL, ?, ?, 1, 1, ?, ?, ?)
    `)
      .bind(
        technicalEmail,
        passwordHash,
        nowIso,
        nowIso,
        nick
      )
      .run();

  const userId =
    Number(
      result.meta.last_row_id
    );

  try {
    await PiiStore.upsertUserPii(
      {
        userId,
        firstName,
        lastName,
        email,
        phone,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      ctx.env
    );
  } catch (error) {
    console.error(
      "PII write failed for /api/admin/create-user",
      {
        user_id: userId,
        error:
          String(
            error?.message ||
            error
          ),
      }
    );

    try {
      await ctx.env.DB.prepare(`
        DELETE FROM users
        WHERE id = ?
      `)
        .bind(userId)
        .run();
    } catch (cleanupError) {
      console.error(
        "Main D1 cleanup failed after PII create failure",
        {
          user_id: userId,
          error:
            String(
              cleanupError?.message ||
              cleanupError
            ),
        }
      );

      return {
        error:
          "user_create_consistency_error"
      };
    }

    return {
      error:
        "pii_write_failed"
    };
  }

  try {
    await PiiAudit.record(
      {
        actorUserId:
          admin.user_id,
        subjectUserId:
          userId,
        action:
          "create",
        endpoint:
          "/api/admin/create-user",
        fields: [
          "first_name",
          "last_name",
          "email",
          "phone",
        ],
        subjectCount:
          1,
      },
      ctx.env
    );
  } catch (error) {
    console.error(
      "PII audit write failed for /api/admin/create-user",
      {
        actor_user_id:
          admin.user_id,
        subject_user_id:
          userId,
        error:
          String(
            error?.message ||
            error
          ),
      }
    );
  }

  await SecurityAudit.recordSafe(
    ctx,
    {
      actorUserId:
        admin.user_id,
      action:
        "admin.user_create",
      targetType:
        "user",
      targetId:
        String(userId),
    }
  );

  return {
    ok: true,
    user_id: userId
  };
});

// =========================
// ADMIN UPDATE USER DATA
// =========================
Router.register("POST", "/api/admin/update-user", async (ctx) => {
  const admin = await Auth.requireAdmin(ctx);

  if (!admin) {
    return { error: "forbidden" };
  }

  const body = await ctx.request.json().catch(() => ({}));

  const userId =
    Number(body.id);

  const nick =
    String(body.nick || "").trim();

  const firstName =
    String(body.first_name || "").trim();

  const lastName =
    String(body.last_name || "").trim();

  const email =
    PiiCrypto.normalizeEmail(
      body.email
    );

  const phone =
    String(body.phone || "").trim();

  if (
    !Number.isInteger(userId) ||
    userId <= 0
  ) {
    return {
      error:
        "invalid_user_id"
    };
  }

  if (
    !nick ||
    !firstName ||
    !lastName ||
    !email
  ) {
    return {
      error:
        "missing_required_user_fields"
    };
  }

  const user =
    await ctx.env.DB.prepare(`
      SELECT
        id,
        nick,
        updated_at
      FROM users
      WHERE id = ?
      LIMIT 1
    `)
      .bind(userId)
      .first();

  if (!user) {
    return {
      error:
        "user_not_found"
    };
  }

  const duplicateNick =
    await ctx.env.DB.prepare(`
      SELECT id
      FROM users
      WHERE nick = ? COLLATE NOCASE
        AND id <> ?
      LIMIT 1
    `)
      .bind(
        nick,
        userId
      )
      .first();

  if (duplicateNick) {
    return {
      error:
        "user_nick_exists"
    };
  }

  const duplicateEmailUserId =
    await PiiStore.findUserIdByEmail(
      email,
      ctx.env
    );

  if (
    duplicateEmailUserId &&
    duplicateEmailUserId !== userId
  ) {
    return {
      error:
        "user_email_exists"
    };
  }

  const nowIso =
    new Date().toISOString();

  // Main D1 update contains account metadata only.
  // Real PII is updated exclusively in PII_DB.
  await ctx.env.DB.prepare(`
    UPDATE users
    SET
      nick = ?,
      updated_at = ?
    WHERE id = ?
  `)
    .bind(
      nick,
      nowIso,
      userId
    )
    .run();

  try {
    await PiiStore.upsertUserPii(
      {
        userId,
        firstName,
        lastName,
        email,
        phone,
        updatedAt: nowIso,
      },
      ctx.env
    );
  } catch (error) {
    console.error(
      "PII write failed for /api/admin/update-user",
      {
        user_id: userId,
        error:
          String(
            error?.message ||
            error
          ),
      }
    );

    try {
      await ctx.env.DB.prepare(`
        UPDATE users
        SET
          nick = ?,
          updated_at = ?
        WHERE id = ?
      `)
        .bind(
          user.nick,
          user.updated_at,
          userId
        )
        .run();
    } catch (rollbackError) {
      console.error(
        "Main D1 rollback failed after PII update failure",
        {
          user_id: userId,
          error:
            String(
              rollbackError?.message ||
              rollbackError
            ),
        }
      );

      return {
        error:
          "user_update_consistency_error"
      };
    }

    return {
      error:
        "pii_write_failed"
    };
  }

  try {
    await PiiAudit.record(
      {
        actorUserId:
          admin.user_id,
        subjectUserId:
          userId,
        action:
          "update",
        endpoint:
          "/api/admin/update-user",
        fields: [
          "first_name",
          "last_name",
          "email",
          "phone",
        ],
        subjectCount:
          1,
      },
      ctx.env
    );
  } catch (error) {
    console.error(
      "PII audit write failed for /api/admin/update-user",
      {
        actor_user_id:
          admin.user_id,
        subject_user_id:
          userId,
        error:
          String(
            error?.message ||
            error
          ),
      }
    );
  }

  await SecurityAudit.recordSafe(
    ctx,
    {
      actorUserId:
        admin.user_id,
      action:
        "admin.user_update",
      targetType:
        "user",
      targetId:
        String(userId),
    }
  );

  return {
    ok: true
  };
});

// =========================
// ADMIN SET USER STATUS
// =========================
Router.register("POST", "/api/admin/set-user-status", async (ctx) => {
  const admin = await Auth.requireAdmin(ctx);

  if (!admin) {
    return { error: "forbidden" };
  }

  const body = await ctx.request.json().catch(() => ({}));

  const userId = Number(body.id);
  const status = Number(body.is_active);

  if (!Number.isInteger(userId) || userId <= 0) {
    return { error: "invalid_user_id" };
  }

  if (![0, 1].includes(status)) {
    return { error: "invalid_user_status" };
  }

  if (
    userId === Number(admin.user_id) &&
    status === 0
  ) {
    return {
      error:
        "cannot_deactivate_self"
    };
  }

  const result = await ctx.env.DB.prepare(`
    UPDATE users
    SET
      is_active = ?,
      updated_at = ?
    WHERE id = ?
  `)
    .bind(
      status,
      new Date().toISOString(),
      userId
    )
    .run();

  if (!Number(result?.meta?.changes || 0)) {
    return { error: "user_not_found" };
  }

  if (status === 0) {
    await ctx.env.DB.prepare(`
      UPDATE auth_sessions
      SET revoked_at = ?
      WHERE user_id = ?
        AND revoked_at IS NULL
    `)
      .bind(
        new Date().toISOString(),
        userId
      )
      .run();
  }

  await SecurityAudit.recordSafe(
    ctx,
    {
      actorUserId:
        admin.user_id,
      action:
        "admin.user_status_set",
      targetType:
        "user",
      targetId:
        String(userId),
      details: {
        is_active:
          status,
        sessions_revoked:
          status === 0,
      },
    }
  );

  return {
    ok: true,
    user_id: userId,
    is_active: status
  };
});

// =========================
// ADMIN CREATE APARTMENT
// =========================
Router.register("POST", "/api/admin/create-apartment", async (ctx) => {
  const admin =
    await Auth.requireAdmin(ctx);

  if (!admin) {
    return {
      error: "forbidden"
    };
  }

  const body =
    await ctx.request
      .json()
      .catch(() => ({}));

  const normalized =
    normalizeApartmentPayload(
      body
    );

  if (!normalized.ok) {
    return {
      error: normalized.error
    };
  }

  const apartment =
    normalized.value;

  const duplicate =
    await ctx.env.DB.prepare(`
      SELECT id
      FROM apartments
      WHERE number = ?
        COLLATE NOCASE
      LIMIT 1
    `)
      .bind(
        apartment.number
      )
      .first();

  if (duplicate) {
    return {
      error:
        "apartment_number_exists"
    };
  }

  const result =
    await ctx.env.DB.prepare(`
      INSERT INTO apartments (
        number,
        section,
        floor,
        room_count,
        residents_count,
        living_area,
        non_living_area,
        heated_area,
        alternative_heating_area,
        land_tax_area,
        alternative_heating,
        hot_water_riser_count,
        level_count,
        notes
      )
      VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?
      )
    `)
      .bind(
        apartment.number,
        apartment.section,
        apartment.floor,
        apartment.room_count,
        apartment.residents_count,
        apartment.living_area,
        apartment.non_living_area,
        apartment.heated_area,
        apartment.alternative_heating_area,
        apartment.land_tax_area,
        apartment.alternative_heating,
        apartment.hot_water_riser_count,
        apartment.level_count,
        apartment.notes
      )
      .run();

  const apartmentId =
    Number(
      result.meta.last_row_id
    );

  await SecurityAudit.recordSafe(
    ctx,
    {
      actorUserId:
        admin.user_id,
      action:
        "admin.apartment_create",
      targetType:
        "apartment",
      targetId:
        String(apartmentId),
    }
  );

  return {
    ok: true,
    apartment_id:
      apartmentId
  };
});

// =========================
// ADMIN UPDATE APARTMENT
// =========================
Router.register("POST", "/api/admin/update-apartment", async (ctx) => {
  const admin =
    await Auth.requireAdmin(ctx);

  if (!admin) {
    return {
      error: "forbidden"
    };
  }

  const body =
    await ctx.request
      .json()
      .catch(() => ({}));

  const apartmentId =
    normalizePositiveInteger(
      body.id
    );

  if (!apartmentId) {
    return {
      error:
        "invalid_apartment_id"
    };
  }

  const normalized =
    normalizeApartmentPayload(
      body
    );

  if (!normalized.ok) {
    return {
      error: normalized.error
    };
  }

  const apartment =
    normalized.value;

  const existing =
    await ctx.env.DB.prepare(`
      SELECT id
      FROM apartments
      WHERE id = ?
      LIMIT 1
    `)
      .bind(apartmentId)
      .first();

  if (!existing) {
    return {
      error:
        "apartment_not_found"
    };
  }

  const duplicate =
    await ctx.env.DB.prepare(`
      SELECT id
      FROM apartments
      WHERE number = ?
        COLLATE NOCASE
        AND id <> ?
      LIMIT 1
    `)
      .bind(
        apartment.number,
        apartmentId
      )
      .first();

  if (duplicate) {
    return {
      error:
        "apartment_number_exists"
    };
  }

  await ctx.env.DB.prepare(`
    UPDATE apartments
    SET
      number = ?,
      section = ?,
      floor = ?,
      room_count = ?,
      residents_count = ?,
      living_area = ?,
      non_living_area = ?,
      heated_area = ?,
      alternative_heating_area = ?,
      land_tax_area = ?,
      alternative_heating = ?,
      hot_water_riser_count = ?,
      level_count = ?,
      notes = ?,
      updated_at = ?
    WHERE id = ?
  `)
    .bind(
      apartment.number,
      apartment.section,
      apartment.floor,
      apartment.room_count,
      apartment.residents_count,
      apartment.living_area,
      apartment.non_living_area,
      apartment.heated_area,
      apartment.alternative_heating_area,
      apartment.land_tax_area,
      apartment.alternative_heating,
      apartment.hot_water_riser_count,
      apartment.level_count,
      apartment.notes,
      new Date().toISOString(),
      apartmentId
    )
    .run();

  await SecurityAudit.recordSafe(
    ctx,
    {
      actorUserId:
        admin.user_id,
      action:
        "admin.apartment_update",
      targetType:
        "apartment",
      targetId:
        String(apartmentId),
    }
  );

  return {
    ok: true
  };
});

// =========================
// GET USER APARTMENTS
// =========================
Router.register("GET", "/api/admin/user-apartments", async (ctx) => {
  const admin =
    await Auth.requireAdminReader(ctx);

  if (!admin) {
    return {
      error: "forbidden"
    };
  }

  const userId =
    normalizePositiveInteger(
      ctx.url.searchParams.get(
        "user_id"
      )
    );

  if (!userId) {
    return {
      error: "invalid_user_id"
    };
  }

  const user =
    await ctx.env.DB.prepare(`
      SELECT id
      FROM users
      WHERE id = ?
      LIMIT 1
    `)
      .bind(userId)
      .first();

  if (!user) {
    return {
      error: "user_not_found"
    };
  }

  const result =
    await ctx.env.DB.prepare(`
      SELECT
        ua.rowid AS id,
        ua.apartment_id,
        ua.relation_type,
        a.number,
        a.section,
        a.floor
      FROM user_apartments ua
      JOIN apartments a
        ON a.id =
          ua.apartment_id
      WHERE ua.user_id = ?
      ORDER BY a.number
    `)
      .bind(userId)
      .all();

  return result.results || [];
});

// =========================
// ADD USER APARTMENT
// =========================
Router.register("POST", "/api/admin/add-user-apartment", async (ctx) => {
  const admin =
    await Auth.requireAdmin(ctx);

  if (!admin) {
    return {
      error: "forbidden"
    };
  }

  const body =
    await ctx.request
      .json()
      .catch(() => ({}));

  const userId =
    normalizePositiveInteger(
      body.user_id
    );

  const apartmentId =
    normalizePositiveInteger(
      body.apartment_id
    );

  const relationType =
    String(
      body.relation_type || ""
    )
      .trim()
      .toLowerCase();

  if (!userId) {
    return {
      error: "invalid_user_id"
    };
  }

  if (!apartmentId) {
    return {
      error:
        "invalid_apartment_id"
    };
  }

  if (
    !USER_APARTMENT_RELATION_TYPES
      .has(relationType)
  ) {
    return {
      error:
        "invalid_relation_type"
    };
  }

  const user =
    await ctx.env.DB.prepare(`
      SELECT id
      FROM users
      WHERE id = ?
      LIMIT 1
    `)
      .bind(userId)
      .first();

  if (!user) {
    return {
      error: "user_not_found"
    };
  }

  const apartment =
    await ctx.env.DB.prepare(`
      SELECT id
      FROM apartments
      WHERE id = ?
      LIMIT 1
    `)
      .bind(apartmentId)
      .first();

  if (!apartment) {
    return {
      error:
        "apartment_not_found"
    };
  }

  const existing =
    await ctx.env.DB.prepare(`
      SELECT rowid
      FROM user_apartments
      WHERE user_id = ?
        AND apartment_id = ?
        AND relation_type = ?
      LIMIT 1
    `)
      .bind(
        userId,
        apartmentId,
        relationType
      )
      .first();

  if (existing) {
    return {
      error: "assignment_exists"
    };
  }

  const result =
    await ctx.env.DB.prepare(`
      INSERT INTO user_apartments (
        user_id,
        apartment_id,
        relation_type
      )
      VALUES (?, ?, ?)
    `)
      .bind(
        userId,
        apartmentId,
        relationType
      )
      .run();

  const assignmentId =
    Number(
      result.meta.last_row_id
    );

  await SecurityAudit.recordSafe(
    ctx,
    {
      actorUserId:
        admin.user_id,
      action:
        "admin.user_apartment_add",
      targetType:
        "user_apartment",
      targetId:
        String(assignmentId),
      details: {
        user_id:
          userId,
        apartment_id:
          apartmentId,
        relation_type:
          relationType,
      },
    }
  );

  return {
    ok: true,
    assignment_id:
      assignmentId
  };
});

// =========================
// REMOVE USER APARTMENT
// =========================
Router.register("POST", "/api/admin/remove-user-apartment", async (ctx) => {
  const admin =
    await Auth.requireAdmin(ctx);

  if (!admin) {
    return {
      error: "forbidden"
    };
  }

  const body =
    await ctx.request
      .json()
      .catch(() => ({}));

  const assignmentId =
    normalizePositiveInteger(
      body.assignment_id
    );

  if (!assignmentId) {
    return {
      error:
        "invalid_assignment_id"
    };
  }

  const existing =
    await ctx.env.DB.prepare(`
      SELECT rowid
      FROM user_apartments
      WHERE rowid = ?
      LIMIT 1
    `)
      .bind(assignmentId)
      .first();

  if (!existing) {
    return {
      error:
        "assignment_not_found"
    };
  }

  const result =
    await ctx.env.DB.prepare(`
      DELETE FROM user_apartments
      WHERE rowid = ?
    `)
      .bind(assignmentId)
      .run();

  if (
    Number(
      result?.meta?.changes || 0
    ) !== 1
  ) {
    return {
      error:
        "assignment_delete_failed"
    };
  }

  await SecurityAudit.recordSafe(
    ctx,
    {
      actorUserId:
        admin.user_id,
      action:
        "admin.user_apartment_remove",
      targetType:
        "user_apartment",
      targetId:
        String(assignmentId),
    }
  );

  return {
    ok: true
  };
});

// =========================
// JWT (WORKER SAFE)
// Stage 2I-SR2:
// HS256 access tokens with mandatory iat/exp.
// Existing pre-SR2 tokens without lifetime claims are intentionally rejected.
// Authorization roles are never trusted from the token; Auth.user()
// reloads current user status and roles from Main D1 on every request.
// =========================

const JWT_TTL_SECONDS =
  12 * 60 * 60;

const JWT_CLOCK_SKEW_SECONDS =
  60;

function jwtBase64UrlEncodeJson(
  value
) {
  const bytes =
    new TextEncoder().encode(
      JSON.stringify(value)
    );

  let binary = "";

  for (
    let index = 0;
    index < bytes.length;
    index += 1
  ) {
    binary +=
      String.fromCharCode(
        bytes[index]
      );
  }

  return btoa(binary)
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function jwtBase64UrlDecodeBytes(
  value
) {
  let normalized =
    String(value || "")
      .replace(/-/g, "+")
      .replace(/_/g, "/");

  while (
    normalized.length % 4
  ) {
    normalized += "=";
  }

  const binary =
    atob(normalized);

  return Uint8Array.from(
    binary,
    (character) =>
      character.charCodeAt(0)
  );
}

function jwtBase64UrlDecodeJson(
  value
) {
  const bytes =
    jwtBase64UrlDecodeBytes(
      value
    );

  return JSON.parse(
    new TextDecoder().decode(
      bytes
    )
  );
}

async function signJWT(
  payload,
  secret
) {
  const normalizedSecret =
    String(secret || "");

  if (!normalizedSecret) {
    throw new Error(
      "missing_jwt_secret"
    );
  }

  const nowSeconds =
    Math.floor(
      Date.now() / 1000
    );

  const header = {
    alg: "HS256",
    typ: "JWT",
  };

  const completePayload = {
    ...payload,
    iat:
      nowSeconds,
    exp:
      nowSeconds +
      JWT_TTL_SECONDS,
  };

  const h =
    jwtBase64UrlEncodeJson(
      header
    );

  const p =
    jwtBase64UrlEncodeJson(
      completePayload
    );

  const data =
    new TextEncoder().encode(
      `${h}.${p}`
    );

  const key =
    await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(
        normalizedSecret
      ),
      {
        name: "HMAC",
        hash: "SHA-256",
      },
      false,
      [
        "sign",
      ]
    );

  const signature =
    new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        key,
        data
      )
    );

  let binarySignature = "";

  for (
    let index = 0;
    index <
    signature.length;
    index += 1
  ) {
    binarySignature +=
      String.fromCharCode(
        signature[index]
      );
  }

  const s =
    btoa(binarySignature)
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");

  return `${h}.${p}.${s}`;
}

async function verifyJWT(
  token,
  secret
) {
  try {
    const normalizedSecret =
      String(secret || "");

    if (!normalizedSecret) {
      return null;
    }

    const parts =
      String(token || "")
        .split(".");

    if (
      parts.length !== 3
    ) {
      return null;
    }

    const [
      h,
      p,
      s,
    ] = parts;

    if (
      !h ||
      !p ||
      !s
    ) {
      return null;
    }

    const header =
      jwtBase64UrlDecodeJson(
        h
      );

    if (
      header?.alg !== "HS256" ||
      header?.typ !== "JWT"
    ) {
      return null;
    }

    const data =
      new TextEncoder().encode(
        `${h}.${p}`
      );

    const key =
      await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(
          normalizedSecret
        ),
        {
          name: "HMAC",
          hash: "SHA-256",
        },
        false,
        [
          "verify",
        ]
      );

    const signature =
      jwtBase64UrlDecodeBytes(
        s
      );

    const valid =
      await crypto.subtle.verify(
        "HMAC",
        key,
        signature,
        data
      );

    if (!valid) {
      return null;
    }

    const payload =
      jwtBase64UrlDecodeJson(
        p
      );

    const userId =
      Number(
        payload?.user_id
      );

    const issuedAt =
      Number(
        payload?.iat
      );

    const expiresAt =
      Number(
        payload?.exp
      );

    if (
      !Number.isInteger(userId) ||
      userId <= 0 ||
      !Number.isInteger(issuedAt) ||
      !Number.isInteger(expiresAt)
    ) {
      return null;
    }

    const nowSeconds =
      Math.floor(
        Date.now() / 1000
      );

    if (
      issuedAt >
        nowSeconds +
          JWT_CLOCK_SKEW_SECONDS
    ) {
      return null;
    }

    if (
      expiresAt <=
        nowSeconds -
          JWT_CLOCK_SKEW_SECONDS
    ) {
      return null;
    }

    if (
      expiresAt <= issuedAt ||
      expiresAt - issuedAt >
        JWT_TTL_SECONDS +
          JWT_CLOCK_SKEW_SECONDS
    ) {
      return null;
    }

    return {
      ...payload,
      user_id:
        userId,
      iat:
        issuedAt,
      exp:
        expiresAt,
    };

  } catch (error) {
    console.error(
      "JWT VERIFY ERROR:",
      error
    );

    return null;
  }
}

// =========================
// APARTMENTS FULL
// Stage 2I-5B6:
// Apartment list remains non-PII.
// Main D1 returns pseudonymous Nick together with user ID so
// Admin Apartments can search owners/residents by Nick without
// decrypting PII or querying PII_DB.
// =========================

Router.register("GET", "/api/apartments/full", async (ctx) => {

  const admin = await Auth.requireAdminReader(ctx);

  if (!admin) {
    return {
      error: "forbidden",
    };
  }

  const apartments = await ctx.env.DB.prepare(`
    SELECT *
    FROM apartments
    ORDER BY number
  `).all();

  const owners = await ctx.env.DB.prepare(`
    SELECT
      ua.apartment_id,
      ua.user_id AS id,
      u.nick
    FROM user_apartments ua
    JOIN users u
      ON u.id = ua.user_id
    WHERE ua.relation_type = 'owner'
  `).all();

  const residents = await ctx.env.DB.prepare(`
    SELECT
      ua.apartment_id,
      ua.user_id AS id,
      u.nick
    FROM user_apartments ua
    JOIN users u
      ON u.id = ua.user_id
    WHERE ua.relation_type = 'resident'
  `).all();

  const ownersMap = {};
  for (const owner of (owners.results || [])) {
    if (!ownersMap[owner.apartment_id]) {
      ownersMap[owner.apartment_id] = [];
    }

    ownersMap[owner.apartment_id].push({
      id: owner.id,
      nick: owner.nick || null,
    });
  }

  const residentsMap = {};
  for (const resident of (residents.results || [])) {
    if (!residentsMap[resident.apartment_id]) {
      residentsMap[resident.apartment_id] = [];
    }

    residentsMap[resident.apartment_id].push({
      id: resident.id,
      nick: resident.nick || null,
    });
  }

  return (apartments.results || []).map(
    (apartment) => ({
      ...apartment,
      owners:
        ownersMap[apartment.id] || [],
      residents:
        residentsMap[apartment.id] || [],
    })
  );

});

// =========================
// URGENT ANNOUNCEMENT PUSH DELIVERY
// =========================

function base64UrlToBytes(value) {
  const normalized = String(value || "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  const padding =
    "=".repeat(
      (
        4 -
        (
          normalized.length %
          4
        )
      ) % 4
    );

  const binary =
    atob(
      normalized +
      padding
    );

  return Uint8Array.from(
    binary,
    (character) =>
      character.charCodeAt(0)
  );
}

function bytesToBase64Url(bytes) {
  let binary = "";

  for (
    let index = 0;
    index < bytes.length;
    index += 1
  ) {
    binary += String.fromCharCode(
      bytes[index]
    );
  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function concatBytes(...arrays) {
  const totalLength =
    arrays.reduce(
      (
        sum,
        array
      ) =>
        sum +
        array.length,
      0
    );

  const result =
    new Uint8Array(
      totalLength
    );

  let offset = 0;

  for (
    const array of arrays
  ) {
    result.set(
      array,
      offset
    );

    offset +=
      array.length;
  }

  return result;
}

function uint32BigEndian(value) {
  const bytes =
    new Uint8Array(4);

  new DataView(
    bytes.buffer
  ).setUint32(
    0,
    value,
    false
  );

  return bytes;
}

async function hmacSha256(
  keyBytes,
  dataBytes
) {
  const key =
    await crypto.subtle
      .importKey(
        "raw",
        keyBytes,
        {
          name: "HMAC",
          hash: "SHA-256",
        },
        false,
        [
          "sign",
        ]
      );

  return new Uint8Array(
    await crypto.subtle
      .sign(
        "HMAC",
        key,
        dataBytes
      )
  );
}

async function hkdfExpand(
  pseudoRandomKey,
  info,
  length
) {
  const output =
    new Uint8Array(length);

  let previous =
    new Uint8Array(0);

  let generated = 0;
  let counter = 1;

  while (
    generated <
    length
  ) {
    const block =
      await hmacSha256(
        pseudoRandomKey,
        concatBytes(
          previous,
          info,
          new Uint8Array([
            counter,
          ])
        )
      );

    const remaining =
      length -
      generated;

    const copyLength =
      Math.min(
        block.length,
        remaining
      );

    output.set(
      block.slice(
        0,
        copyLength
      ),
      generated
    );

    previous = block;
    generated +=
      copyLength;
    counter += 1;
  }

  return output;
}

async function hkdf(
  salt,
  inputKeyMaterial,
  info,
  length
) {
  const pseudoRandomKey =
    await hmacSha256(
      salt,
      inputKeyMaterial
    );

  return await hkdfExpand(
    pseudoRandomKey,
    info,
    length
  );
}

async function createVapidJwt(
  endpoint,
  env
) {
  const publicKeyBytes =
    base64UrlToBytes(
      env.VAPID_PUBLIC_KEY
    );

  const privateKeyBytes =
    base64UrlToBytes(
      env.VAPID_PRIVATE_KEY
    );

  if (
    publicKeyBytes.length !==
      65 ||
    publicKeyBytes[0] !==
      4 ||
    privateKeyBytes.length !==
      32
  ) {
    throw new Error(
      "invalid_vapid_keys"
    );
  }

  const x =
    publicKeyBytes.slice(
      1,
      33
    );

  const y =
    publicKeyBytes.slice(
      33,
      65
    );

  const privateKey =
    await crypto.subtle
      .importKey(
        "jwk",
        {
          kty: "EC",
          crv: "P-256",
          x:
            bytesToBase64Url(
              x
            ),
          y:
            bytesToBase64Url(
              y
            ),
          d:
            bytesToBase64Url(
              privateKeyBytes
            ),
          ext: true,
        },
        {
          name: "ECDSA",
          namedCurve:
            "P-256",
        },
        false,
        [
          "sign",
        ]
      );

  const endpointUrl =
    new URL(endpoint);

  const nowSeconds =
    Math.floor(
      Date.now() /
      1000
    );

  const header =
    bytesToBase64Url(
      new TextEncoder()
        .encode(
          JSON.stringify({
            typ: "JWT",
            alg: "ES256",
          })
        )
    );

  const payload =
    bytesToBase64Url(
      new TextEncoder()
        .encode(
          JSON.stringify({
            aud:
              endpointUrl.origin,
            exp:
              nowSeconds +
              12 * 60 * 60,
            sub:
              String(
                env.VAPID_SUBJECT ||
                "mailto:admin@example.com"
              ),
          })
        )
    );

  const unsignedToken =
    `${header}.${payload}`;

  const signature =
    new Uint8Array(
      await crypto.subtle
        .sign(
          {
            name: "ECDSA",
            hash: "SHA-256",
          },
          privateKey,
          new TextEncoder()
            .encode(
              unsignedToken
            )
        )
    );

  return {
    token:
      `${unsignedToken}.${bytesToBase64Url(
        signature
      )}`,

    publicKey:
      env.VAPID_PUBLIC_KEY,
  };
}

async function encryptWebPushPayload(
  subscription,
  payloadObject
) {
  const userPublicKey =
    base64UrlToBytes(
      subscription.p256dh
    );

  const authSecret =
    base64UrlToBytes(
      subscription.auth
    );

  const userKey =
    await crypto.subtle
      .importKey(
        "raw",
        userPublicKey,
        {
          name: "ECDH",
          namedCurve:
            "P-256",
        },
        false,
        []
      );

  const serverKeyPair =
    await crypto.subtle
      .generateKey(
        {
          name: "ECDH",
          namedCurve:
            "P-256",
        },
        true,
        [
          "deriveBits",
        ]
      );

  const serverPublicKey =
    new Uint8Array(
      await crypto.subtle
        .exportKey(
          "raw",
          serverKeyPair
            .publicKey
        )
    );

  const sharedSecret =
    new Uint8Array(
      await crypto.subtle
        .deriveBits(
          {
            name: "ECDH",
            public:
              userKey,
          },
          serverKeyPair
            .privateKey,
          256
        )
    );

  const encoder =
    new TextEncoder();

  const keyInfo =
    concatBytes(
      encoder.encode(
        "WebPush: info"
      ),
      new Uint8Array([
        0,
      ]),
      userPublicKey,
      serverPublicKey
    );

  const inputKeyMaterial =
    await hkdf(
      authSecret,
      sharedSecret,
      keyInfo,
      32
    );

  const salt =
    crypto.getRandomValues(
      new Uint8Array(16)
    );

  const contentEncryptionKey =
    await hkdf(
      salt,
      inputKeyMaterial,
      encoder.encode(
        "Content-Encoding: aes128gcm\0"
      ),
      16
    );

  const nonce =
    await hkdf(
      salt,
      inputKeyMaterial,
      encoder.encode(
        "Content-Encoding: nonce\0"
      ),
      12
    );

  const aesKey =
    await crypto.subtle
      .importKey(
        "raw",
        contentEncryptionKey,
        {
          name: "AES-GCM",
        },
        false,
        [
          "encrypt",
        ]
      );

  const payloadBytes =
    encoder.encode(
      JSON.stringify(
        payloadObject
      )
    );

  const recordPlaintext =
    concatBytes(
      payloadBytes,
      new Uint8Array([
        2,
      ])
    );

  const ciphertext =
    new Uint8Array(
      await crypto.subtle
        .encrypt(
          {
            name: "AES-GCM",
            iv: nonce,
            tagLength: 128,
          },
          aesKey,
          recordPlaintext
        )
    );

  const recordSize =
    4096;

  return concatBytes(
    salt,
    uint32BigEndian(
      recordSize
    ),
    new Uint8Array([
      serverPublicKey.length,
    ]),
    serverPublicKey,
    ciphertext
  );
}

async function ensurePushDeliveriesTable(
  env
) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS push_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      announcement_id INTEGER NOT NULL,
      subscription_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempted_at TEXT,
      sent_at TEXT,
      response_status INTEGER,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(
        announcement_id,
        subscription_id
      ),
      FOREIGN KEY (announcement_id)
        REFERENCES announcements(id),
      FOREIGN KEY (subscription_id)
        REFERENCES push_subscriptions(id)
    )
  `).run();

  await env.DB.prepare(`
    CREATE INDEX IF NOT EXISTS idx_push_deliveries_announcement
    ON push_deliveries(
      announcement_id,
      status
    )
  `).run();
}

function getPushRecipientSql() {
  return `
    EXISTS (
      SELECT 1
      FROM announcement_targets target
      WHERE target.announcement_id = ?
        AND (
          target.target_type = 'all'

          OR (
            target.target_type = 'user'
            AND CAST(
              target.target_value
              AS INTEGER
            ) =
              ps.user_id
          )

          OR (
            target.target_type = 'role'
            AND EXISTS (
              SELECT 1
              FROM user_roles ur
              JOIN roles r
                ON r.id =
                  ur.role_id
              WHERE ur.user_id =
                ps.user_id
                AND r.name =
                  target.target_value
            )
          )

          OR (
            target.target_type = 'apartment'
            AND EXISTS (
              SELECT 1
              FROM user_apartments ua
              WHERE ua.user_id =
                ps.user_id
                AND ua.apartment_id =
                  CAST(
                    target.target_value
                    AS INTEGER
                  )
            )
          )

          OR (
            target.target_type = 'section'
            AND EXISTS (
              SELECT 1
              FROM user_apartments ua
              JOIN apartments apartment
                ON apartment.id =
                  ua.apartment_id
              WHERE ua.user_id =
                ps.user_id
                AND CAST(
                  apartment.section
                  AS TEXT
                ) =
                  target.target_value
            )
          )
        )
    )
  `;
}

function getUrgentPushText(
  announcement,
  language
) {
  const normalizedLanguage =
    String(
      language || "en"
    )
      .trim()
      .toLowerCase();

  const titleMap = {
    en:
      "Urgent MVX announcement",
    lv:
      "Steidzams MVX paziņojums",
    ru:
      "Срочное объявление MVX",
  };

  const fallbackTitle =
    titleMap[
      normalizedLanguage
    ] ||
    titleMap.en;

  return {
    title:
      String(
        announcement.title ||
        fallbackTitle
      ).slice(
        0,
        120
      ),

    body:
      String(
        announcement.content ||
        ""
      )
        .replace(
          /\s+/g,
          " "
        )
        .trim()
        .slice(
          0,
          220
        ),
  };
}

async function sendPushToSubscription(
  env,
  subscription,
  payload
) {
  const endpointValidation =
    validatePushEndpoint(
      subscription?.endpoint
    );

  if (!endpointValidation.ok) {
    throw new Error(
      endpointValidation.error
    );
  }

  const safeEndpoint =
    endpointValidation.endpoint;

  const encryptedBody =
    await encryptWebPushPayload(
      subscription,
      payload
    );

  const vapid =
    await createVapidJwt(
      safeEndpoint,
      env
    );

  return await fetch(
    safeEndpoint,
    {
      method: "POST",

      headers: {
        "Content-Encoding":
          "aes128gcm",

        "Content-Type":
          "application/octet-stream",

        TTL: "86400",

        Urgency: "high",

        Authorization:
          `vapid t=${vapid.token}, k=${vapid.publicKey}`,
      },

      body:
        encryptedBody,
    }
  );
}

async function sendUrgentAnnouncementPushes(
  env,
  announcementId
) {
  if (
    !env.VAPID_PUBLIC_KEY ||
    !env.VAPID_PRIVATE_KEY
  ) {
    console.warn(
      "Push delivery skipped: VAPID is not configured."
    );

    return {
      ok: false,
      skipped: true,
      reason:
        "push_not_configured",
    };
  }

  await ensurePushSubscriptionsTable(
    env
  );

  await ensurePushDeliveriesTable(
    env
  );

  const announcement =
    await getAnnouncementById(
      env,
      announcementId
    );

  if (
    !announcement ||
    announcement.status !==
      "published" ||
    announcement.priority !==
      "important"
  ) {
    return {
      ok: true,
      skipped: true,
      reason:
        "not_urgent_published",
    };
  }

  const nowIso =
    new Date().toISOString();

  if (
    announcement.publish_from &&
    new Date(
      announcement.publish_from
    ) >
      new Date(nowIso)
  ) {
    return {
      ok: true,
      skipped: true,
      reason:
        "publish_not_started",
    };
  }

  if (
    announcement.publish_until &&
    new Date(
      announcement.publish_until
    ) <
      new Date(nowIso)
  ) {
    return {
      ok: true,
      skipped: true,
      reason:
        "publish_expired",
    };
  }

  const subscriptionsResult =
    await env.DB.prepare(`
      SELECT
        ps.id,
        ps.user_id,
        ps.endpoint,
        ps.p256dh,
        ps.auth,
        ps.language
      FROM push_subscriptions ps
      WHERE ps.is_active = 1
        AND ${getPushRecipientSql()}
      ORDER BY ps.id
    `)
      .bind(
        announcementId
      )
      .all();

  const subscriptions =
    subscriptionsResult
      .results || [];

  let sent = 0;
  let failed = 0;
  let skipped = 0;

  for (
    const subscription of
    subscriptions
  ) {
    const createdAt =
      new Date()
        .toISOString();

    const claim =
      await env.DB.prepare(`
        INSERT OR IGNORE INTO push_deliveries (
          announcement_id,
          subscription_id,
          status,
          created_at,
          updated_at
        )
        VALUES (
          ?, ?, 'pending', ?, ?
        )
      `)
        .bind(
          announcementId,
          subscription.id,
          createdAt,
          createdAt
        )
        .run();

    if (
      Number(
        claim?.meta?.changes ||
        0
      ) === 0
    ) {
      skipped += 1;
      continue;
    }

    const localizedText =
      getUrgentPushText(
        announcement,
        subscription.language
      );

    const payload = {
      title:
        localizedText.title,

      body:
        localizedText.body,

      url:
        `/announcements?id=${announcementId}`,

      tag:
        `mvx-urgent-announcement-${announcementId}`,

      announcement_id:
        announcementId,
    };

    const attemptedAt =
      new Date()
        .toISOString();

    try {
      const response =
        await sendPushToSubscription(
          env,
          subscription,
          payload
        );

      const responseStatus =
        Number(
          response.status
        );

      if (response.ok) {
        sent += 1;

        await env.DB.prepare(`
          UPDATE push_deliveries
          SET
            status = 'sent',
            attempted_at = ?,
            sent_at = ?,
            response_status = ?,
            error = NULL,
            updated_at = ?
          WHERE announcement_id = ?
            AND subscription_id = ?
        `)
          .bind(
            attemptedAt,
            attemptedAt,
            responseStatus,
            attemptedAt,
            announcementId,
            subscription.id
          )
          .run();

        await env.DB.prepare(`
          UPDATE push_subscriptions
          SET
            last_success_at = ?,
            last_error_at = NULL,
            updated_at = ?
          WHERE id = ?
        `)
          .bind(
            attemptedAt,
            attemptedAt,
            subscription.id
          )
          .run();

      } else {
        failed += 1;

        try {
          await response.body?.cancel?.();
        } catch {
          // Ignore response-body cleanup failures.
        }

        await env.DB.prepare(`
          UPDATE push_deliveries
          SET
            status = 'failed',
            attempted_at = ?,
            response_status = ?,
            error = ?,
            updated_at = ?
          WHERE announcement_id = ?
            AND subscription_id = ?
        `)
          .bind(
            attemptedAt,
            responseStatus,
            `HTTP ${responseStatus}`,
            attemptedAt,
            announcementId,
            subscription.id
          )
          .run();

        await env.DB.prepare(`
          UPDATE push_subscriptions
          SET
            is_active =
              CASE
                WHEN ? IN (
                  404,
                  410
                )
                  THEN 0
                ELSE is_active
              END,
            last_error_at = ?,
            updated_at = ?
          WHERE id = ?
        `)
          .bind(
            responseStatus,
            attemptedAt,
            attemptedAt,
            subscription.id
          )
          .run();
      }

    } catch (error) {
      failed += 1;

      const errorCode =
        String(
          error?.name ||
          "push_delivery_error"
        )
          .slice(
            0,
            120
          );

      App.logError(
        "push_delivery_error",
        error,
        {
          subscription_id:
            Number(
              subscription.id
            ),
          announcement_id:
            Number(
              announcementId
            ),
        }
      );

      await env.DB.prepare(`
        UPDATE push_deliveries
        SET
          status = 'failed',
          attempted_at = ?,
          error = ?,
          updated_at = ?
        WHERE announcement_id = ?
          AND subscription_id = ?
      `)
        .bind(
          attemptedAt,
          errorCode,
          attemptedAt,
          announcementId,
          subscription.id
        )
        .run();

      await env.DB.prepare(`
        UPDATE push_subscriptions
        SET
          last_error_at = ?,
          updated_at = ?
        WHERE id = ?
      `)
        .bind(
          attemptedAt,
          attemptedAt,
          subscription.id
        )
        .run();
    }
  }

  return {
    ok: true,
    recipients:
      subscriptions.length,
    sent,
    failed,
    skipped,
  };
}

// =========================
// PUSH ENDPOINT VALIDATION
// Stage 2I-SR9:
// outbound push requests are restricted to known Web Push providers.
// =========================
const PUSH_ENDPOINT_ALLOWED_HOSTS =
  new Set([
    "fcm.googleapis.com",
    "updates.push.services.mozilla.com",
    "push.services.mozilla.com",
    "web.push.apple.com",
  ]);

function isAllowedPushEndpointHost(
  hostname
) {
  const normalized =
    String(hostname || "")
      .trim()
      .toLowerCase();

  if (
    PUSH_ENDPOINT_ALLOWED_HOSTS
      .has(normalized)
  ) {
    return true;
  }

  return normalized.endsWith(
    ".push.apple.com"
  );
}

function validatePushEndpoint(
  value
) {
  const raw =
    String(value || "")
      .trim();

  if (
    !raw ||
    raw.length > 4096
  ) {
    return {
      ok: false,
      error:
        "invalid_push_endpoint",
    };
  }

  let url;

  try {
    url =
      new URL(raw);
  } catch {
    return {
      ok: false,
      error:
        "invalid_push_endpoint",
    };
  }

  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    !isAllowedPushEndpointHost(
      url.hostname
    )
  ) {
    return {
      ok: false,
      error:
        "push_endpoint_not_allowed",
    };
  }

  return {
    ok: true,
    endpoint:
      url.toString(),
  };
}

// =========================
// PUSH SUBSCRIPTIONS
// =========================
async function ensurePushSubscriptionsTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      language TEXT,
      device_label TEXT,
      user_agent TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_success_at TEXT,
      last_error_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )
  `).run();

  await env.DB.prepare(`
    CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_active
    ON push_subscriptions(user_id, is_active)
  `).run();
}

Router.register(
  "GET",
  "/api/push/config",
  async (ctx) => {
    const user = await Auth.requireUser(ctx);

    if (!user) {
      return {
        error: "unauthorized",
      };
    }

    const publicKey = String(
      ctx.env.VAPID_PUBLIC_KEY || ""
    ).trim();

    if (!publicKey) {
      return {
        ok: false,
        configured: false,
        error: "push_not_configured",
      };
    }

    return {
      ok: true,
      configured: true,
      vapid_public_key: publicKey,
    };
  }
);

Router.register(
  "GET",
  "/api/push/status",
  async (ctx) => {
    const user = await Auth.requireUser(ctx);

    if (!user) {
      return {
        error: "unauthorized",
      };
    }

    await ensurePushSubscriptionsTable(
      ctx.env
    );

    const result = await ctx.env.DB
      .prepare(`
        SELECT
          COUNT(*) AS active_subscriptions
        FROM push_subscriptions
        WHERE user_id = ?
          AND is_active = 1
      `)
      .bind(user.user_id)
      .first();

    const activeSubscriptions = Number(
      result?.active_subscriptions || 0
    );

    return {
      ok: true,
      subscribed:
        activeSubscriptions > 0,
      active_subscriptions:
        activeSubscriptions,
    };
  }
);

Router.register(
  "POST",
  "/api/push/subscribe",
  async (ctx) => {
    const user = await Auth.requireUser(ctx);

    if (!user) {
      return {
        error: "unauthorized",
      };
    }

    const body = await ctx.request
      .json()
      .catch(() => ({}));

    const subscription =
      body?.subscription || body;

    const endpointValidation =
      validatePushEndpoint(
        subscription?.endpoint
      );

    if (
      !endpointValidation.ok
    ) {
      return {
        error:
          endpointValidation.error,
      };
    }

    const endpoint =
      endpointValidation.endpoint;

    const p256dh = String(
      subscription?.keys?.p256dh ||
      body?.p256dh ||
      ""
    ).trim();

    const auth = String(
      subscription?.keys?.auth ||
      body?.auth ||
      ""
    ).trim();

    if (!p256dh || !auth) {
      return {
        error: "push_keys_required",
      };
    }

    if (
      p256dh.length > 512 ||
      auth.length > 512
    ) {
      return {
        error: "push_subscription_too_large",
      };
    }

    await ensurePushSubscriptionsTable(
      ctx.env
    );

    const now = new Date().toISOString();

    const language = String(
      body?.language || ""
    )
      .trim()
      .slice(0, 16) || null;

    const deviceLabel = String(
      body?.device_label || ""
    )
      .trim()
      .slice(0, 120) || null;

    const userAgent = String(
      body?.user_agent ||
      ctx.request.headers.get(
        "User-Agent"
      ) ||
      ""
    )
      .trim()
      .slice(0, 500) || null;

    await ctx.env.DB.prepare(`
      INSERT INTO push_subscriptions (
        user_id,
        endpoint,
        p256dh,
        auth,
        language,
        device_label,
        user_agent,
        is_active,
        created_at,
        updated_at,
        last_error_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)
      ON CONFLICT(endpoint)
      DO UPDATE SET
        user_id = excluded.user_id,
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        language = excluded.language,
        device_label = excluded.device_label,
        user_agent = excluded.user_agent,
        is_active = 1,
        updated_at = excluded.updated_at,
        last_error_at = NULL
    `)
      .bind(
        user.user_id,
        endpoint,
        p256dh,
        auth,
        language,
        deviceLabel,
        userAgent,
        now,
        now
      )
      .run();

    return {
      ok: true,
      subscribed: true,
    };
  }
);

Router.register(
  "POST",
  "/api/push/unsubscribe",
  async (ctx) => {
    const user = await Auth.requireUser(ctx);

    if (!user) {
      return {
        error: "unauthorized",
      };
    }

    const body = await ctx.request
      .json()
      .catch(() => ({}));

    const endpointValidation =
      validatePushEndpoint(
        body?.endpoint
      );

    if (
      !endpointValidation.ok
    ) {
      return {
        error:
          endpointValidation.error,
      };
    }

    const endpoint =
      endpointValidation.endpoint;

    await ensurePushSubscriptionsTable(
      ctx.env
    );

    const result = await ctx.env.DB
      .prepare(`
        UPDATE push_subscriptions
        SET
          is_active = 0,
          updated_at = ?
        WHERE user_id = ?
          AND endpoint = ?
      `)
      .bind(
        new Date().toISOString(),
        user.user_id,
        endpoint
      )
      .run();

    return {
      ok: true,
      subscribed: false,
      changed:
        Number(
          result?.meta?.changes || 0
        ),
    };
  }
);
