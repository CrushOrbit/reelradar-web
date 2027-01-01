
/*
 * ReelRadar SceneFinder V6.0
 * Google Lens + Gemini + AMODB
 *
 * Preserves V5.9 candidate recovery, metadata,
 * posters, synopsis and fallback models.
 *
 * V6.0:
 * - Always attempts verification for validated scenes
 * - Adds strong possible match classification
 * - Separates scene verification from metadata matching
 * - Preserves existing frontend response fields
 *
 * Fallback tiers (after Gemini discovery):
 * - Google-first: the written clues are searched on
 *   Google via SerpAPI and an AI (Gemini, else the
 *   second AI) filters the results into candidates;
 *   if no AI can filter, the result snippets are
 *   scored directly as plot evidence. Shares the
 *   Lens SerpAPI quota, hard-capped per request.
 *   Listicle/roundup titles in the web pool are
 *   blocked unless the AMODB catalogue validates
 *   them as real productions with that exact title.
 *   The surviving pool is deep-read: up to four
 *   result pages are fetched and their most
 *   plot-relevant text replaces the bare snippet as
 *   evidence for both the AI filter and the scoring
 *   path. A Google-first winner is then checked
 *   against that plot text (verifiedByPlot) before
 *   it is presented.
 * - Answer memory: a curated JSON file
 *   (answer-memory.json, edited by hand in commits —
 *   the function never writes it) of previously
 *   verified clue signatures. A text search whose
 *   concepts and keywords cover a signature is
 *   answered from memory when the catalogue still
 *   validates the title.
 * - Optional second AI via an OpenAI-compatible API
 *   identifying from the clues alone
 * - Plot-aware AMODB catalogue matcher over the
 *   written clues (title + overview + genres)
 *
 * Environment variables:
 * GEMINI_API_KEY
 * SERPAPI_API_KEY
 * AMODB_API_KEY
 * SCENEFINDER_MODEL (optional)
 * SCENEFINDER_SEARCH_MODEL (optional)
 * SCENEFINDER_FALLBACK_MODELS (optional)
 * ALT_AI_API_KEY (optional, enables second-AI tier)
 * ALT_AI_BASE_URL (optional, default Groq)
 * ALT_AI_MODEL (optional, default openai/gpt-oss-120b)
 */

import { readFileSync } from 'node:fs';

const VERSION = '6.0';

const MODEL =
  process.env.SCENEFINDER_MODEL ||
  'gemini-3.5-flash-lite';

const SEARCH_MODEL =
  process.env.SCENEFINDER_SEARCH_MODEL ||
  'gemini-3.8-flash';

const MODELS = [
  ...new Set([
    MODEL,
    SEARCH_MODEL,
    ...(process.env.SCENEFINDER_FALLBACK_MODELS || '')
      .split(',')
      .map(x => x.trim())
      .filter(Boolean)
  ])
];

const MAX_IMAGE_LENGTH = 6000000;
const LENS_MAX_BYTES = 500000;

const cooldowns = new Map();
let lensCooldown = 0;

const wait = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

const send = (res, status, body) =>
  res.status(status).json(body);

function formatTitle(value) {
  return String(value || '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function norm(value) {
  return formatTitle(value)
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function sameTitle(a, b) {
  return Boolean(norm(a)) && norm(a) === norm(b);
}

function validYear(value) {
  if (
    value === null ||
    value === undefined ||
    value === ''
  ) {
    return null;
  }

  const year = Number(value);

  return Number.isInteger(year) &&
    year >= 1880 &&
    year <= 2100
    ? year
    : null;
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function parseJSON(text) {
  const value = String(text || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');

  try {
    return JSON.parse(value);
  } catch {}

  const start = value.indexOf('{');
  const end = value.lastIndexOf('}');

  if (start >= 0 && end > start) {
    try {
      return JSON.parse(value.slice(start, end + 1));
    } catch {}
  }

  return null;
}

function parseImage(image) {
  if (typeof image !== 'string') return null;

  if (image.length > MAX_IMAGE_LENGTH) {
    return { tooLarge: true };
  }

  const match = image.match(
    /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/
  );

  if (!match) return null;

  const data = match[2].replace(/\s/g, '');

  if (!data || data.length % 4 !== 0) {
    return null;
  }

  return {
    mime_type:
      match[1] === 'image/jpg'
        ? 'image/jpeg'
        : match[1],
    data
  };
}

function sanitize(raw) {
  return {
    imageType:
      ['poster', 'scene', 'unknown'].includes(raw?.imageType)
        ? raw.imageType
        : 'unknown',

    visibleTitle: raw?.visibleTitle
      ? formatTitle(raw.visibleTitle).slice(0, 150)
      : null,

    visualEvidence:
      String(raw?.visualEvidence || '').slice(0, 700),

    dialogue: raw?.dialogue
      ? String(raw.dialogue).slice(0, 250)
      : null,

    socialContext: raw?.socialContext
      ? String(raw.socialContext).slice(0, 650)
      : null,

    confidence:
      ['High', 'Medium', 'Low'].includes(raw?.confidence)
        ? raw.confidence
        : 'Low',

    candidates:
      (Array.isArray(raw?.candidates)
        ? raw.candidates
        : [])
        .filter(x =>
          typeof x?.title === 'string' &&
          x.title.trim()
        )
        .slice(0, 8)
        .map(x => ({
          title: formatTitle(x.title).slice(0, 150),
          year: validYear(x.year),
          type:
            x.type === 'tv'
              ? 'tv'
              : x.type === 'movie'
                ? 'movie'
                : null,
          reason: String(x.reason || '').slice(0, 350),
          source: 'gemini'
        }))
  };
}

function isQuotaError(status, error) {
  return status === 429 ||
    /quota|limit|credits|exhaust|insufficient balance/i
      .test(JSON.stringify(error || ''));
}

/* ---------- Google Lens ---------- */

async function googleLens(image, key) {
  if (!key || Date.now() < lensCooldown) {
    return null;
  }

  try {
    let bytes = Buffer.from(image.data, 'base64');
    let mime = image.mime_type;

    if (bytes.length > LENS_MAX_BYTES) {
      const { default: sharp } = await import('sharp');

      let reduced = null;

      for (const width of [900, 700, 520, 380]) {
        const output = await sharp(bytes)
          .resize({
            width,
            withoutEnlargement: true
          })
          .jpeg({
            quality: 65,
            mozjpeg: true
          })
          .toBuffer();

        if (output.length <= LENS_MAX_BYTES) {
          reduced = output;
          break;
        }
      }

      if (!reduced) return null;

      bytes = reduced;
      mime = 'image/jpeg';
    }

    const form = new FormData();

    form.append('api_key', key);
    form.append(
      'image',
      new Blob([bytes], { type: mime }),
      'scene.jpg'
    );

    const uploadController = new AbortController();
    const uploadTimer = setTimeout(
      () => uploadController.abort(),
      9000
    );

    let uploaded;

    try {
      const response = await fetch(
        'https://serpapi.com/image',
        {
          method: 'POST',
          body: form,
          signal: uploadController.signal
        }
      );

      uploaded = await response.json().catch(() => ({}));

      if (
        !response.ok ||
        uploaded.error ||
        !uploaded.image_id
      ) {
        if (isQuotaError(response.status, uploaded.error)) {
          lensCooldown = Date.now() + 3600000;
        }

        console.warn(
          'Lens upload failed',
          response.status
        );

        return null;
      }
    } finally {
      clearTimeout(uploadTimer);
    }

    const url = new URL(
      'https://serpapi.com/search.json'
    );

    for (const [keyName, value] of Object.entries({
      engine: 'google_lens',
      image_id: uploaded.image_id,
      type: 'all',
      hl: 'en',
      api_key: key
    })) {
      url.searchParams.set(keyName, value);
    }

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      16000
    );

    try {
      const response = await fetch(url, {
        signal: controller.signal
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok || data.error) {
        if (isQuotaError(response.status, data.error)) {
          lensCooldown = Date.now() + 3600000;
        }

        console.warn(
          'Lens search failed',
          response.status
        );

        return null;
      }

      const matches = [
        ...(data.exact_matches || []).map(x => ({
          ...x,
          matchKind: 'exact'
        })),
        ...(data.visual_matches || []).map(x => ({
          ...x,
          matchKind: 'visual'
        }))
      ]
        .slice(0, 15)
        .map(x => ({
          title: String(x.title || '').slice(0, 180),
          source: String(x.source || '').slice(0, 100),
          link: safeUrl(x.link),
          thumbnail: safeUrl(x.thumbnail),
          matchKind: x.matchKind
        }));

      return {
        matches,
        status: 'ok'
      };
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    console.warn(
      'Lens unavailable',
      error.message
    );

    return null;
  }
}

/* ---------- Gemini ---------- */

async function callGemini(
  model,
  parts,
  key,
  search = false
) {
  if (!key) {
    return { ok: false, status: 503 };
  }

  if (Date.now() < (cooldowns.get(model) || 0)) {
    return { ok: false, status: 429 };
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      12000
    );

    try {
      const body = {
        contents: [{
          role: 'user',
          parts
        }],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: 1800
        }
      };

      if (search) {
        body.tools = [{ google_search: {} }];
      } else {
        body.generationConfig.responseMimeType =
          'application/json';
      }

      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': key
          },
          body: JSON.stringify(body),
          signal: controller.signal
        }
      );

      const data = await response.json().catch(() => ({}));

      if (response.ok) {
        const candidate = data.candidates?.[0];

        const text = (candidate?.content?.parts || [])
          .map(part => part.text || '')
          .join('\n');

        if (text.trim()) {
          return {
            ok: true,
            status: 200,
            model,
            text,
            grounding:
              candidate?.groundingMetadata || null
          };
        }

        return {
          ok: false,
          status: 502
        };
      }

      console.warn(
        'Gemini',
        model,
        response.status
      );

      if (response.status === 429) {
        const exhausted =
          /quota exceeded|free.tier|per.day|per day/i
            .test(JSON.stringify(data.error || {}));

        let cooldown = exhausted
          ? 3600000
          : 60000;

        const retry = Number(
          response.headers.get('retry-after')
        );

        if (retry > 0) {
          cooldown = Math.max(
            cooldown,
            retry * 1000
          );
        }

        for (const detail of data.error?.details || []) {
          const delay = detail.retryDelay || '';

          if (/^\d+(\.\d+)?s$/.test(delay)) {
            cooldown = Math.max(
              cooldown,
              parseFloat(delay) * 1000
            );
          }
        }

        cooldowns.set(
          model,
          Date.now() + cooldown
        );

        return {
          ok: false,
          status: 429
        };
      }

      if (
        [500, 503].includes(response.status) &&
        attempt === 0
      ) {
        await wait(500);
        continue;
      }

      return {
        ok: false,
        status: response.status
      };
    } catch (error) {
      console.warn(
        'Gemini unavailable',
        error.message
      );

      if (attempt === 0) {
        await wait(350);
        continue;
      }

      return {
        ok: false,
        status: 503
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: false,
    status: 503
  };
}

async function geminiFallback(
  parts,
  key,
  search = false
) {
  const order = search
    ? [...new Set([SEARCH_MODEL, ...MODELS])]
    : MODELS;

  let last = {
    ok: false,
    status: 503
  };

  for (const model of order) {
    last = await callGemini(
      model,
      parts,
      key,
      search
    );

    if (last.ok) return last;

    if ([401, 403].includes(last.status)) {
      break;
    }
  }

  return last;
}

async function recognize(image, clues, key) {
  const prompt = `
You are ReelRadar SceneFinder.

Identify the movie or television series in a screenshot.

Rules:
- Focus on the actual scene.
- Ignore social-media interface elements.
- Captions and hashtags are weak clues, not proof.
- Recognize season and episode references as TV clues.
- Do not invent actors or production titles.
- If uncertain, provide plausible candidates only when
  you have a recognizable visual or contextual basis.
- Otherwise return an empty candidates array.

Return JSON:
{
  "imageType": "scene",
  "visibleTitle": null,
  "visualEvidence": "",
  "dialogue": null,
  "socialContext": null,
  "confidence": "Low",
  "candidates": [
    {
      "title": "",
      "year": null,
      "type": "movie",
      "reason": ""
    }
  ]
}

Valid types: movie, tv, null.

User clues: ${clues || 'none'}
`;

  const result = await geminiFallback(
    [
      { text: prompt },
      { inline_data: image }
    ],
    key
  );

  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      data: sanitize({})
    };
  }

  const parsed = parseJSON(result.text);

  return parsed
    ? {
        ok: true,
        status: 200,
        data: sanitize(parsed),
        model: result.model,
        fallbackUsed: result.model !== MODEL
      }
    : {
        ok: false,
        status: 502,
        data: sanitize({})
      };
}

/*
 * Text-only recognition: no screenshot, so identify
 * candidates from the written description alone using
 * the grounded Gemini search flow (SEARCH_MODEL first),
 * mirroring groundedRecovery. Returns the same shape
 * as recognize() so the handler pipeline is shared.
 */

async function recognizeText(clues, key) {
  const prompt = `
You are ReelRadar SceneFinder.

Identify the movie or television series a user is
describing from memory. There is NO screenshot —
the written description below is the only evidence.
Use Google Search to check plausible titles against
the details in the description.

Rules:
- Base candidates only on the description: plot
  details, dialogue, performers, setting, era,
  language or country of origin.
- Recognize season and episode references as TV clues.
- Do not invent actors or production titles.
- If uncertain, provide plausible candidates only when
  the description gives a recognizable basis.
- Otherwise return an empty candidates array.

Return JSON only:
{
  "imageType": "unknown",
  "visibleTitle": null,
  "visualEvidence": "One or two sentences summarizing the scene exactly as the user described it",
  "dialogue": null,
  "socialContext": null,
  "confidence": "Low",
  "candidates": [
    {
      "title": "",
      "year": null,
      "type": "movie",
      "reason": ""
    }
  ]
}

Valid types: movie, tv, null.
Set dialogue to an exact quote only when the user
quoted dialogue in the description.

User description: ${clues || 'none'}
`;

  const result = await geminiFallback(
    [{ text: prompt }],
    key,
    true
  );

  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      data: sanitize({})
    };
  }

  const parsed = parseJSON(result.text);

  return parsed
    ? {
        ok: true,
        status: 200,
        data: sanitize(parsed),
        model: result.model,
        fallbackUsed: result.model !== SEARCH_MODEL
      }
    : {
        ok: false,
        status: 502,
        data: sanitize({})
      };
}

/* ---------- Alternative AI (second provider) ---------- */

/*
 * Optional second-AI tier, tried when Gemini discovery
 * produced no validated candidates and before the
 * catalogue fallback. Uses any OpenAI-compatible
 * chat-completions endpoint, configured only by env:
 *
 *   ALT_AI_API_KEY   (required to enable the tier)
 *   ALT_AI_BASE_URL  (default https://api.groq.com/openai/v1)
 *   ALT_AI_MODEL     (default openai/gpt-oss-120b)
 *
 * Text-only: the provider receives the written clues
 * plus any first-pass screenshot description, never
 * the image itself. Its candidates are parsed and
 * sanitized exactly like Gemini candidates and then
 * run through the same merge/validate/verify pipeline.
 */

function altAiConfig() {
  return {
    key:
      process.env.ALT_AI_API_KEY || '',

    baseUrl: (
      process.env.ALT_AI_BASE_URL ||
      'https://api.groq.com/openai/v1'
    ).replace(/\/+$/, ''),

    model:
      process.env.ALT_AI_MODEL ||
      'openai/gpt-oss-120b'
  };
}

/*
 * Shared OpenAI-compatible chat-completions call for
 * the second-AI provider. Returns the raw message
 * text; callers parse and sanitize it themselves.
 */

async function callAltAI(prompt, config) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    15000
  );

  try {
    const response = await fetch(
      `${config.baseUrl}/chat/completions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.key}`
        },
        body: JSON.stringify({
          model: config.model,
          temperature: 0.1,
          max_tokens: 3000,
          response_format: {
            type: 'json_object'
          },
          messages: [
            { role: 'user', content: prompt }
          ]
        }),
        signal: controller.signal
      }
    );

    if (!response.ok) {
      console.warn(
        'Alt AI',
        response.status
      );

      return {
        ok: false,
        status: response.status
      };
    }

    const data =
      await response.json().catch(() => ({}));

    const text =
      data.choices?.[0]?.message?.content || '';

    if (!text.trim()) {
      return {
        ok: false,
        status: 502
      };
    }

    return {
      ok: true,
      status: 200,
      text,
      model: data.model || config.model
    };
  } catch (error) {
    console.warn(
      'Alt AI unavailable',
      error.message
    );

    return {
      ok: false,
      status: 503
    };
  } finally {
    clearTimeout(timer);
  }
}

async function recognizeAltAI(clues, rec, config) {
  const prompt = `
You are ReelRadar SceneFinder.

Identify the movie or television series a user is
trying to remember. You are given a written
description and, when available, a description of a
screenshot produced by another vision model. There
is no image attached to this request.

Rules:
- Base candidates only on the supplied text: plot
  details, dialogue, performers, setting, era,
  language or country of origin.
- Recognize season and episode references as TV clues.
- Do not invent actors or production titles.
- If uncertain, provide plausible candidates only when
  the description gives a recognizable basis.
- Otherwise return an empty candidates array.

Return JSON only:
{
  "imageType": "unknown",
  "visibleTitle": null,
  "visualEvidence": "One or two sentences summarizing the scene exactly as described",
  "dialogue": null,
  "socialContext": null,
  "confidence": "Low",
  "candidates": [
    {
      "title": "",
      "year": null,
      "type": "movie",
      "reason": ""
    }
  ]
}

Valid types: movie, tv, null.
Set dialogue to an exact quote only when the user
quoted dialogue in the description.

User description: ${clues || 'none'}

Screenshot description from first-pass analysis:
${rec?.visualEvidence || 'none'}

Visible dialogue from the screenshot:
${rec?.dialogue || 'none'}
`;

  const result = await callAltAI(
    prompt,
    config
  );

  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      data: sanitize({})
    };
  }

  const parsed = parseJSON(result.text);

  if (!parsed) {
    return {
      ok: false,
      status: 502,
      data: sanitize({})
    };
  }

  const clean = sanitize(parsed);

  clean.candidates = clean.candidates.map(x => ({
    ...x,
    source: 'alt_ai'
  }));

  return {
    ok: true,
    status: 200,
    data: clean,
    model: result.model
  };
}

/* ---------- Lens candidate extraction ---------- */

function extractLensHints(lens) {
  if (!lens?.matches?.length) return [];

  const hints = [];

  const patterns = [
    /(?:movie|film|series|drama)\s*:\s*([^|–—#]{3,70})/i,
    /(?:title|name)\s*:\s*([^|–—#]{3,70})/i,
    /🎬\s*([^|–—#]{3,70})/u
  ];

  for (const item of lens.matches) {
    const text = String(item.title || '');

    const tv =
      /\b(?:season|episode|s\d{1,2}e\d{1,2}|tv series|television series|tv show)\b/i
        .test(text);

    const extracted = [];

    for (const pattern of patterns) {
      const match = text.match(pattern);

      if (match) extracted.push(match[1]);
    }

    if (
      /\b(?:movie|film|series|drama|trailer)\b/i
        .test(text)
    ) {
      for (const match of text.matchAll(
        /["“‘']([^"”’']{3,70})["”’']/g
      )) {
        extracted.push(match[1]);
      }
    }

    for (let title of extracted) {
      title = formatTitle(title)
        .replace(/\s*\((?:19|20)\d{2}\).*$/, '')
        .replace(
          /\s+(?:official trailer|movie clip|film scene|review|explained).*$/i,
          ''
        )
        .trim();

      if (
        title.length < 3 ||
        title.length > 65
      ) {
        continue;
      }

      hints.push({
        title,
        year: null,
        type: tv ? 'tv' : null,
        reason:
          'Production title lead from Google Lens',
        source: 'lens'
      });

      break;
    }
  }

  return hints.slice(0, 8);
}

async function interpretLens(lens, rec, key) {
  if (!lens?.matches?.length || !key) {
    return [];
  }

  const prompt = `
Extract actual movie or TV production titles from these
Google Lens results.

Reject:
- Dialogue
- Social-media captions
- Usernames
- Hashtags
- Incomplete sentences
- Unrelated page headings

TV season or episode references suggest television.

Screenshot:
${rec.visualEvidence || 'unknown'}

Lens:
${JSON.stringify(lens.matches.map(x => ({
  title: x.title,
  source: x.source,
  matchKind: x.matchKind
})))}

Return JSON:
{
  "candidates": [
    {
      "title": "",
      "year": null,
      "type": null,
      "reason": ""
    }
  ]
}

Use movie, tv, or null for type.
An empty candidates array is allowed.
`;

  const result = await geminiFallback(
    [{ text: prompt }],
    key
  );

  return result.ok
    ? sanitize(parseJSON(result.text) || {})
        .candidates.map(x => ({
          ...x,
          source: 'lens_ai'
        }))
    : [];
}

/* ---------- V5.9 candidate recovery ---------- */

async function recoverCandidates(
  image,
  rec,
  lens,
  clues,
  key
) {
  if (!key) return [];

  const prompt = `
You are performing a SECOND-PASS movie/TV identification.

The first identification attempt found no usable title.

Analyze the actual screenshot again, considering:
- Recognizable performers, only if visually identifiable
- Clothing, scenery and production design
- Dialogue or subtitles
- Known movie or TV scenes
- Google Lens results as supporting clues
- Differences between films and TV episodes

Do NOT assume the first guess was correct.
Do NOT invent production names.
Do NOT treat a caption as scene proof.
Do NOT list unrelated productions merely because
an actor may appear in them.

Earlier visual description:
${rec.visualEvidence || 'unknown'}

Dialogue:
${rec.dialogue || 'none'}

User clues:
${clues || 'none'}

Google Lens results:
${JSON.stringify((lens?.matches || []).slice(0, 10).map(x => ({
  title: x.title,
  source: x.source,
  matchKind: x.matchKind
})))}

Return ONLY JSON:
{
  "candidates": [
    {
      "title": "Actual production title",
      "year": null,
      "type": "movie",
      "reason": "Specific supporting evidence"
    }
  ]
}

Return up to 4 candidates.
If none are sufficiently plausible, return an empty array.
`;

  const result = await geminiFallback(
    [
      { text: prompt },
      { inline_data: image }
    ],
    key
  );

  if (!result.ok) return [];

  return sanitize(parseJSON(result.text) || {})
    .candidates.map(x => ({
      ...x,
      source: 'recovery'
    }));
}

async function groundedRecovery(
  rec,
  lens,
  clues,
  key
) {
  if (!key) return [];

  const description = [
    rec.visualEvidence,
    rec.dialogue,
    clues
  ].filter(Boolean).join(' ');

  if (
    !description &&
    !lens?.matches?.length
  ) {
    return [];
  }

  const prompt = `
Use Google Search to investigate possible movie or TV
titles for this scene.

Description:
${description || 'No visual description'}

Lens page titles:
${JSON.stringify((lens?.matches || []).slice(0, 8).map(x => x.title))}

Find productions supported by specific searchable evidence.
Do not guess from generic actor filmographies.
Do not assume a social caption is correct.

Return JSON only:
{
  "candidates": [
    {
      "title": "",
      "year": null,
      "type": null,
      "reason": ""
    }
  ]
}

Maximum 3 candidates.
Return an empty array when evidence is insufficient.
`;

  const result = await geminiFallback(
    [{ text: prompt }],
    key,
    true
  );

  if (!result.ok) return [];

  return sanitize(parseJSON(result.text) || {})
    .candidates.map(x => ({
      ...x,
      source: 'grounded_recovery'
    }));
}

/* ---------- Evidence ---------- */

function typeEvidence(title, lens) {
  const rows = (lens?.matches || []).filter(x =>
    norm(title).length >= 4 &&
    norm(x.title).includes(norm(title))
  );

  let tv = 0;
  let movie = 0;

  for (const row of rows) {
    if (
      /\b(?:season\s*\d+|episode\s*\d+|s\d{1,2}e\d{1,2}|tv series|television series|tv show)\b/i
        .test(row.title)
    ) {
      tv += 2;
    }

    if (
      /\b(?:movie|feature film|theatrical film)\b/i
        .test(row.title)
    ) {
      movie++;
    }
  }

  return { tv, movie };
}

function lensEvidence(title, lens) {
  const rows = (lens?.matches || []).filter(x =>
    norm(title).length >= 4 &&
    norm(x.title).includes(norm(title))
  );

  const domains = new Set();
  let exact = 0;

  for (const row of rows) {
    if (row.matchKind === 'exact') {
      exact++;
    }

    try {
      if (row.link) {
        domains.add(
          new URL(row.link).hostname
        );
      }
    } catch {}
  }

  return {
    count: rows.length,
    exact,
    score:
      Math.min(rows.length, 4) +
      Math.min(domains.size, 2) +
      Math.min(exact, 2)
  };
}

function sceneEvidence(title, lens) {
  const rows = (lens?.matches || []).filter(x =>
    x.matchKind === 'exact' &&
    norm(title).length >= 4 &&
    norm(x.title).includes(norm(title)) &&
    x.link
  );

  const domains = new Set();

  for (const row of rows) {
    try {
      domains.add(
        new URL(row.link)
          .hostname
          .replace(/^www\./, '')
      );
    } catch {}
  }

  return {
    exactTitleMatches: rows.length,
    independentDomains: domains.size
  };
}

/* ---------- AMODB ---------- */

function posterUrl(path) {
  if (typeof path !== 'string') {
    return null;
  }

  if (path.startsWith('https://')) {
    return path;
  }

  if (path.startsWith('/')) {
    return (
      'https://image.tmdb.org/t/p/w500' +
      path
    );
  }

  return null;
}

function movieMetadata(item, title, type) {
  const date = type === 'tv'
    ? item.first_air_date ||
      item.release_date ||
      ''
    : item.release_date ||
      item.first_air_date ||
      '';

  const year = /^\d{4}/.test(date)
    ? Number(date.slice(0, 4))
    : null;

  return {
    id: item.id,

    title: formatTitle(
      item.title ||
      item.name ||
      title
    ),

    year,
    type,

    poster_path:
      item.poster_path || null,

    posterUrl:
      posterUrl(item.poster_path),

    overview:
      String(item.overview || '').slice(0, 350),

    popularity:
      Number(item.popularity) || 0,

    vote_count:
      Number(item.vote_count) || 0
  };
}

function metadataScore(
  meta,
  expectedYear,
  context = ''
) {
  let score = 0;

  if (expectedYear && meta.year) {
    const difference =
      Math.abs(expectedYear - meta.year);

    if (difference > 1) {
      return -Infinity;
    }

    score += difference === 0
      ? 100
      : 35;
  } else if (
    expectedYear &&
    !meta.year
  ) {
    score -= 30;
  }

  if (meta.posterUrl) score += 10;
  if (meta.overview) score += 5;

  score += Math.min(
    15,
    Math.log1p(
      Math.max(0, meta.popularity)
    ) * 2
  );

  score += Math.min(
    8,
    Math.log1p(
      Math.max(0, meta.vote_count)
    )
  );

  const words =
    String(context)
      .toLowerCase()
      .match(/[a-z]{5,}/g) || [];

  const unique =
    [...new Set(words)].slice(0, 35);

  const overview =
    meta.overview.toLowerCase();

  score += Math.min(
    6,
    unique.filter(word =>
      overview.includes(word)
    ).length * 2
  );

  return score;
}

async function amodb(
  title,
  type,
  key,
  year,
  context = ''
) {
  if (!key || !title) {
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    6500
  );

  try {
    const url = new URL(
      `https://api.amodb.dev/3/search/${type}`
    );

    url.searchParams.set(
      'query',
      formatTitle(title)
    );

    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json'
      },
      signal: controller.signal
    });

    if (!response.ok) {
      console.warn(
        'AMODB',
        type,
        response.status
      );

      return null;
    }

    const data = await response.json();

    const rows = (
      Array.isArray(data.results)
        ? data.results
        : []
    )
      .filter(item =>
        [
          item.title,
          item.name,
          item.original_title,
          item.original_name
        ].some(name =>
          sameTitle(name, title)
        )
      )
      .map(item =>
        movieMetadata(
          item,
          title,
          type
        )
      )
      .map(item => ({
        ...item,
        metadataScore: metadataScore(
          item,
          year,
          context
        )
      }))
      .filter(item =>
        Number.isFinite(
          item.metadataScore
        )
      )
      .sort((a, b) =>
        b.metadataScore -
        a.metadataScore
      );

    return rows[0] || null;
  } catch (error) {
    console.warn(
      'AMODB unavailable',
      error.message
    );

    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- Catalogue fallback (AI unavailable) ---------- */

/*
 * When AI discovery yields no candidates at all, the
 * written clues are matched directly against the
 * AMODB catalogue. AMODB search itself only matches
 * titles, so plot concepts from the clues first
 * generate extra searches to surface candidate titles;
 * each surfaced title is then scored against its plot
 * summary (overview), genres and title, and the match
 * evidence is reported. Results are unverified
 * suggestions only: no scene evidence backs them.
 */

const CATALOGUE_STOPWORDS = new Set((
  'a an the and or of in on at to is was are were be ' +
  'been being with who that this it its he she they ' +
  'him her his their them then when where which from ' +
  'into about over under after before not but as by ' +
  'for are has have had movie film scene series show ' +
  'episode drama kdrama tv'
).split(/\s+/));

/*
 * Plot concepts: common scene-description language
 * mapped to the words a catalogue plot summary is
 * likely to use. Triggers detect the concept in the
 * user's clues; terms are searched for in candidate
 * overviews and titles; queries give the (title-based)
 * AMODB search a chance to surface relevant titles.
 */

const PLOT_CONCEPTS = [
  {
    id: 'military',
    triggers: [
      /\bsoldiers?\b/i,
      /\bmilitary\b/i,
      /\barmy\b/i,
      /\bveterans?\b/i,
      /\bspecial forces\b/i,
      /\bcommando\b/i,
      /\bex[-\s]?soldier\b/i
    ],
    terms: [
      'special forces',
      'special-forces',
      'military',
      'soldier',
      'army',
      'veteran'
    ],
    queries: ['soldier', 'special forces']
  },
  {
    id: 'disguise',
    triggers: [
      /\bdisguis\w*\b/i,
      /\bcross[-\s]?dress\w*\b/i,
      /\bundercover\b/i,
      /\bpretend(?:s|ing|ed)? to be\b/i,
      /\bposing as\b/i,
      /\bdressed as a (?:man|woman|boy|girl)\b/i
    ],
    terms: [
      'undercover',
      'male secretary',
      'disguise',
      'disguised',
      'pretends to be',
      'posing as',
      'secret identity'
    ],
    queries: ['disguise', 'undercover']
  },
  {
    id: 'rich_man',
    triggers: [
      /\brich (?:man|guy|boy|heir|ceo)\b/i,
      /\bchaebol\b/i,
      /\bbillionaire\b/i,
      /\bmillionaire\b/i,
      /\bwealthy\b/i,
      /\bceo\b/i,
      /\bheir\b/i
    ],
    terms: [
      'chaebol',
      'billionaire',
      'heir',
      'successor',
      'ceo',
      'wealthy',
      'rich'
    ],
    queries: ['heir']
  },
  {
    id: 'poor_girl',
    triggers: [
      /\bpoor (?:girl|woman|family)\b/i,
      /\bworking[-\s]class\b/i,
      /\bordinary (?:girl|woman)\b/i
    ],
    terms: [
      'working-class',
      'working class',
      'ordinary',
      'poor'
    ],
    queries: []
  },
  {
    id: 'bodyguard',
    triggers: [/\bbodyguards?\b/i],
    terms: ['bodyguard'],
    queries: ['bodyguard']
  },
  {
    id: 'secretary',
    triggers: [/\bsecretar(?:y|ies)\b/i],
    terms: ['secretary'],
    queries: ['secretary']
  },
  {
    id: 'contract_marriage',
    triggers: [
      /\bcontract marriage\b/i,
      /\bfake marriage\b/i,
      /\bmarriage contract\b/i
    ],
    terms: [
      'contract marriage',
      'marriage contract',
      'fake marriage',
      'contract'
    ],
    queries: ['contract marriage']
  },
  {
    id: 'revenge',
    triggers: [
      /\brevenge\b/i,
      /\bvengeance\b/i,
      /\baveng\w*\b/i
    ],
    terms: ['revenge', 'vengeance', 'avenge'],
    queries: ['revenge']
  },
  {
    id: 'amnesia',
    triggers: [
      /\bamnesia\b/i,
      /\bloses? (?:his|her|their) memory\b/i,
      /\bmemory loss\b/i,
      /\bforgets (?:who|everything)\b/i
    ],
    terms: ['amnesia', 'memory', 'forgets'],
    queries: ['amnesia']
  },
  {
    id: 'twins',
    triggers: [
      /\btwins?\b/i,
      /\bidentical (?:brother|sister|twin)\b/i
    ],
    terms: ['twin', 'twins', 'identical'],
    queries: ['twin']
  },
  {
    id: 'time_travel',
    triggers: [
      /\btime[-\s]travel\w*\b/i,
      /\btravels? (?:back|forward) in time\b/i,
      /\bsent back in time\b/i,
      /\brelives the same day\b/i
    ],
    terms: [
      'time travel',
      'travels back',
      'sent back in time',
      'past'
    ],
    queries: ['time travel']
  }
];

function detectPlotConcepts(clues) {
  const text = String(clues || '');

  return PLOT_CONCEPTS.filter(concept =>
    concept.triggers.some(pattern =>
      pattern.test(text)
    )
  );
}

/* TMDB genre ids, as returned by AMODB search rows. */

const TMDB_GENRES = {
  28: 'Action',
  12: 'Adventure',
  16: 'Animation',
  35: 'Comedy',
  80: 'Crime',
  99: 'Documentary',
  18: 'Drama',
  10751: 'Family',
  14: 'Fantasy',
  36: 'History',
  27: 'Horror',
  10402: 'Music',
  9648: 'Mystery',
  10749: 'Romance',
  878: 'Science Fiction',
  10770: 'TV Movie',
  53: 'Thriller',
  10752: 'War',
  37: 'Western',
  10759: 'Action & Adventure',
  10762: 'Kids',
  10763: 'News',
  10764: 'Reality',
  10765: 'Sci-Fi & Fantasy',
  10766: 'Soap',
  10767: 'Talk',
  10768: 'War & Politics'
};

function genreNames(item) {
  const names = (
    Array.isArray(item?.genre_ids)
      ? item.genre_ids
      : []
  )
    .map(id => TMDB_GENRES[id])
    .filter(Boolean);

  if (!names.length && Array.isArray(item?.genres)) {
    for (const genre of item.genres) {
      if (genre?.name) {
        names.push(genre.name);
      }
    }
  }

  return names;
}

function catalogueQueries(clues) {
  const clean = String(clues || '')
    .replace(/\s+/g, ' ')
    .trim();

  const queries = [];

  const push = value => {
    const query = String(value || '')
      .replace(/\s+/g, ' ')
      .trim();

    if (
      query.length >= 3 &&
      !queries.includes(query)
    ) {
      queries.push(query);
    }
  };

  if (clean) {
    push(clean.slice(0, 120));
  }

  const keywords = [
    ...new Set(
      (clean.toLowerCase()
        .match(/[a-z0-9']+/g) || [])
        .filter(word =>
          word.length >= 3 &&
          !CATALOGUE_STOPWORDS.has(word)
        )
    )
  ];

  /*
   * Concept queries come early: AMODB search matches
   * titles only, and a single concept word (for
   * example "disguise") is far more likely to surface
   * the right title than a long keyword string.
   */

  for (const concept of detectPlotConcepts(clean)) {
    for (const query of concept.queries) {
      push(query);
    }
  }

  for (const size of [8, 6, 5, 4, 3, 2]) {
    if (keywords.length >= 2) {
      push(
        keywords
          .slice(0, Math.min(size, keywords.length))
          .join(' ')
      );
    }
  }

  /* De-inflected keyword variants: disguised -> disguise. */

  for (const word of keywords) {
    if (word.endsWith('ed') && word.length > 4) {
      push(word.slice(0, -1));
    }

    if (word.endsWith('ing') && word.length > 6) {
      push(word.slice(0, -3));
    }
  }

  return queries.slice(0, 8);
}

function titleKeywordBonus(title, context) {
  const words = [
    ...new Set(
      String(context || '')
        .toLowerCase()
        .match(/[a-z]{4,}/g) || []
    )
  ];

  const name =
    String(title || '').toLowerCase();

  return Math.min(
    9,
    words.filter(word =>
      name.includes(word)
    ).length * 3
  );
}

async function amodbSearch(
  query,
  type,
  key,
  context = ''
) {
  if (!key || !query) {
    return [];
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    6500
  );

  try {
    const url = new URL(
      `https://api.amodb.dev/3/search/${type}`
    );

    url.searchParams.set(
      'query',
      formatTitle(query)
    );

    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json'
      },
      signal: controller.signal
    });

    if (!response.ok) {
      console.warn(
        'AMODB search',
        type,
        response.status
      );

      return [];
    }

    const data = await response.json();

    return (
      Array.isArray(data.results)
        ? data.results
        : []
    )
      .map(item => ({
        meta: movieMetadata(item, '', type),
        genres: genreNames(item)
      }))
      .filter(({ meta }) => meta.title)
      .map(({ meta, genres }) => ({
        ...meta,
        genres,
        metadataScore:
          metadataScore(meta, null, context) +
          titleKeywordBonus(meta.title, context)
      }))
      .filter(item =>
        Number.isFinite(item.metadataScore)
      )
      .sort((a, b) =>
        b.metadataScore - a.metadataScore
      )
      .slice(0, 8);
  } catch (error) {
    console.warn(
      'AMODB search unavailable',
      error.message
    );

    return [];
  } finally {
    clearTimeout(timer);
  }
}

/*
 * Score one catalogue row against the plot concepts
 * detected in the clues. Overview (plot) hits weigh
 * most, then title hits, plus a small bonus when a
 * clue keyword names one of the title's genres.
 * Returns the matched terms as human-readable
 * evidence, longest first, with any term that is a
 * substring of a longer kept term dropped.
 */

function plotMatch(meta, concepts, clues) {
  const overview =
    String(meta.overview || '').toLowerCase();

  const title =
    String(meta.title || '').toLowerCase();

  const genreText = (meta.genres || [])
    .join(' ')
    .toLowerCase();

  let score = 0;
  const evidence = [];

  for (const concept of concepts) {
    const overviewHits = concept.terms.filter(
      term => overview.includes(term)
    );

    if (overviewHits.length) {
      score +=
        12 +
        Math.min(
          9,
          (overviewHits.length - 1) * 3
        );

      evidence.push(...overviewHits);

      continue;
    }

    const titleHits = concept.terms.filter(
      term => title.includes(term)
    );

    if (titleHits.length) {
      score += 6;

      evidence.push(...titleHits);
    }
  }

  if (genreText) {
    const words = [
      ...new Set(
        String(clues || '')
          .toLowerCase()
          .match(/[a-z]{4,}/g) || []
      )
    ].filter(word =>
      !CATALOGUE_STOPWORDS.has(word)
    );

    const genreHits = words.filter(word =>
      genreText.includes(word)
    );

    score += Math.min(
      6,
      genreHits.length * 3
    );
  }

  const unique = [
    ...new Set(
      evidence.map(term =>
        term.replace(/-/g, ' ')
      )
    )
  ];

  const cleaned = unique.filter(term =>
    !unique.some(other =>
      other !== term && other.includes(term)
    )
  );

  return {
    score,
    evidence: cleaned.slice(0, 5)
  };
}

async function catalogueFallback(clues, key, lens) {
  if (
    !key ||
    !String(clues || '').trim()
  ) {
    return [];
  }

  const concepts =
    detectPlotConcepts(clues);

  const found = new Map();

  for (const query of catalogueQueries(clues)) {
    const rows = await Promise.all([
      amodbSearch(query, 'movie', key, clues),
      amodbSearch(query, 'tv', key, clues)
    ]);

    for (const meta of rows.flat()) {
      const id =
        `${meta.type}:${norm(meta.title)}:${meta.year || ''}`;

      const plot = plotMatch(meta, concepts, clues);

      const score =
        meta.metadataScore + plot.score;

      const existing = found.get(id);

      if (
        !existing ||
        score > existing.score
      ) {
        found.set(id, {
          match: meta,
          score,
          evidence: plot.evidence
        });
      }
    }

    if (found.size >= 10) {
      break;
    }
  }

  let pool = [...found.values()];

  /*
   * When at least one title carries real plot or
   * title evidence, drop the titles that matched
   * nothing at all; otherwise keep the previous
   * behaviour of best catalogue scores overall.
   */

  const evidenced = pool.filter(item =>
    item.evidence.length > 0 ||
    titleKeywordBonus(item.match.title, clues) > 0
  );

  if (evidenced.length) {
    pool = evidenced;
  }

  return pool
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map(({ match, evidence }) => {
      const { genres, ...cleanMatch } = match;

      return {
        title: match.title,
        year: match.year,
        type: match.type,
        reason: evidence.length
          ? `Plot matches: ${evidence.join(', ')}. ` +
            'Catalogue suggestion only: the AI ' +
            'identifier was unavailable, so this ' +
            'title has not been scene-checked.'
          : 'Catalogue match for the written clues. ' +
            'The AI identifier was unavailable, so this ' +
            'title has not been scene-checked.',
        source: 'catalogue',
        match: cleanMatch,
        typeEvidence: typeEvidence(match.title, lens),
        lensEvidence: lensEvidence(match.title, lens)
      };
    });
}

/* ---------- Google-first web search ---------- */

/*
 * When the written clues have produced no validated
 * candidate yet, the clues are searched on Google
 * through SerpAPI — the same key Google Lens uses,
 * so the quota is shared and searches are
 * hard-capped per request. An AI then filters the
 * results: Gemini first, else the second AI. The
 * filter sees the cleaned result titles, snippets
 * and sources, selects the real productions that
 * match the description and rejects listicles,
 * roundups and social or forum pages. Its picks run
 * through the same merge/validate/verify pipeline
 * as any other candidates.
 *
 * If no AI can filter, the same result pool is
 * scored directly: organic snippets act as plot
 * evidence for the plot-concept matcher, and the
 * best titles are validated against AMODB for
 * poster and metadata. A title AMODB cannot match
 * is still returned with its web title, but no
 * poster. Scoring-path results are unverified
 * suggestions only.
 */

const WEB_PLOT_MAX_SEARCHES = 3;
const WEB_PLOT_MAX_CANDIDATES = 5;

const WEB_TITLE_SUFFIXES = new Set([
  'wikipedia',
  'imdb',
  'mydramalist',
  'asianwiki',
  'the movie database',
  'tmdb',
  'rotten tomatoes',
  'netflix',
  'prime video',
  'amazon prime video',
  'viki',
  'rakuten viki',
  'iqiyi',
  'dramabeans',
  'soompi',
  'letterboxd',
  'justwatch',
  'tv guide',
  'thetvdb',
  'the tvdb',
  'trakt',
  'hulu',
  'apple tv',
  'youtube',
  'google play',
  'fandom',
  'wiki'
]);

/*
 * Result titles on social and search pages are
 * captions or questions, not production titles, so
 * those domains never yield candidates.
 */

const WEB_DOMAIN_BLOCKLIST = new Set([
  'youtube.com',
  'facebook.com',
  'instagram.com',
  'tiktok.com',
  'x.com',
  'twitter.com',
  'reddit.com',
  'pinterest.com',
  'google.com',
  'bing.com',
  'duckduckgo.com'
]);

function webPlotQueries(
  clues,
  maxSearches = WEB_PLOT_MAX_SEARCHES
) {
  const clean = String(clues || '')
    .replace(/\s+/g, ' ')
    .trim();

  const queries = [];

  const push = value => {
    const query = String(value || '')
      .replace(/\s+/g, ' ')
      .trim();

    if (
      query.length >= 3 &&
      !queries.includes(query)
    ) {
      queries.push(query);
    }
  };

  if (clean) {
    push(clean.slice(0, 120));
  }

  /* Medium hints suggested by the clues themselves. */

  const hints = [];

  if (/\bk[-\s]?drama\b|\bkorean\b/i.test(clean)) {
    hints.push('kdrama');
  }

  if (/\bchinese\b|\bc[-\s]?drama\b/i.test(clean)) {
    hints.push('cdrama');
  }

  if (
    /\bseries\b|\btv show\b|\bseason\b|\bepisode\b/i
      .test(clean)
  ) {
    hints.push('series');
  }

  if (/\bmovie\b|\bfilm\b/i.test(clean)) {
    hints.push('movie');
  }

  /*
   * Concept variant: the primary plot term of each
   * detected concept plus any medium hints — the
   * shape of query that surfaces plot summaries and
   * "what drama is this" answers.
   */

  const conceptTerms =
    detectPlotConcepts(clean)
      .map(concept => concept.terms[0])
      .filter(Boolean);

  if (conceptTerms.length) {
    push([...conceptTerms, ...hints].join(' '));
  }

  const keywords = [
    ...new Set(
      (clean.toLowerCase()
        .match(/[a-z0-9']+/g) || [])
        .filter(word =>
          word.length >= 3 &&
          !CATALOGUE_STOPWORDS.has(word)
        )
    )
  ];

  if (keywords.length >= 2) {
    push(
      [...keywords.slice(0, 6), ...hints].join(' ')
    );
  }

  return queries.slice(0, maxSearches);
}

async function serpApiWebSearch(query, key) {
  const url = new URL(
    'https://serpapi.com/search.json'
  );

  for (const [name, value] of Object.entries({
    engine: 'google',
    q: query,
    hl: 'en',
    num: '10',
    api_key: key
  })) {
    url.searchParams.set(name, value);
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    10000
  );

  try {
    const response = await fetch(url, {
      signal: controller.signal
    });

    const data =
      await response.json().catch(() => ({}));

    if (!response.ok || data.error) {
      if (isQuotaError(response.status, data.error)) {
        lensCooldown = Date.now() + 3600000;
      }

      console.warn(
        'Web plot search failed',
        response.status
      );

      return null;
    }

    return Array.isArray(data.organic_results)
      ? data.organic_results
      : [];
  } catch (error) {
    console.warn(
      'Web plot search unavailable',
      error.message
    );

    return null;
  } finally {
    clearTimeout(timer);
  }
}

/*
 * Clean a production title out of a web result
 * title: drop a trailing (year), then repeatedly
 * drop trailing site-name segments (" - Wikipedia",
 * " | MyDramaList", ...). Returns null when nothing
 * title-like remains.
 */

function cleanWebTitle(rawTitle, domain) {
  let title = String(rawTitle || '')
    .replace(/\s+/g, ' ')
    .trim();

  let year = null;

  const yearMatch = title.match(
    /[\(\[]\s*((?:19|20)\d{2})\s*[\)\]]/
  );

  if (yearMatch) {
    year = validYear(yearMatch[1]);

    title = (
      title.slice(0, yearMatch.index) +
      title.slice(
        yearMatch.index + yearMatch[0].length
      )
    )
      .replace(/\s+/g, ' ')
      .trim();
  }

  const siteName = domain
    ? domain.replace(/^www\./, '').split('.')[0]
    : '';

  const parts = title.split(/\s+[-|–—·]\s+/);

  while (parts.length > 1) {
    const last = parts[parts.length - 1]
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9&+ ]/g, '')
      .replace(/\s+/g, ' ');

    if (
      WEB_TITLE_SUFFIXES.has(last) ||
      (siteName && last === siteName)
    ) {
      parts.pop();
    } else {
      break;
    }
  }

  title = parts
    .join(' - ')
    .replace(/^["“']+|["”']+$/g, '')
    .trim();

  if (
    title.length < 3 ||
    title.length > 120
  ) {
    return null;
  }

  if (
    /^(home|login|sign in|sign up|search|watch online|movies|tv shows|page not found)$/i
      .test(title)
  ) {
    return null;
  }

  return {
    title: formatTitle(title),
    year
  };
}

function inferWebType(domain, text) {
  if (
    [
      'mydramalist.com',
      'asianwiki.com',
      'viki.com'
    ].includes(domain)
  ) {
    return 'tv';
  }

  if (
    /\b(?:tv series|television series|k-drama|kdrama|web series)\b/i
      .test(text)
  ) {
    return 'tv';
  }

  if (
    /\b(?:feature film|theatrical film)\b/i
      .test(text)
  ) {
    return 'movie';
  }

  return null;
}

/*
 * The one web-search code path: run the clue
 * queries through SerpAPI Google search and build
 * the cleaned candidate pool shared by the AI
 * filter and the scoring path. Entries keep their
 * snippet and link so the filter can judge them.
 */

async function googleFirstSearch(
  clues,
  key,
  maxSearches = WEB_PLOT_MAX_SEARCHES
) {
  if (!key) {
    return {
      entries: [],
      status: 'not_configured'
    };
  }

  const concepts = detectPlotConcepts(clues);
  const queries = webPlotQueries(
    clues,
    maxSearches
  );

  const pool = new Map();
  let anySuccess = false;

  for (const query of queries) {
    const rows = await serpApiWebSearch(
      query,
      key
    );

    if (rows === null) {
      continue;
    }

    anySuccess = true;

    rows.forEach((row, index) => {
      const link = safeUrl(row.link);

      if (!link) return;

      let domain = '';

      try {
        domain = new URL(link)
          .hostname
          .replace(/^www\./, '');
      } catch {
        return;
      }

      if (WEB_DOMAIN_BLOCKLIST.has(domain)) {
        return;
      }

      const cleaned = cleanWebTitle(
        row.title,
        domain
      );

      if (!cleaned) return;

      const snippet = String(row.snippet || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 350);

      const plot = plotMatch(
        {
          title: cleaned.title,
          overview: snippet,
          genres: []
        },
        concepts,
        clues
      );

      const score =
        plot.score +
        titleKeywordBonus(cleaned.title, clues);

      const id = norm(cleaned.title);

      const existing = pool.get(id);

      if (!existing || score > existing.score) {
        pool.set(id, {
          title: cleaned.title,
          year: cleaned.year,
          type: inferWebType(
            domain,
            `${row.title || ''} ${snippet}`
          ),
          domain,
          link,
          snippet,
          score,
          evidence: plot.evidence,
          position: index
        });
      }
    });

    const evidencedCount = [...pool.values()]
      .filter(item => item.evidence.length > 0)
      .length;

    if (
      evidencedCount >= WEB_PLOT_MAX_CANDIDATES
    ) {
      break;
    }
  }

  if (!anySuccess) {
    return { entries: [], status: 'error' };
  }

  return {
    entries: [...pool.values()],
    status: 'ok'
  };
}

/* ---------- Listicle blocker ---------- */

/*
 * Web results are full of articles that are not
 * productions: listicles, roundups and ranked
 * lists ("10 Women Who Fought Wars Disguised As
 * Men", "Top 10 ...", "Every ... Ranked"). They
 * can carry strong plot evidence in their
 * snippets, so the scoring path could rank one as
 * the answer. They must never surface as answers.
 *
 * A flagged title is dropped from the pool UNLESS
 * the AMODB catalogue validates it as a real
 * production with that exact title — genuine
 * titles that merely look listicle-shaped
 * ("10 Things I Hate About You") survive through
 * the override in applyListicleBlock below.
 */

const LISTICLE_PATTERNS = [
  /*
   * Number-led listicles: "10 Women Who ...",
   * "25 Best K-Dramas ...", "12 Greatest Movies ..."
   */
  /^\s*\d+\s+(women|men|movies|movie|shows|show|times|things|ways|reasons|actors|actresses|characters|scenes|films|series|dramas|k-?dramas|c-?dramas|j-?dramas|best|greatest|worst|funniest|saddest)\b/i,

  /* "Top 10 ..." */
  /\btop\s*\d+\b/i,

  /* "... Ranked", "Ranking the ..." */
  /\brank(?:ed|ing)\b/i,

  /* "List of ..." */
  /\blist of\b/i,

  /*
   * Roundup phrasing: "Best Movies of All Time",
   * "Greatest TV Shows to Watch", "Worst Films Ever"
   */
  /\b(?:best|greatest|worst)\b.{0,40}\b(?:movies|shows|films|dramas|series|k-?dramas|c-?dramas|j-?dramas)\b.{0,30}\b(?:of all time|ever|to watch)\b/i
];

function isListicleTitle(title) {
  const clean = String(title || '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!clean) {
    return false;
  }

  return LISTICLE_PATTERNS.some(pattern =>
    pattern.test(clean)
  );
}

/*
 * Partition the Google-first pool: listicle-shaped
 * entries are validated against the AMODB
 * catalogue; only an exact catalogue title match
 * (validateCandidate non-null) keeps one in the
 * pool. Everything else flagged is dropped and
 * counted. Runs once, where the pool is consumed,
 * so both the AI filter and the scoring path see
 * the same cleaned pool.
 */

async function applyListicleBlock(
  entries,
  amodbKey,
  lens,
  clues
) {
  const flagged = entries.filter(entry =>
    isListicleTitle(entry.title)
  );

  if (!flagged.length) {
    return { entries, blocked: 0 };
  }

  const survivors = new Set();

  for (const entry of flagged) {
    const validated = amodbKey
      ? await validateCandidate(
          {
            title: entry.title,
            year: entry.year,
            type: entry.type,
            reason: '',
            source: 'web_pool'
          },
          amodbKey,
          lens,
          clues
        )
      : null;

    if (validated) {
      survivors.add(entry);
    }
  }

  const kept = entries.filter(entry =>
    !isListicleTitle(entry.title) ||
    survivors.has(entry)
  );

  return {
    entries: kept,
    blocked: entries.length - kept.length
  };
}

/* ---------- Story-site blocker ---------- */

/*
 * User-generated story and fanfic platforms host
 * amateur fiction, not productions: a Wattpad
 * story whose chapters repeat the clue's plot
 * words can out-score every real drama in the
 * pool and surface as the answer. Entries from
 * these domains are dropped from the Google-first
 * pool outright — no catalogue override, because
 * a story site is never a production. Short-drama
 * platforms (ReelShort, DramaBox and similar) are
 * deliberately NOT listed: they host real
 * productions.
 */

const STORY_SITE_DOMAINS = [
  'wattpad.com',
  'webnovel.com',
  'goodnovel.com',
  'dreame.com',
  'inkitt.com',
  'quotev.com',
  'asianfanfics.com',
  'ficbook.net'
];

function isStorySiteDomain(domain) {
  const host = String(domain || '');

  return STORY_SITE_DOMAINS.some(blocked =>
    host === blocked ||
    host.endsWith(`.${blocked}`)
  );
}

/*
 * Runs alongside the listicle blocker, where the
 * pool is finalized, so blocked entries never
 * reach deep-read, the AI filter prompt or the
 * scoring path.
 */

function applyStorySiteBlock(entries) {
  const kept = entries.filter(entry =>
    !isStorySiteDomain(entry.domain)
  );

  return {
    entries: kept,
    blocked: entries.length - kept.length
  };
}

/* ---------- Deep-read ---------- */

/*
 * Snippets are thin evidence: a plot summary lives
 * on the result page itself. Deep-read fetches up
 * to four pages from the listicle-cleaned pool —
 * plot-rich reference domains first, then the rest
 * in pool order — extracts the readable text and
 * keeps the window densest in clue keywords and
 * plot-concept terms as the entry's deepText. The
 * AI filter then judges that text instead of the
 * bare snippet, and the scoring path re-scores the
 * entry with the deep text in the same overview
 * channel plotMatch already uses for snippets, so
 * snippet and page evidence add up on one scale.
 * Any fetch failure simply leaves the snippet as
 * the entry's evidence.
 */

const DEEP_READ_MAX_PAGES = 4;
const DEEP_READ_WINDOW = 1400;

const DEEP_READ_DOMAINS = [
  'mydramalist.com',
  'asianwiki.com',
  'wikipedia.org',
  'imdb.com',
  'viki.com',
  'wiki.d-addicts.com',
  'drama.fandom.com',
  'themoviedb.org'
];

function isDeepReadDomain(domain) {
  return DEEP_READ_DOMAINS.some(preferred =>
    domain === preferred ||
    domain.endsWith(`.${preferred}`)
  );
}

/*
 * Terms the deep-read window hunt and the evidence
 * pickers care about: every term of every detected
 * plot concept, plus the clue's own salient words.
 */

function clueTerms(clues) {
  const terms = new Set();

  for (const concept of detectPlotConcepts(clues)) {
    for (const term of concept.terms) {
      terms.add(term.toLowerCase());
    }
  }

  const words =
    String(clues || '')
      .toLowerCase()
      .match(/[a-z][a-z'-]{2,}/g) || [];

  for (const word of words) {
    if (!CATALOGUE_STOPWORDS.has(word)) {
      terms.add(word);
    }
  }

  return [...terms];
}

function countTermHits(text, terms) {
  let hits = 0;

  for (const term of terms) {
    let index = 0;

    while (
      (index = text.indexOf(term, index)) !== -1
    ) {
      hits++;
      index += term.length;
    }
  }

  return hits;
}

function extractReadableText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80000);
}

/*
 * The ~1400-character window of the page with the
 * densest term hits — usually the plot synopsis.
 */

function bestPlotWindow(text, terms) {
  if (text.length <= DEEP_READ_WINDOW) {
    return text;
  }

  const lower = text.toLowerCase();
  let bestStart = 0;
  let bestHits = -1;

  for (
    let start = 0;
    start < text.length;
    start += 200
  ) {
    const hits = countTermHits(
      lower.slice(start, start + DEEP_READ_WINDOW),
      terms
    );

    if (hits > bestHits) {
      bestHits = hits;
      bestStart = start;
    }

    if (start + DEEP_READ_WINDOW >= text.length) {
      break;
    }
  }

  return text.slice(
    bestStart,
    bestStart + DEEP_READ_WINDOW
  );
}

/*
 * The single best evidence sentence: the sentence
 * carrying the most plot-concept term hits. Falls
 * back to a short excerpt around the first term
 * hit when the text has no usable sentence shape.
 */

function pickEvidence(text, concepts) {
  const sentences =
    String(text || '').match(/[^.!?]+[.!?]+/g) || [];

  let best = '';
  let bestHits = 0;

  for (const raw of sentences) {
    const sentence = raw.trim();

    if (
      sentence.length < 25 ||
      sentence.length > 400
    ) {
      continue;
    }

    const lower = sentence.toLowerCase();

    let hits = 0;

    for (const concept of concepts) {
      hits += concept.terms.filter(term =>
        lower.includes(term)
      ).length;
    }

    if (hits > bestHits) {
      bestHits = hits;
      best = sentence;
    }
  }

  if (best) {
    return best;
  }

  const lower =
    String(text || '').toLowerCase();

  for (const concept of concepts) {
    for (const term of concept.terms) {
      const index = lower.indexOf(term);

      if (index !== -1) {
        const start = Math.max(
          0,
          index - 120
        );

        return String(text)
          .slice(start, start + 300)
          .trim();
      }
    }
  }

  return '';
}

async function fetchPageHtml(link) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    8000
  );

  try {
    const response = await fetch(link, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; ' +
          'Win64; x64) AppleWebKit/537.36 ' +
          '(KHTML, like Gecko) ' +
          'Chrome/124.0 Safari/537.36',
        Accept: 'text/html'
      },
      signal: controller.signal
    });

    if (!response.ok) {
      return null;
    }

    return await response.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function deepReadPool(clues, entries) {
  const concepts = detectPlotConcepts(clues);
  const terms = clueTerms(clues);

  const preferred = entries.filter(entry =>
    isDeepReadDomain(entry.domain)
  );

  const rest = entries.filter(entry =>
    !preferred.includes(entry)
  );

  const targets = [
    ...preferred,
    ...rest
  ].slice(0, DEEP_READ_MAX_PAGES);

  if (!targets.length) {
    return {
      count: 0,
      attempted: 0,
      status: 'skipped'
    };
  }

  let count = 0;

  await Promise.all(
    targets.map(async entry => {
      const html = await fetchPageHtml(entry.link);

      if (!html) return;

      const text = extractReadableText(html);

      if (!text) return;

      const deepText = bestPlotWindow(text, terms);

      entry.deepText = deepText;
      entry.evidenceSentence = pickEvidence(
        deepText,
        concepts
      );

      /*
       * Re-score with the deep text in plotMatch's
       * overview channel, added to the snippet
       * score, and merge the evidence terms.
       */

      const deepPlot = plotMatch(
        {
          title: entry.title,
          overview: deepText,
          genres: []
        },
        concepts,
        clues
      );

      entry.score += deepPlot.score;
      entry.evidence = [
        ...new Set([
          ...entry.evidence,
          ...deepPlot.evidence
        ])
      ].slice(0, 5);

      count++;
    })
  );

  return {
    count,
    attempted: targets.length,

    status:
      count === 0
        ? 'error'
        : count === targets.length
          ? 'ok'
          : 'partial'
  };
}

/* ---------- Plot verification ---------- */

/*
 * A Google-first winner is only called verified
 * when it is a real production AND its own plot
 * evidence backs the clues. "Real production"
 * means the AMODB catalogue validated it — the
 * pipeline's own marker, winner.match, which
 * validateCandidate sets and unvalidated web
 * titles carry as null. An unvalidated web title
 * is never plot-verified, however strongly its
 * page text echoes the clues: a fan story that
 * repeats the plot words is not the drama. Such
 * winners are left exactly as they were and
 * report 'unverified' (verification was reached
 * and withheld, not skipped).
 *
 * For validated winners, at least one detected
 * concept must match strongly in the deep-read
 * text — a multi-word term hit ("special forces",
 * "male secretary") or two or more term hits for
 * one concept (or across concepts). When the
 * winner's page could not be deep-read, one extra
 * SerpAPI search for its plot synopsis is allowed
 * and its snippets are checked the same way; that
 * is the only case where a text search may spend
 * a fourth engine=google call. No evidence, no
 * claim: the match is otherwise left exactly as
 * unverified as it was.
 */

function strongConceptMatch(text, concepts) {
  const lower =
    String(text || '').toLowerCase();

  let totalHits = 0;

  for (const concept of concepts) {
    const hits = concept.terms.filter(term =>
      lower.includes(term)
    );

    if (
      hits.some(term => term.includes(' ')) ||
      hits.length >= 2
    ) {
      return true;
    }

    totalHits += hits.length;
  }

  return totalHits >= 2;
}

async function verifyGoogleFirstWinner(
  clues,
  winner,
  entries,
  serpKey
) {
  const concepts = detectPlotConcepts(clues);

  if (!winner || !concepts.length) {
    return { status: 'skipped' };
  }

  /*
   * Gate: only catalogue-validated productions
   * can be plot-verified. winner.match is the
   * pipeline's existing marker — set by
   * validateCandidate, null on raw web titles.
   * The gate runs before any evidence lookup, so
   * an unvalidated winner never triggers the
   * extra synopsis search either.
   */

  if (!winner.match) {
    return { status: 'unverified' };
  }

  const entry = entries.find(candidate =>
    sameTitle(candidate.title, winner.title)
  );

  let text = entry?.deepText || '';
  let sentence = entry?.evidenceSentence || '';

  if (!text) {
    if (!serpKey) {
      return { status: 'skipped' };
    }

    const rows = await serpApiWebSearch(
      `"${winner.title}" plot synopsis`,
      serpKey
    );

    if (!rows) {
      return { status: 'skipped' };
    }

    text = rows
      .map(row => String(row.snippet || ''))
      .join(' ');

    sentence = pickEvidence(text, concepts);
  }

  if (!strongConceptMatch(text, concepts)) {
    return { status: 'unverified' };
  }

  winner.verifiedByPlot = true;

  if (sentence) {
    winner.reason =
      `${String(winner.reason || '').trim()} ` +
      `Evidence: ${sentence}`;
    winner.reason = winner.reason.trim();
  }

  return { status: 'verified' };
}

/*
 * Scoring path: no AI could filter the Google-first
 * pool, so rank it with the plot-concept matcher and
 * validate the best titles against AMODB, exactly
 * like the previous final web tier.
 */

async function webPlotFallback(
  clues,
  entries,
  amodbKey,
  lens
) {
  let candidates = [...entries];

  /*
   * Same filtering philosophy as the catalogue
   * tier: when at least one candidate carries real
   * plot or title evidence, drop the rest; otherwise
   * keep the best-scored web titles overall.
   */

  const evidenced = candidates.filter(item =>
    item.evidence.length > 0 ||
    titleKeywordBonus(item.title, clues) > 0
  );

  if (evidenced.length) {
    candidates = evidenced;
  }

  candidates.sort((a, b) =>
    b.score - a.score ||
    a.position - b.position
  );

  candidates = candidates.slice(
    0,
    WEB_PLOT_MAX_CANDIDATES
  );

  const built = await Promise.all(
    candidates.map(async candidate => {
      const reason =
        `${
          candidate.evidence.length
            ? `Plot matches: ${candidate.evidence.join(', ')}. `
            : ''
        }Web source: ${candidate.domain}. ` +
        'Web plot suggestion only: the AI ' +
        'identifier was unavailable, so this ' +
        'title has not been scene-checked.';

      const base = {
        title: candidate.title,
        year: candidate.year,
        type: candidate.type,
        reason,
        source: 'web_plot'
      };

      const validated = amodbKey
        ? await validateCandidate(
            { ...base },
            amodbKey,
            lens,
            clues
          )
        : null;

      if (validated) {
        return {
          ...validated,
          lensEvidence: lensEvidence(
            validated.title,
            lens
          )
        };
      }

      return {
        ...base,
        match: null,
        typeEvidence: typeEvidence(
          candidate.title,
          lens
        ),
        lensEvidence: lensEvidence(
          candidate.title,
          lens
        )
      };
    })
  );

  /* Dedupe by type+title+year after AMODB validation. */

  const seen = new Set();
  const results = [];

  for (const item of built) {
    const id =
      `${item.type || ''}:${norm(item.title)}:${item.year || ''}`;

    if (seen.has(id)) continue;

    seen.add(id);
    results.push(item);
  }

  return results.slice(
    0,
    WEB_PLOT_MAX_CANDIDATES
  );
}

/* ---------- Google-first AI filter ---------- */

/*
 * The AI filter judges the Google-first pool: it
 * receives the clues and a numbered list of the
 * cleaned results (title, year, type hint, source
 * domain, and the deep-read page text when the
 * entry was deep-read, else its snippet) and
 * returns candidates in the standard sanitize()
 * schema, tagged google_ai.
 * Gemini filters first; the second AI is the
 * backup filter. Both are instructed to select
 * only real productions and to ground every reason
 * in the snippet evidence.
 */

const GOOGLE_FILTER_MAX_RESULTS = 12;

function googleFilterPrompt(clues, entries, rec) {
  const list = entries
    .slice(0, GOOGLE_FILTER_MAX_RESULTS)
    .map((entry, index) => {
      const meta = [
        entry.year || null,
        entry.type || null,
        entry.domain
      ]
        .filter(Boolean)
        .join(', ');

      return (
        `${index + 1}. ${entry.title}` +
        (meta ? ` (${meta})` : '') +
        `\n   ${
          entry.deepText ||
          entry.snippet ||
          'No summary available.'
        }`
      );
    })
    .join('\n');

  return `
You are ReelRadar SceneFinder.

A user described a movie or television series they
are trying to remember. Google was searched with
that description and returned the results below.
Your job is to FILTER those results: decide which
ones are the actual production the user means.

Rules:
- Select only real movies or TV series whose plot,
  cast or premise in the result summary matches
  the description.
- Reject listicles and roundups ("best ...",
  "top 10 ..."), "what movie is this" forum or
  Q&A threads, social-media posts, news articles
  and index or category pages, even when they
  mention a matching title.
- Rank the strongest match first.
- Ground every reason in the summary evidence:
  say which details from the description the
  summary confirms. Do not add facts that appear
  in neither the description nor the summaries.
- If no result is a real matching production,
  return an empty candidates array.

Return JSON only:
{
  "imageType": "unknown",
  "visibleTitle": null,
  "visualEvidence": "One or two sentences summarizing the scene exactly as described",
  "dialogue": null,
  "socialContext": null,
  "confidence": "Low",
  "candidates": [
    {
      "title": "",
      "year": null,
      "type": "movie",
      "reason": ""
    }
  ]
}

Valid types: movie, tv, null.

User description: ${clues || 'none'}

Screenshot description from first-pass analysis:
${rec?.visualEvidence || 'none'}

Visible dialogue from the screenshot:
${rec?.dialogue || 'none'}

Google results:
${list}
`;
}

async function filterGoogleResults(
  clues,
  entries,
  rec,
  key
) {
  const result = await geminiFallback(
    [{ text: googleFilterPrompt(clues, entries, rec) }],
    key,
    false
  );

  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      data: sanitize({})
    };
  }

  const parsed = parseJSON(result.text);

  if (!parsed) {
    return {
      ok: false,
      status: 502,
      data: sanitize({})
    };
  }

  const clean = sanitize(parsed);

  clean.candidates = clean.candidates.map(x => ({
    ...x,
    source: 'google_ai'
  }));

  return {
    ok: true,
    status: 200,
    data: clean,
    model: result.model,
    fallbackUsed: result.model !== MODEL
  };
}

async function filterGoogleResultsAltAI(
  clues,
  entries,
  rec,
  config
) {
  const result = await callAltAI(
    googleFilterPrompt(clues, entries, rec),
    config
  );

  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      data: sanitize({})
    };
  }

  const parsed = parseJSON(result.text);

  if (!parsed) {
    return {
      ok: false,
      status: 502,
      data: sanitize({})
    };
  }

  const clean = sanitize(parsed);

  clean.candidates = clean.candidates.map(x => ({
    ...x,
    source: 'google_ai'
  }));

  return {
    ok: true,
    status: 200,
    data: clean,
    model: result.model
  };
}

async function validateCandidate(
  candidate,
  key,
  lens,
  context = ''
) {
  const title =
    formatTitle(candidate.title);

  const evidence =
    typeEvidence(title, lens);

  const tvStrong =
    evidence.tv >= 2 &&
    evidence.tv > evidence.movie;

  const preferred = tvStrong
    ? 'tv'
    : candidate.type || null;

  const types = preferred
    ? [
        preferred,
        preferred === 'tv'
          ? 'movie'
          : 'tv'
      ]
    : ['movie', 'tv'];

  const matches = await Promise.all(
    types.map(type =>
      amodb(
        title,
        type,
        key,
        candidate.year,
        context
      )
    )
  );

  let eligible =
    matches.filter(Boolean);

  if (tvStrong) {
    eligible = eligible.filter(x =>
      x.type === 'tv'
    );
  } else if (
    candidate.type &&
    eligible.some(x =>
      x.type === candidate.type
    )
  ) {
    eligible = eligible.filter(x =>
      x.type === candidate.type
    );
  }

  if (!eligible.length) {
    return null;
  }

  const match = eligible.sort(
    (a, b) =>
      b.metadataScore -
      a.metadataScore
  )[0];

  return {
    ...candidate,
    title: match.title,
    year:
      match.year ||
      candidate.year ||
      null,
    type: match.type,
    match,
    typeEvidence: evidence
  };
}

/* ---------- V6.0 grounded verification ---------- */

async function verifyScene(
  rec,
  candidates,
  clues,
  key
) {
  if (
    !key ||
    !rec.visualEvidence ||
    !candidates.length
  ) {
    return null;
  }

  const prompt = `
You are ReelRadar's independent scene-verification researcher.

Use Google Search to investigate whether the
described screenshot belongs to a candidate production.

CANDIDATES:
${candidates.map(x =>
  `${x.title} (${x.year || 'unknown year'}, ${x.type})`
).join('\n')}

SCREENSHOT DESCRIPTION:
${rec.visualEvidence}

VISIBLE DIALOGUE:
${rec.dialogue || 'none'}

SOCIAL MEDIA CONTEXT:
${rec.socialContext || 'none'}

USER CLUES:
${clues || 'none'}

VERIFICATION RULES:

1. A matching title, poster, cast list or generic
   synopsis does not prove the exact scene.

2. Look for specific scene-level evidence:
   matching dialogue, documented scene descriptions,
   official clips, stills or detailed scene breakdowns.

3. Actor appearance alone is not proof.

4. Social captions may be misleading.

5. VERIFIED requires direct, specific scene evidence
   corroborated by independently identifiable sources.

6. STRONG means distinctive details support a title,
   but direct scene confirmation is missing.

7. UNCERTAIN means evidence is insufficient.

8. If sources disagree, use UNCERTAIN.

9. Do not claim VERIFIED merely because a movie's
   storyline resembles the screenshot.

Return exactly these lines:

TITLE: production title or UNKNOWN
STATUS: VERIFIED or STRONG or UNCERTAIN
EVIDENCE: specific supporting evidence
LIMITATIONS: what remains unconfirmed
`;

  const result = await geminiFallback(
    [{ text: prompt }],
    key,
    true
  );

  if (!result.ok) {
    return null;
  }

  const fields = {};

  for (const line of result.text.split('\n')) {
    const match = line.match(
      /^\s*(TITLE|STATUS|EVIDENCE|LIMITATIONS)\s*:\s*(.*)$/i
    );

    if (match) {
      fields[match[1].toUpperCase()] =
        match[2].trim();
    }
  }

  const chunks =
    result.grounding?.groundingChunks || [];

  const sources = [
    ...new Set(
      chunks
        .map(x => safeUrl(x?.web?.uri))
        .filter(Boolean)
    )
  ].slice(0, 8);

  const domains = new Set();

  for (const url of sources) {
    try {
      domains.add(
        new URL(url)
          .hostname
          .replace(/^www\./, '')
      );
    } catch {}
  }

  const title =
    fields.TITLE || null;

  const titleMatches =
    candidates.some(candidate =>
      sameTitle(
        candidate.title,
        title
      )
    );

  const reportedStatus =
    (fields.STATUS || 'UNCERTAIN')
      .toUpperCase();

  const evidence =
    fields.EVIDENCE || '';

  const limitations =
    fields.LIMITATIONS || '';

  const specificEvidence =
    evidence.length >= 35 &&
    !/^(unknown|none|not available|no evidence)$/i
      .test(evidence.trim());

  /*
   * Source counts provide a corroboration threshold,
   * not a guarantee that the sources are independent.
   *
   * Keep the classification conservative.
   */
  const verified =
    titleMatches &&
    reportedStatus === 'VERIFIED' &&
    specificEvidence &&
    domains.size >= 2;

  const strong =
    titleMatches &&
    specificEvidence &&
    (
      verified ||
      reportedStatus === 'STRONG' ||
      (
        reportedStatus === 'VERIFIED' &&
        domains.size >= 1
      )
    );

  return {
    title:
      titleMatches
        ? title
        : null,

    supported: verified,
    strong,

    evidence,
    limitations,
    sources,

    independentDomains:
      domains.size,

    reportedStatus,

    status: verified
      ? 'verified'
      : strong
        ? 'strong'
        : 'uncertain'
  };
}

/* ---------- Candidate management ---------- */

function mergeCandidates(candidates) {
  const grouped = new Map();

  for (const candidate of candidates) {
    const id = norm(candidate.title);

    if (!id) continue;

    const existing =
      grouped.get(id);

    if (!existing) {
      grouped.set(id, {
        ...candidate
      });

      continue;
    }

    if (
      candidate.type === 'tv' &&
      !existing.type
    ) {
      existing.type = 'tv';
    }

    if (
      !existing.year &&
      candidate.year
    ) {
      existing.year =
        candidate.year;
    }

    const priority = {
      poster: 6,
      lens_ai: 5,
      gemini: 4,
      google_ai: 4,
      recovery: 3,
      alt_ai: 3,
      grounded_recovery: 2,
      lens: 1
    };

    if (
      (priority[candidate.source] || 0) >
      (priority[existing.source] || 0)
    ) {
      existing.source =
        candidate.source;

      existing.reason =
        candidate.reason;
    }
  }

  return [...grouped.values()]
    .slice(0, 10);
}

function rankResults(results) {
  return results.sort((a, b) => {
    const score = item =>
      item.lensEvidence.score +
      (item.source === 'lens_ai' ? 2 : 0) +
      (item.source === 'poster' ? 3 : 0) +
      (item.source === 'gemini' ? 1 : 0) +
      (
        item.typeEvidence?.tv >= 2 &&
        item.type === 'tv'
          ? 2
          : 0
      );

    return score(b) - score(a);
  });
}

/* ---------- Answer memory ---------- */

/*
 * Curated memory of previously verified answers,
 * stored in answer-memory.json next to this file.
 * The file is read once at startup and is NEVER
 * written by this function: the memory grows only
 * when a human edits the JSON and commits it.
 *
 * Each entry's signature lists plot-concept ids
 * that must ALL be detected in the user's clues,
 * plus keywords of which at least one must appear
 * in the clue text. A hit is only served when the
 * AMODB catalogue still validates the title, so a
 * stale or wrong entry degrades to the normal
 * pipeline instead of a wrong answer.
 */

let ANSWER_MEMORY = [];

try {
  const parsed = JSON.parse(
    readFileSync(
      new URL(
        './answer-memory.json',
        import.meta.url
      ),
      'utf8'
    )
  );

  if (Array.isArray(parsed)) {
    ANSWER_MEMORY = parsed;
  }
} catch {
  ANSWER_MEMORY = [];
}

function escapeRegExp(value) {
  return String(value).replace(
    /[.*+?^${}()|[\]\\]/g,
    '\\$&'
  );
}

function memoryMatch(clues) {
  const text = String(clues || '');

  if (!text.trim() || !ANSWER_MEMORY.length) {
    return null;
  }

  const conceptIds = new Set(
    detectPlotConcepts(text).map(
      concept => concept.id
    )
  );

  for (const entry of ANSWER_MEMORY) {
    const signature = entry?.signature;

    if (
      !entry?.title ||
      !Array.isArray(signature?.concepts) ||
      !signature.concepts.length
    ) {
      continue;
    }

    const conceptsCovered =
      signature.concepts.every(id =>
        conceptIds.has(id)
      );

    if (!conceptsCovered) {
      continue;
    }

    const keywordHit = (
      signature.keywords || []
    ).some(keyword =>
      new RegExp(
        `\\b${escapeRegExp(keyword)}\\b`,
        'i'
      ).test(text)
    );

    if (keywordHit) {
      return entry;
    }
  }

  return null;
}

/* ---------- API handler ---------- */

export default async function handler(req, res) {
  res.setHeader(
    'Cache-Control',
    'no-store'
  );

  res.setHeader(
    'Access-Control-Allow-Origin',
    '*'
  );

  res.setHeader(
    'Access-Control-Allow-Methods',
    'POST, OPTIONS'
  );

  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization'
  );

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return send(res, 405, {
      error: 'Method not allowed'
    });
  }

  try {
    let body = req.body;

    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        return send(res, 400, {
          error: 'Invalid JSON'
        });
      }
    }

    const {
      image,
      clues = ''
    } = body || {};

    if (
      typeof clues !== 'string' ||
      clues.length > 1000
    ) {
      return send(res, 400, {
        error: 'Invalid clues'
      });
    }

    const imageData =
      parseImage(image);

    if (imageData?.tooLarge) {
      return send(res, 413, {
        error:
          'Screenshot is too large'
      });
    }

    /*
     * Text-only mode: a screenshot is optional when
     * the user describes the scene in words instead.
     * An image that was supplied but cannot be parsed
     * is still rejected exactly as before.
     */

    const imageSupplied =
      image !== undefined &&
      image !== null &&
      image !== '';

    const textOnly = !imageData;

    if (textOnly && imageSupplied) {
      return send(res, 400, {
        error:
          'Upload a valid JPG, PNG or WebP screenshot'
      });
    }

    if (textOnly && !clues.trim()) {
      return send(res, 400, {
        error:
          'Add a screenshot or describe the scene you are looking for'
      });
    }

    const geminiKey =
      process.env.GEMINI_API_KEY;

    const lensKey =
      process.env.SERPAPI_API_KEY;

    const amodbKey =
      process.env.AMODB_API_KEY;

    const altConfig = altAiConfig();

    if (
      !geminiKey &&
      !altConfig.key &&
      (textOnly || !lensKey)
    ) {
      return send(res, 503, {
        error:
          'SceneFinder is not configured'
      });
    }

    console.log(
      `SceneFinder V${VERSION} started`
    );

    /*
     * Answer memory: a text search whose clues
     * cover a saved signature is answered from
     * memory when the catalogue still validates
     * the title — before any discovery, search or
     * AI call is spent. A failed validation falls
     * through to the normal pipeline untouched.
     */

    let memoryHit = false;
    let memoryResult = null;

    if (textOnly && clues.trim() && amodbKey) {
      const memory = memoryMatch(clues);

      if (memory) {
        const validated =
          await validateCandidate(
            {
              title: memory.title,
              year: memory.year ?? null,
              type: memory.type || null,
              reason: '',
              source: 'memory'
            },
            amodbKey,
            null,
            clues
          );

        if (validated) {
          memoryHit = true;

          memoryResult = {
            ...validated,
            source: 'memory',
            reason:
              `Previously verified answer. ${
                memory.note || ''
              }`.trim(),
            lensEvidence: lensEvidence(
              validated.title,
              null
            )
          };
        }
      }
    }

    /* First-pass discovery */

    let lens = null;
    let first;

    if (memoryResult) {
      first = {
        ok: true,
        status: 200,
        data: sanitize({}),
        model: null,
        fallbackUsed: false
      };
    } else if (textOnly) {
      /*
       * No screenshot: skip Google Lens and identify
       * candidates from the written clues alone.
       * Downstream validation, verification and
       * metadata enrichment are shared with the
       * image path (lens stays null, which the
       * pipeline already supports).
       */

      first = await recognizeText(
        clues,
        geminiKey
      );
    } else {
      [lens, first] = await Promise.all([
        googleLens(
          imageData,
          lensKey
        ),

        geminiKey
          ? recognize(
              imageData,
              clues,
              geminiKey
            )
          : Promise.resolve({
              ok: false,
              status: 503,
              data: sanitize({})
            })
      ]);
    }

    const rec = first.data;

    const lensHints =
      extractLensHints(lens);

    let lensAI = [];

    if (
      geminiKey &&
      lens?.matches?.length &&
      (
        !lensHints.length ||
        !rec.candidates.length
      )
    ) {
      lensAI = await interpretLens(
        lens,
        rec,
        geminiKey
      );
    }

    const candidates = [
      ...lensAI,
      ...rec.candidates,
      ...lensHints
    ];

    if (
      rec.imageType === 'poster' &&
      rec.visibleTitle
    ) {
      candidates.unshift({
        title: rec.visibleTitle,
        year: null,
        type: null,
        reason:
          'Title printed on poster',
        source: 'poster'
      });
    }

    const context = [
      rec.visualEvidence,
      rec.dialogue,
      clues
    ]
      .filter(Boolean)
      .join(' ');

    async function validateAll(input) {
      if (!amodbKey) {
        return [];
      }

      const checked = await Promise.all(
        input.map(candidate =>
          validateCandidate(
            candidate,
            amodbKey,
            lens,
            context
          )
        )
      );

      return rankResults(
        checked
          .filter(Boolean)
          .map(item => ({
            ...item,

            lensEvidence:
              lensEvidence(
                item.title,
                lens
              )
          }))
      );
    }

    let rawCandidates =
      mergeCandidates(candidates);

    let results =
      await validateAll(
        rawCandidates
      );

    if (memoryResult) {
      results = [memoryResult];
    }

    /* Preserve V5.9 candidate recovery */

    let recoveryUsed = false;
    let recoveryCount = 0;
    let recoveryMethod = null;

    if (
      !results.length &&
      geminiKey
    ) {
      recoveryUsed = true;

      const recovered = textOnly
        ? []
        : await recoverCandidates(
            imageData,
            rec,
            lens,
            clues,
            geminiKey
          );

      recoveryCount +=
        recovered.length;

      if (recovered.length) {
        recoveryMethod =
          'visual_second_pass';
      }

      rawCandidates =
        mergeCandidates([
          ...rawCandidates,
          ...recovered
        ]);

      results = await validateAll(
        rawCandidates
      );

      if (!results.length) {
        const grounded =
          await groundedRecovery(
            rec,
            lens,
            clues,
            geminiKey
          );

        recoveryCount +=
          grounded.length;

        if (grounded.length) {
          recoveryMethod =
            'grounded_candidate_recovery';
        }

        rawCandidates =
          mergeCandidates([
            ...rawCandidates,
            ...grounded
          ]);

        results =
          await validateAll(
            rawCandidates
          );
      }
    }

    /*
     * Google-first tier: discovery and recovery
     * produced no validated candidates, but there
     * are written clues. Search Google with the
     * clues first, then let an AI filter the
     * results — Gemini, else the second AI. Filter
     * picks merge into the candidate pool and are
     * validated like any other candidates. If no
     * AI can filter, the same pool is scored
     * directly as plot evidence (the web plot
     * path). If Google itself returns nothing or
     * errors, the chain below runs untouched.
     */

    let googleFirst = false;
    let filterAi = 'none';
    let webSearchStatus = 'skipped';
    let webPlotStatus = 'skipped';
    let webPlotFallbackUsed = false;
    let googleFilterUsed = false;
    let listiclesBlocked = 0;
    let storySitesBlocked = 0;
    let deepReadCount = 0;
    let deepReadStatus = 'skipped';
    let verifyStatus = 'skipped';

    if (!results.length && clues.trim()) {
      googleFirst = true;

      if (!lensKey) {
        webSearchStatus = 'not_configured';
        webPlotStatus = 'not_configured';
      } else {
        const google = await googleFirstSearch(
          clues,
          lensKey,
          textOnly
            ? WEB_PLOT_MAX_SEARCHES
            : 2
        );

        webSearchStatus = google.status;

        /*
         * Listicle blocker: drop listicle/roundup
         * titles from the pool before either
         * consumer (AI filter, scoring) sees it,
         * unless the catalogue validates the title
         * as a real production.
         */

        const listiclePool =
          await applyListicleBlock(
            google.entries,
            amodbKey,
            lens,
            clues
          );

        listiclesBlocked = listiclePool.blocked;

        /*
         * Story-site blocker: user-generated story
         * and fanfic platforms are dropped from
         * the pool outright, at the same point, so
         * they never reach deep-read, the AI
         * filter or the scoring path.
         */

        const pool = applyStorySiteBlock(
          listiclePool.entries
        );

        storySitesBlocked = pool.blocked;

        /*
         * Deep-read: fetch the surviving pages so
         * the filter and the scoring path judge
         * real plot text, not just snippets.
         */

        if (pool.entries.length) {
          const deep = await deepReadPool(
            clues,
            pool.entries
          );

          deepReadCount = deep.count;
          deepReadStatus = deep.status;
        }

        if (pool.entries.length) {
          let filtered = null;
          let filterProvider = null;

          if (geminiKey) {
            const geminiFilter =
              await filterGoogleResults(
                clues,
                pool.entries,
                rec,
                geminiKey
              );

            if (
              geminiFilter.ok &&
              geminiFilter.data.candidates.length
            ) {
              filtered = geminiFilter;
              filterProvider = 'gemini';
            }
          }

          if (!filtered && altConfig.key) {
            const altFilter =
              await filterGoogleResultsAltAI(
                clues,
                pool.entries,
                rec,
                altConfig
              );

            if (
              altFilter.ok &&
              altFilter.data.candidates.length
            ) {
              filtered = altFilter;
              filterProvider = 'groq';
            }
          }

          if (filtered) {
            filterAi = filterProvider;
            googleFilterUsed = true;

            rawCandidates =
              mergeCandidates([
                ...rawCandidates,
                ...filtered.data.candidates
              ]);

            results = await validateAll(
              rawCandidates
            );
          }

          if (!results.length) {
            const scored = await webPlotFallback(
              clues,
              pool.entries,
              amodbKey,
              lens
            );

            if (scored.length) {
              filterAi = 'scoring';
              webPlotStatus = 'ok';
              webPlotFallbackUsed = true;
              results = scored;
            }
          }

          /*
           * Plot verification: check the winning
           * title against its deep-read plot text
           * (or one synopsis search when the page
           * could not be read) before presenting
           * it. Only a strong concept match earns
           * verifiedByPlot and the evidence line.
           */

          if (results.length) {
            const verify =
              await verifyGoogleFirstWinner(
                clues,
                results[0],
                pool.entries,
                lensKey
              );

            verifyStatus = verify.status;
          }
        } else if (google.status === 'error') {
          webPlotStatus = 'error';
        }
      }
    }

    /*
     * Second-AI tier: Gemini discovery (including
     * recovery) produced no validated candidates. If
     * an alternative AI provider is configured, ask it
     * for candidates from the written clues and any
     * first-pass screenshot description, then run them
     * through the same validation pipeline. Any
     * failure falls through to the catalogue fallback.
     */

    let altAiStatus = 'skipped';
    let altAiModel = null;

    if (!results.length) {
      if (!altConfig.key) {
        altAiStatus = 'not_configured';
      } else if (
        clues.trim() ||
        rec.visualEvidence ||
        rec.dialogue
      ) {
        const alt = await recognizeAltAI(
          clues,
          rec,
          altConfig
        );

        if (alt.ok) {
          altAiStatus = 'ok';
          altAiModel = alt.model || null;

          if (alt.data.candidates.length) {
            rawCandidates =
              mergeCandidates([
                ...rawCandidates,
                ...alt.data.candidates
              ]);

            results = await validateAll(
              rawCandidates
            );
          }
        } else {
          altAiStatus =
            alt.status === 429
              ? 'unavailable_429'
              : 'error';
        }
      }
    }

    /*
     * Catalogue fallback: AI discovery produced no
     * candidates at all, but the written clues can
     * still be searched directly against AMODB.
     * These are unverified suggestions, never
     * scene-verified matches.
     */

    let catalogueFallbackUsed = false;

    if (
      !results.length &&
      !rawCandidates.length &&
      clues.trim() &&
      amodbKey
    ) {
      results = await catalogueFallback(
        clues,
        amodbKey,
        lens
      );

      catalogueFallbackUsed =
        results.length > 0;
    }

    /* V6.0: Verify all validated scene candidates */

    let verification = null;

    if (
      geminiKey &&
      results.length > 0 &&
      rec.visualEvidence &&
      !catalogueFallbackUsed &&
      !webPlotFallbackUsed
    ) {
      verification = await verifyScene(
        rec,
        results.slice(0, 3),
        clues,
        geminiKey
      );
    }

    const groundedCandidate =
      verification?.title
        ? results.find(item =>
            sameTitle(
              item.title,
              verification.title
            )
          )
        : null;

    const posterCandidate =
      rec.imageType === 'poster' &&
      rec.visibleTitle
        ? results.find(item =>
            sameTitle(
              item.title,
              rec.visibleTitle
            )
          )
        : null;

    const selected =
      groundedCandidate ||
      posterCandidate ||
      results.find(item =>
        item.lensEvidence.count > 0
      ) ||
      results[0] ||
      null;

    const sceneProof = selected
      ? sceneEvidence(
          selected.title,
          lens
        )
      : {
          exactTitleMatches: 0,
          independentDomains: 0
        };

    /*
     * Verification route A:
     * Exact-image matches from multiple domains.
     *
     * Verification route B:
     * Grounded research with scene-specific evidence.
     *
     * AMODB title, poster and synopsis are not
     * sufficient for scene verification.
     */

    const lensVerified = Boolean(
      selected &&
      !catalogueFallbackUsed &&
      !webPlotFallbackUsed &&
      rec.imageType !== 'poster' &&
      sceneProof.exactTitleMatches >= 2 &&
      sceneProof.independentDomains >= 2
    );

    const researchVerified = Boolean(
      selected &&
      rec.imageType !== 'poster' &&
      groundedCandidate === selected &&
      verification?.supported &&
      verification?.independentDomains >= 2
    );

    const supported =
      lensVerified ||
      researchVerified;

    const strongMatch = Boolean(
      selected &&
      !supported &&
      !catalogueFallbackUsed &&
      !webPlotFallbackUsed &&
      (
        (
          groundedCandidate === selected &&
          verification?.strong
        ) ||
        (
          sceneProof.exactTitleMatches >= 1 &&
          selected.lensEvidence.score >= 3
        )
      )
    );

    const confidence = memoryHit
      ? 'High'
      : supported
        ? 'High'
        : strongMatch
          ? 'Medium'
          : 'Low';

    const verificationLevel = supported
      ? 'verified'
      : strongMatch
        ? 'strong'
        : 'unverified';

    const primary =
      selected?.match || null;

    const possibleMatches =
      results.map(item => ({
        title: item.title,
        year: item.year,
        type: item.type,
        reason: item.reason,

        overview:
          item.match?.overview || null,

        posterUrl:
          item.match?.posterUrl || null,

        verified:
          supported &&
          item === selected,

        verifiedByPlot:
          Boolean(item.verifiedByPlot),

        confidence:
          item === selected
            ? confidence
            : 'Low',

        verificationLevel:
          item === selected
            ? verificationLevel
            : 'unverified',

        lensEvidenceCount:
          item.lensEvidence.count
      }));

    const sources = [
      ...new Set(
        verification?.sources || []
      )
    ].slice(0, 8);

    let answer;

    if (memoryHit && selected) {
      answer =
        `Previously verified answer: ${selected.title}. ` +
        'This identification was verified before ' +
        'and saved in the answer memory; it matched ' +
        'your description again.';
    } else if (supported) {
      answer =
        `Verified scene: ${selected.title}. Independent evidence supports this identification.`;
    } else if (strongMatch) {
      answer =
        `Strong possible match: ${selected.title}. Distinctive evidence supports this identification, but the exact scene is not fully verified.`;
    } else if (selected) {
      answer = textOnly
        ? `Possible match: ${selected.title}. The production was identified, but the described scene remains unverified.`
        : `Possible match: ${selected.title}. The production was identified, but the screenshot remains unverified.`;
    } else if (lens?.matches?.length) {
      answer =
        'Google Lens found results, but no production could be validated.';
    } else {
      answer = textOnly
        ? 'No reliable title found. Try describing the scene with more detail.'
        : 'No reliable title found. Try another screenshot.';
    }

    const diagnostics = {
      version: VERSION,

      textOnly,

      lensStatus: lens
        ? 'ok'
        : lensKey
          ? Date.now() < lensCooldown
            ? 'quota_cooldown'
            : 'unavailable'
          : 'not_configured',

      lensResults:
        lens?.matches?.length || 0,

      geminiStatus: first.ok
        ? 'ok'
        : `unavailable_${first.status}`,

      rawCandidates:
        rawCandidates.length,

      validatedCandidates:
        results.length,

      metadataStatus: amodbKey
        ? 'configured'
        : 'not_configured',

      verificationStatus: verification
        ? 'completed'
        : 'not_completed',

      verificationLevel,

      verificationReportedStatus:
        verification?.reportedStatus || null,

      verificationSourceDomains:
        verification?.independentDomains || 0,

      parallelDiscovery: !textOnly,

      metadataSelection:
        'title_type_year_popularity_poster_context',

      sceneExactTitleMatches:
        sceneProof.exactTitleMatches,

      sceneIndependentDomains:
        sceneProof.independentDomains,

      recoveryUsed,
      recoveryCount,
      recoveryMethod,

      altAiStatus,

      catalogueFallbackUsed,

      webPlotStatus,

      googleFirst,

      filterAi,

      webSearchStatus,

      listiclesBlocked,

      storySitesBlocked,

      deepReadCount,

      deepReadStatus,

      verifyStatus,

      memoryHit
    };

    console.log(
      `SceneFinder V${VERSION} diagnostics`,
      JSON.stringify(diagnostics)
    );

    return send(res, 200, {
      success: true,

      answer,

      title:
        selected?.title || null,

      year:
        selected?.year || null,

      type:
        selected?.type || null,

      confidence,

      verificationLevel,

      identificationUncertain:
        !supported,

      visualEvidence:
        rec.visualEvidence,

      dialogue:
        rec.dialogue,

      socialContext:
        rec.socialContext,

      discoveryStatus: webPlotFallbackUsed
        ? 'web_plot_fallback'
        : catalogueFallbackUsed
          ? 'catalogue_fallback'
          : first.ok ||
              (googleFilterUsed && results.length) ||
              (altAiStatus === 'ok' && results.length)
            ? 'ok'
            : 'gemini_unavailable',

      verificationEvidence: supported
        ? (
            `Google Lens exact-image matches: ` +
            `${sceneProof.exactTitleMatches}; ` +
            `independent Lens domains: ` +
            `${sceneProof.independentDomains}. ` +
            `${verification?.evidence || ''}`
          ).trim()
        : verification?.evidence || null,

      verificationLimitations:
        verification?.limitations || null,

      possibleMatches,

      visualMatches:
        lens?.matches || [],

      visualSearchUsed:
        Boolean(lens),

      visualSearchProvider: lens
        ? 'SerpApi Google Lens'
        : null,

      posterUrl:
        primary?.posterUrl || null,

      poster:
        primary?.posterUrl || null,

      poster_path:
        primary?.poster_path || null,

      overview:
        primary?.overview || null,

      movieId:
        primary?.id || null,

      verified:
        supported,

      verificationMethod: supported
        ? lensVerified
          ? 'lens_exact_image_corroboration'
          : 'grounded_scene_research'
        : null,

      model:
        first.model || altAiModel || null,

      fallbackUsed:
        Boolean(first.fallbackUsed),

      searchGrounded:
        sources.length > 0,

      sources,

      metadataProvider: amodbKey
        ? 'AMODB'
        : null,

      metadataMatches:
        results
          .map(item => item.match)
          .filter(Boolean),

      diagnostics
    });
  } catch (error) {
    console.error(
      `SceneFinder V${VERSION} error`,
      error.message
    );

    return send(res, 500, {
      error:
        'SceneFinder encountered an unexpected error'
    });
  }
}
