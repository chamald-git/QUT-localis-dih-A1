import { genai, INSIGHT_MODEL } from '../config/gemini.js';
import { assembleInsightContext } from './insights.service.js';
import { userPrompt } from './insight-prompt.js';
import { parseInsightResponse } from './insight-response.js';
import { buildSnapshot } from './insight-snapshot.js';
import { rateLimitDetails } from './rate-limit-details.js';
import { logger } from '../utils/logger.js';
import { ApiError } from '../utils/ApiError.js';

// Headroom for up to ~5 layered chart specs + the narrative in one JSON reply.
// Charts carry no inline data (the server attaches rows), but layered specs with
// tooltips/transforms/filters add up; too low truncates the JSON and parsing fails.
const MAX_OUTPUT_TOKENS = 24_576;

/** True for Gemini rate-limit / quota-exhausted errors. */
function isRateLimit(err) {
  return (
    err?.status === 429 ||
    /\b429\b|quota|rate.?limit|RESOURCE_EXHAUSTED/i.test(err?.message ?? '')
  );
}

const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.5-flash';
const RETRY_DELAYS_MS = [800, 2000];

/** True for transient Gemini overload errors (503 UNAVAILABLE). */
function isOverloaded(err) {
  return (
    err?.status === 503 ||
    /\b503\b|UNAVAILABLE|overloaded|high demand/i.test(err?.message ?? '')
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retries transient 503 overloads with backoff on the primary model, then makes
 * one attempt on the fallback model before giving up.
 */
async function generateWithResilience(request) {
  const models = [...new Set([INSIGHT_MODEL, FALLBACK_MODEL])];
  let lastErr;
  for (const model of models) {
    const delays = model === INSIGHT_MODEL ? [0, ...RETRY_DELAYS_MS] : [0];
    for (const delay of delays) {
      if (delay) await sleep(delay);
      try {
        return await genai.models.generateContent({ ...request, model });
      } catch (err) {
        if (!isOverloaded(err)) throw err;
        lastErr = err;
        logger.warn({ model, delay }, 'Gemini overloaded, retrying');
      }
    }
  }
  throw lastErr;
}

/**
 * Call Gemini with the role-framed prompt + the inlined DATA rows, then shape the
 * structured JSON into { narrative, charts[] }. The prompt (insight-prompt.js)
 * and the parsing/validation (insight-response.js) are pure and unit-tested; this
 * function is the thin SDK wrapper around them.
 *
 * @param {string} role  reader role (government | dmo | operator | admin)
 * @param {{ appliedFilters: object, data: object[], spend?: object[]|null }} context
 */
export async function generateInsight(role, context) {
  // Spend is a second dataset (region×category); include it only when requested
  // so tourism-only requests send the exact same payload as before.
  const payload = { appliedFilters: context.appliedFilters, data: context.data };
  if (context.spend) payload.spend = context.spend;
  const dataText = JSON.stringify(payload);
  const parts = [
    { text: userPrompt(role, context.appliedFilters) },
    { text: `\nDATA:\n${dataText}` },
  ];

  const response = await generateWithResilience({
    contents: [{ role: 'user', parts }],
    config: { responseMimeType: 'application/json', maxOutputTokens: MAX_OUTPUT_TOKENS },
  });

  const raw = response.text;
  if (!raw) throw new Error('Gemini returned an empty response');

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Gemini response was not valid JSON');
  }

  const result = parseInsightResponse(parsed, context);
  const rawChartCount = Array.isArray(parsed.charts) ? parsed.charts.length : 0;
  if (rawChartCount !== result.charts.length) {
    logger.warn(
      { role, dropped: rawChartCount - result.charts.length },
      'Dropped invalid chart(s) from Gemini response',
    );
  }
  return result;
}

/**
 * End-to-end for one insight request: assemble the data context, generate the
 * role-framed narrative + charts, and compose the response.
 *
 * No KPIs and no response caching (both backlog); the AI-failure fallback is
 * backlog too (DIH-70). Validation errors (ApiError) propagate; a Gemini
 * rate-limit maps to 429; anything else rethrows (→ 500 via the error handler).
 *
 * @param {{ role: string, regions?: string[], metrics?: string[], period?: string }} params
 * @returns {Promise<{ role: string, appliedFilters: object, snapshot: object[], narrative: string, charts: object[] }>}
 */
export async function getInsight({ role, regions, metrics, period }) {
  try {
    const context = await assembleInsightContext({ regions, metrics, period });
    // Deterministic per-region snapshot (drives the Government choropleths) — computed
    // server-side from the same rows, independent of the model. See insight-snapshot.js.
    const snapshot = buildSnapshot(context.data, context.appliedFilters.metrics);
    const { narrative, charts } = await generateInsight(role, context);
    return { role, appliedFilters: context.appliedFilters, snapshot, narrative, charts };
  } catch (err) {
    if (err instanceof ApiError) throw err; // validation (400) — propagate
    if (isRateLimit(err)) {
      const details = rateLimitDetails(err);
      logger.warn({ rateLimit: details }, 'Gemini rate limit / quota exhausted');
      throw new ApiError(
        429,
        'RATE_LIMITED',
        'Gemini rate limit reached — please try again shortly.',
        details,
      );
    }
    throw err;
  }
}
