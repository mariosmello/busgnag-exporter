import "dotenv/config";
import fs from "node:fs";
import { DateTime } from "luxon";
import { stringify } from "csv-stringify";

const HOST = process.env.BUGSNAG_HOST || "https://api.bugsnag.com";
const TOKEN = process.env.BUGSNAG_TOKEN;
const PROJECT_ID = process.env.PROJECT_ID;
const ERROR_ID = process.env.ERROR_ID;

const TZ = process.env.TZ || "America/Sao_Paulo";
const OUTPUT = process.env.OUTPUT || "bugsnag_events.csv";

const PER_PAGE = Number(process.env.PER_PAGE || 50);
const MAX_RETRIES = Number(process.env.MAX_RETRIES || 8);
const THROTTLE_MS = Number(process.env.THROTTLE_MS || 250); // Pode deixar baixo

if (!TOKEN) throw new Error("BUGSNAG_TOKEN ausente no .env");
if (!PROJECT_ID) throw new Error("PROJECT_ID ausente no .env");
if (!ERROR_ID) throw new Error("ERROR_ID ausente no .env");

const startUtc = (process.env.START_DATE
        ? DateTime.fromISO(process.env.START_DATE, { zone: TZ })
        : DateTime.now().setZone(TZ).startOf("month")
).toUTC();
const endUtc = (process.env.END_DATE
        ? DateTime.fromISO(process.env.END_DATE, { zone: TZ })
        : DateTime.now().setZone(TZ).endOf("month")
).toUTC();

const headers = { "Authorization": `token ${TOKEN}`, "X-Version": "2" };

// ================== HELPERS ==================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => {
    const delta = Math.floor(ms * 0.2);
    return ms + Math.floor(Math.random() * (2 * delta + 1)) - delta;
};
const parseLink = (h) =>
    (h || "")
        .split(",")
        .map((s) => s.trim())
        .reduce((acc, part) => {
            const m = part.match(/<([^>]+)>;\s*rel="([^"]+)"/);
            if (m) acc[m[2]] = m[1];
            return acc;
        }, {});

const rateLimiter = {
    remaining: 10,
    reset: 0,
    limit: 10
};

async function getRequestSlot() {
    const now = Date.now();

    if (now < rateLimiter.reset) {
        if (rateLimiter.remaining > 0) {
            rateLimiter.remaining--;
            return;
        } else {
            const waitMs = (rateLimiter.reset - now) + jitter(THROTTLE_MS); // Espera + buffer
            console.warn(`[RATE_LIMIT] Limite atingido. Esperando ${Math.ceil(waitMs / 1000)}s pela janela...`);
            await sleep(waitMs);

            rateLimiter.remaining = rateLimiter.limit - 1;
            rateLimiter.reset = Date.now() + 60000; // Assume nova janela de 1min
            return;
        }
    }

    rateLimiter.remaining--;
    return;
}

async function fetchJSON(url, attempt = 1) {
    if (attempt === 1) {
        await getRequestSlot();
    }

    console.log(`[NET] > Fetching (tentativa ${attempt}): ${url.slice(0, 150)}...`);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);

    let res;
    try {
        res = await fetch(url, { headers, signal: controller.signal });
    } catch (err) {
        clearTimeout(timeoutId);
        const retriableErrors = ['ETIMEDOUT', 'EHOSTUNREACH', 'ECONNRESET', 'ECONNREFUSED'];
        const isAbort = err.name === 'AbortError';
        const isNetworkError = err.cause && retriableErrors.includes(err.cause.code);

        if (isAbort || isNetworkError) {
            const errCode = isAbort ? 'TIMEOUT' : err.cause.code;
            console.warn(`[NET] ! Erro (${errCode}) em: ${url.slice(0, 150)}...`);
            if (attempt >= MAX_RETRIES) {
                throw new Error(`Falha (após ${MAX_RETRIES} tentativas) em ${url}: ${err.message}`);
            }
            const baseWait = 1000 * 2 ** attempt;
            const wait = Math.min(60000, jitter(baseWait));
            console.warn(`[NET] ! Retentando em ${wait}ms...`);
            await sleep(wait);
            return fetchJSON(url, attempt + 1);
        } else {
            throw err;
        }
    } finally {
        clearTimeout(timeoutId);
    }

    const limitH = res.headers.get("X-RateLimit-Limit");
    const remainingH = res.headers.get("X-RateLimit-Remaining");

    if (limitH) rateLimiter.limit = Number(limitH);
    if (remainingH) {
        rateLimiter.remaining = Number(remainingH);
    } else if (res.ok) {
        rateLimiter.remaining = Math.max(0, rateLimiter.remaining -1);
    }

    if (rateLimiter.reset <= Date.now() && (limitH || remainingH)) {
        rateLimiter.reset = Date.now() + 60000;
    }

    console.log(`[NET] < ${res.status} ${res.statusText} - ${url.slice(0, 150)}...`);

    if (res.status === 429) {
        const ra = res.headers.get("retry-after"); // ex: "43"
        let waitMs;

        if (ra) {
            waitMs = (Number(ra) * 1000) + jitter(THROTTLE_MS); // Espera exata + buffer
            rateLimiter.remaining = 0;
            rateLimiter.reset = Date.now() + waitMs;
        } else {
            waitMs = Math.min(60000, jitter(1000 * 2 ** attempt));
        }

        if (attempt >= MAX_RETRIES) {
            const body = await res.text().catch(() => "");
            throw new Error(`HTTP ${res.status} em ${url} - ${body.slice(0, 300)}`);
        }

        console.warn(`[NET] ! Rate limit/erro. Retentando em ${Math.round(waitMs)}ms...`);
        await sleep(waitMs);
        return fetchJSON(url, attempt + 1); // Tenta de novo
    }

    if (res.status >= 500 && res.status < 600) {
        if (attempt >= MAX_RETRIES) {
            throw new Error(`HTTP ${res.status} em ${url}`);
        }
        const baseWait = 1000 * 2 ** attempt;
        const wait = Math.min(60000, jitter(baseWait));
        console.warn(`[NET] ! Erro 5xx. Retentando em ${wait}ms...`);
        await sleep(wait);
        return fetchJSON(url, attempt + 1);
    }

    if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status} em ${url} - ${body.slice(0, 300)}`);
    }

    const link = parseLink(res.headers.get("link"));
    const data = await res.json();
    return { data, link };
}
async function* paginate(url) {
    let next = url;
    while (next) {
        const { data, link } = await fetchJSON(next);
        yield data;
        next = link.next || null;
    }
}

const inRange = (iso) => {
    if (!iso) return false;
    const d = DateTime.fromISO(iso, { zone: "utc" });
    return d >= startUtc && d <= endUtc;
};

const pick = (obj, path, fallback = "") =>
    path.reduce((o, k) => (o && o[k] != null ? o[k] : undefined), obj) ?? fallback;

const columns = [
    "event_id",
    "received_at",
    "error_class",
    "message",
    "request_url",
    "request_method",
    "statusCode",
    "phoneNumber"
];
const csv = stringify({ header: true, columns });
const out = fs.createWriteStream(OUTPUT);
csv.pipe(out);

// ================== MAIN ==================
console.log(`[i] Projeto:  ${PROJECT_ID}`);
console.log(`[i] Error ID: ${ERROR_ID}`);
console.log(`[i] Intervalo UTC: ${startUtc.toISO()} → ${endUtc.toISO()}`);
console.log(`[i] per_page=${PER_PAGE}  retries=${MAX_RETRIES}`);
console.log(`[i] Gerando: ${OUTPUT}`);

let eventsListed = 0;
let eventsInRange = 0;
let eventsWritten = 0;

const baseListUrl = `${HOST}/projects/${PROJECT_ID}/errors/${ERROR_ID}/events?per_page=${PER_PAGE}`;
const detailUrl = (eventId) => `${HOST}/projects/${PROJECT_ID}/events/${eventId}`;

console.log("[MAIN] Iniciando processamento em modo streaming (com rate limit inteligente)...");

let shouldStopPaging = false;

try {
    for await (const page of paginate(baseListUrl)) {
        console.log(`[MAIN] ...página recebida com ${page.length} eventos.`);
        if (!page.length) break;

        for (const ev of page) {
            eventsListed++;

            if (inRange(ev.received_at)) {
                eventsInRange++;

                console.log(`[DETAIL] (${eventsWritten + 1}) Buscando id: ${ev.id}`);
                let data;
                try {
                    const { data: detailData } = await fetchJSON(detailUrl(ev.id));
                    data = detailData;
                    console.log(`[DETAIL] (${eventsWritten + 1}) Recebido id: ${ev.id}`);
                } catch (err) {
                    console.error(`[ERROR] Falha ao buscar detalhe do evento ${ev.id}: ${err.message}. Pulando...`);
                    continue;
                }

                const c = {
                    id: ev.id,
                    received_at: ev.received_at || "",
                    fallbackErrorClass: ev.error_class || "",
                    fallbackMessage: ev.message || ""
                };

                const errClass = data.error_class || c.fallbackErrorClass || "";
                const message = data.message || c.fallbackMessage || "";
                const requestUrl =
                    pick(data, ["request", "url"]) ||
                    pick(data, ["metaData", "request", "url"]) || "";
                const requestMethod =
                    pick(data, ["request", "httpMethod"]) ||
                    pick(data, ["request", "method"]) ||
                    pick(data, ["metaData", "request", "method"]) || "";
                const statusCode =
                    pick(data, ["metaData", "response", "statusCode"]) ||
                    pick(data, ["metaData", "errorLog", "status"]) ||
                    pick(data, ["request", "statusCode"]) || "";
                const phoneNumber =
                    pick(data, ["metaData", "request", "body", "variables", "phoneNumber"]) ||
                    pick(data, ["metaData", "request", "body", "phoneNumber"]) ||
                    pick(data, ["request", "body", "variables", "phoneNumber"]) ||
                    pick(data, ["metaData", "phoneNumber"]) || "";

                csv.write([
                    c.id,
                    c.received_at,
                    errClass,
                    message,
                    requestUrl,
                    requestMethod,
                    statusCode,
                    phoneNumber
                ]);
                eventsWritten++;
                console.log(`[CSV] Linha ${eventsWritten} gravada.`);

            } else {
                if (ev.received_at) {
                    const d = DateTime.fromISO(ev.received_at, { zone: "utc" });
                    if (d < startUtc) {
                        console.log(`[MAIN] ...evento ${ev.id} (${ev.received_at}) é anterior ao início do intervalo. Parando paginação.`);
                        shouldStopPaging = true;
                        break;
                    }
                }
            }
        }

        if (shouldStopPaging) {
            break;
        }
    }
} catch (error) {
    console.error("[ERRO FATAL]", error);
} finally {
    csv.end();
    await new Promise((r) => out.on("close", r));
}

console.log("[MAIN] Processamento concluído.");
console.log(`[✓] Eventos listados:      ${eventsListed}`);
console.log(`[✓] Eventos no intervalo:  ${eventsInRange}`);
console.log(`[✓] Linhas gravadas (CSV): ${eventsWritten}`);
console.log(`[✓] Arquivo: ${OUTPUT}`);