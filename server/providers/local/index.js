/**
 * /api/local/* — Cape May County / South Jersey local-awareness feeds.
 *
 *   GET  /api/local/<source>              envelope (see core.js)
 *   GET  /api/local/predicted-flooding    estimate plan (see predictedFlooding.js)
 *   GET  /api/local/slr-tile/<svc>/<z>/<y>/<x>.png
 *   GET  /api/local/conditions            compact summary of every source,
 *                                         with source + timestamp + status,
 *                                         for the chat tool and County page
 *   POST /api/local/reports               community report (private, pending review)
 *   GET  /api/local/reports               reviewed + approved reports only
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { nwsAlerts } from './nwsAlerts.js';
import { gauges } from './gauges.js';
import { mpingReports, MPING_TERMS_FLAG } from './mping.js';
import { stormReports } from './stormReports.js';
import { outages } from './outages.js';
import {
  facilities,
  militaryAreas,
  trafficIncidents,
} from './osmAndTraffic.js';
import {
  buoys,
  airportWeather,
  whaleZones,
  airportRadio,
} from './marineAir.js';
import { news } from './news.js';
import { reportedVessels } from './reportedVessels.js';
import { mesonet } from './mesonet.js';
import { createPatternReasoning } from './patternReasoning.js';
import { resolveSidecarUrl } from '../sidecar.js';
import { airQuality, PARAMETER_LABEL } from './openaq.js';
import { sensorCommunity } from './sensorCommunity.js';
import { safecast } from './safecast.js';
import { ebird } from './ebird.js';
import { telraam } from './telraam.js';
import { predictedFloodingPlan, slrTile } from './predictedFlooding.js';
import { installLegalRoutes } from './legalPages.js';
import { installMediaSubmissionRoutes } from './mediaSubmission.js';
import { fetchSidecarReport, installPropertyRoutes } from './propertyPage.js';
import { installBroadcastRoutes } from './broadcastPage.js';
import { installHomeRoutes } from './homePage.js';
import { installIntakeRoutes } from './intake.js';
import { installPropertyReportRoutes } from './propertyReportPage.js';
import { installContractorRequestRoutes } from './contractorRequestPage.js';
import { installPropertyManagementRoutes } from './propertyManagementPage.js';
import { installEmergencyPreparednessRoutes } from './emergencyPreparednessPage.js';
import { installAgentCompRoutes } from './agentCompPage.js';
import { installFeedbackRoutes } from './feedback.js';
import { installAuthRoutes } from './auth.js';
import { installWatchRoutes } from './watchList.js';
import { eventsRoute, installEventLog } from './eventLog.js';
import { installIncidentRoutes } from './incidentPages.js';
import { installManagerRoutes, loadManagerConfig } from './manager.js';
import { inBox, createSource, fetchJson } from './core.js';
import { firewireBases, normalizeFirewireIncidents } from '../scanner.js';
import { aisRowsInBox } from '../vessels/ais-store.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { clientKey } from '../common/rate-limit.js';
import { makeRateLimiter } from '../../../src/sources/rateLimit.js';
import {
  clientAddress,
  isPublicExposure,
  isPublicIp,
  reportHoneypotTripped,
  sanitizeReportText,
} from '../../../src/publicExposure.mjs';

async function fetchStackedPublicSafetyCalls() {
  const bases = firewireBases();
  const paths = ['/api/incidents?hours=48', '/api/cad/incidents'];
  const merged = new Map();
  let anySucceeded = false;
  let lastError = null;
  for (const base of bases) {
    for (const p of paths) {
      try {
        const raw = await fetchJson(`${base}${p}`, { timeoutMs: 5000 });
        anySucceeded = true;
        const list = normalizeFirewireIncidents(raw) || [];
        for (const item of list) {
          if (item?.id && !merged.has(item.id)) {
            merged.set(item.id, item);
          }
        }
      } catch (error) {
        lastError = error;
      }
    }
  }
  if (!anySucceeded) throw lastError || new Error('Fire Wire unavailable');
  return [...merged.values()].sort((a, b) => b.createdMs - a.createdMs);
}

const PRIORITY_COLOR = {
  high: '#ff4d4f',
  medium: '#ffb020',
  low: '#4cc9f0',
  routine: '#8aa4b8',
};

/** Police / fire / EMS scanner calls (Fire Wire + CAD stack), public-safe fields only. */
const publicSafetyCalls = createSource({
  name: 'public-safety-calls',
  source: {
    name: 'Fire Wire scanner transcription + CAD stack',
    license:
      'Machine-transcribed radio traffic. Unconfirmed; not an official dispatch record.',
  },
  ttlMs: 30e3,
  staleAfterMs: 10 * 60e3,
  async load() {
    const recent = await fetchStackedPublicSafetyCalls();
    const calls = recent.filter((c) => c.category === 'public-safety');
    let note = null;
    if (!calls.length) {
      note =
        'Police/fire/EMS scanner audio is not reporting yet — local SDR ingest is not online. Airport tower radio (KACY) remains live.';
    }
    return {
      status: 'live',
      note,
      features: calls.map((c) => ({
        id: `call:${c.id}`,
        kind: 'public-safety-call',
        geometry: { type: 'Point', lat: c.lat, lon: c.lon },
        title: c.type,
        location: c.location || null,
        municipality: c.municipality || null,
        priority: c.priority,
        summary: c.summary || null,
        units: c.units,
        audio: c.audio,
        status: 'transcribed',
        observedAt: new Date(c.createdMs).toISOString(),
        color: PRIORITY_COLOR[c.priority] || PRIORITY_COLOR.medium,
        label: `${c.type}${c.location ? ` · ${c.location}` : ''}`,
      })),
    };
  },
});

/** AI pattern reasoning over the fused picture (patternReasoning.js).
 * Ships disabled; the service owns its store + twice-daily scheduler. */
const patternReasoningService = createPatternReasoning();

export const LOCAL_SOURCES = {
  'nws-alerts': nwsAlerts,
  'storm-reports': stormReports,
  'tide-gauges': gauges,
  'power-outages': outages,
  'emergency-facilities': facilities,
  'traffic-incidents': trafficIncidents,
  'marine-buoys': buoys,
  'airport-weather': airportWeather,
  'whale-zones': whaleZones,
  'military-areas': militaryAreas,
  'airport-radio': airportRadio,
  'public-safety-calls': publicSafetyCalls,
  'reported-vessels': reportedVessels,
  'local-news': news,
  'mping-reports': mpingReports,
  mesonet,
  'pattern-reasoning': patternReasoningService.source,
  'air-quality-monitors': airQuality,
  'air-quality-sensors': sensorCommunity,
  safecast,
  ebird,
  telraam,
};

/**
 * The sidecar's stored alerts (news_alerts: Fire Wire incidents, the
 * squawk/IPAWS watchers, the forecaster's inputs) for the pattern pass.
 * Read over HTTP from the sidecar's own API — never its database. A
 * sidecar that is down simply contributes no incidents to the pass.
 */
async function fetchSidecarAlerts() {
  try {
    const body = await fetchJson(
      `${resolveSidecarUrl()}/api/alerts?limit=100`,
      {
        timeoutMs: 8000,
      },
    );
    return Array.isArray(body?.alerts) ? body.alerts : [];
  } catch {
    return [];
  }
}

/**
 * The sidecar's ingested local news (Cape May Scanner + the other local
 * feeds) for the pattern pass — the county's published record, read over
 * the same HTTP route the /news page uses. A sidecar that is down simply
 * contributes no headlines to the pass.
 */
async function fetchSidecarNews() {
  try {
    const body = await fetchJson(
      `${resolveSidecarUrl()}/api/news/latest?limit=40`,
      {
        timeoutMs: 8000,
      },
    );
    return Array.isArray(body?.items) ? body.items : [];
  } catch {
    return [];
  }
}

const REPORT_DIR = path.join(process.cwd(), '.gev-data', 'community-reports');
const REPORT_CATEGORIES = [
  'flooding',
  'road-hazard',
  'power-out',
  'storm-damage',
  'fire-smoke',
  'traffic',
  'other',
];
const reportRate = new Map(); // ip -> [ms...]
const allowLocalReads = makeRateLimiter({
  windowMs: 60_000,
  max: 60,
  globalMax: 600,
});

function age(ms) {
  if (!ms) return null;
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1
    ? 'just now'
    : m < 60
      ? `${m} min ago`
      : `${Math.round(m / 60)} h ago`;
}

/** Compact, source-labelled snapshot of local conditions. */
export async function localConditions() {
  const get = async (name) => {
    try {
      return await LOCAL_SOURCES[name].get();
    } catch (error) {
      return { status: 'unavailable', note: error.message, features: [] };
    }
  };
  const [
    alerts,
    gauge,
    outage,
    buoy,
    metar,
    incidents,
    calls,
    flood,
    storm,
    meso,
    mping,
    patterns,
    aq,
    airSensors,
    scast,
    birds,
    telr,
  ] = await Promise.all([
    get('nws-alerts'),
    get('tide-gauges'),
    get('power-outages'),
    get('marine-buoys'),
    get('airport-weather'),
    get('traffic-incidents'),
    get('public-safety-calls'),
    predictedFloodingPlan().catch((e) => ({
      status: 'unavailable',
      note: e.message,
      anchors: [],
    })),
    get('storm-reports'),
    get('mesonet'),
    get('mping-reports'),
    get('pattern-reasoning'),
    get('air-quality-monitors'),
    get('air-quality-sensors'),
    get('safecast'),
    get('ebird'),
    get('telraam'),
  ]);
  let eventsSnap = null;
  try {
    const [, evBody] = eventsRoute(new URLSearchParams({ limit: '12' }));
    eventsSnap = evBody || null;
  } catch {
    eventsSnap = null;
  }
  const meta = (env) => ({
    source: env.source?.name || null,
    updated: env.fetchedAt ? new Date(env.fetchedAt).toISOString() : null,
    updatedAgo: age(env.fetchedAt),
    status: env.status,
    note: env.note || null,
  });
  return {
    generatedAt: new Date().toISOString(),
    disclaimer:
      'Summaries of public data feeds. Not official emergency guidance — follow NWS, Cape May County OEM and 911 instructions.',
    alerts: {
      ...meta(alerts),
      active: alerts.features.map((a) => ({
        event: a.title,
        severity: a.severity,
        area: a.areaDesc,
        expires: a.expires,
        headline: a.headline,
      })),
    },
    stormReports: {
      ...meta(storm),
      count: storm.features.length,
      items: storm.features.slice(0, 10).map((f) => ({
        type: f.reportType,
        place: f.city || f.county || null,
        magnitude: f.magnitudeText,
        observedAt: f.observedAt,
        narrative: f.narrative,
      })),
    },
    floodGauges: {
      ...meta(gauge),
      reporting: gauge.summary?.reporting ?? null,
      atOrAboveFloodStage: (gauge.summary?.flooding || []).map((f) => ({
        gauge: f.title,
        category: f.category,
        observedNow: f.now,
        forecastTime: f.forecastTime,
      })),
      tideStations: gauge.features
        .filter((f) => f.kind === 'tide-station')
        .map((f) => ({
          station: f.title,
          observedFtMLLW: f.observed?.value ?? null,
          observedAt: f.observed?.time ?? null,
          nextTides: f.predictions,
        })),
    },
    predictedFlooding: {
      source: flood.source?.name || null,
      status: flood.status,
      note: flood.note,
      anchors: (flood.anchors || []).filter((a) => a.levelFt > 0),
    },
    powerOutages: {
      ...meta(outage),
      byCounty: outage.summary?.counties || [],
      topTowns: outage.features
        .filter((f) => f.customersOut > 0)
        .slice(0, 8)
        .map((f) => ({ town: f.title, out: f.customersOut })),
    },
    marine: (() => {
      const vessels = aisRowsInBox({
        south: 38.7,
        north: 39.5,
        west: -75.45,
        east: -74.3,
        maxRows: 80,
      });
      const classifyVessel = (v) => {
        const name = String(v.name || '').toUpperCase();
        const mmsi = String(v.mmsi || '');
        if (
          /\b(?:DELAWARE|NEW JERSEY|CAPE HENLOPEN)\b/.test(name) ||
          /CMLF|FERRY/i.test(name)
        ) {
          return 'ferry';
        }
        if (
          /\b(?:USCG|COAST GUARD|CG\s*\d+|CGC\s)\b/.test(name) ||
          mmsi.startsWith('36699') ||
          mmsi.startsWith('30399') ||
          v.type === '51' ||
          v.type === '55'
        ) {
          return 'uscg';
        }
        return 'vessel';
      };
      const notable = vessels
        .map((v) => ({
          name: v.name || `MMSI ${v.mmsi}`,
          mmsi: v.mmsi,
          role: classifyVessel(v),
          speedKt: v.speed ?? null,
          courseDeg: v.course ?? v.heading ?? null,
          lat: v.lat,
          lon: v.lon,
          updatedAt: v.last_position_UTC || null,
        }))
        .sort((a, b) => {
          const rank = { ferry: 0, uscg: 1, vessel: 2 };
          return (rank[a.role] ?? 2) - (rank[b.role] ?? 2);
        });
      return {
        ...meta(buoy),
        stations: buoy.features.map((f) => ({
          station: f.title,
          status: f.status,
          observedAt: f.observedAt,
          waveHeightFt: f.reading?.waveHeightFt ?? null,
          waterTempF: f.reading?.waterTempF ?? null,
          windKt: f.reading?.windSpeedKt ?? null,
        })),
        aisVessels: {
          countInBayAndCoast: vessels.length,
          notable: notable.slice(0, 8),
        },
      };
    })(),
    airports: {
      ...meta(metar),
      local: metar.features
        .filter((f) => ['KACY', 'KWWD', 'KMIV', 'KOBI'].includes(f.icao))
        .map((f) => ({
          airport: f.title,
          category: f.flightCategory,
          windKt: f.windKt,
          gustKt: f.gustKt,
          tempF: f.tempF,
          observedAt: f.observedAt,
          raw: f.rawMetar,
        })),
    },
    mping: {
      ...meta(mping),
      // Terms flag carried verbatim wherever this source is labelled:
      // redistribution terms are unverified with NSSL; monitoring/display
      // use only — never a licensed or redistributable feed.
      terms: MPING_TERMS_FLAG,
      count: mping.features.length,
      items: mping.features.slice(0, 8).map((f) => ({
        type: f.title,
        category: f.category,
        description: f.description,
        observedAt: f.observedAt || null,
      })),
    },
    mesonet: {
      ...meta(meso),
      stations: meso.features.map((f) => ({
        station: f.title,
        status: f.status,
        observedAt: f.observedAt,
        tempF: f.reading?.tempF ?? null,
        windMph: f.reading?.windMph ?? null,
        gustMph: f.reading?.gustMph ?? null,
        precip24hIn: f.reading?.precip24hIn ?? null,
      })),
      maxGust: meso.summary?.maxGust ?? null,
    },
    airQuality: {
      ...meta(aq),
      // Regional by construction: the nearest government monitor is
      // ~34 km from the county centre and no regulatory monitor is
      // inside the county. The one in-county feature is a low-cost
      // sensor (flagged lowCost), never a monitor. Every value names
      // its station and distance; never present monitor readings as
      // conditions at a Cape May address.
      regional: true,
      monitors: aq.features.map((f) => ({
        station: f.title,
        locality: f.locality,
        provider: f.provider,
        lowCost: f.lowCost === true,
        distanceKm: f.distanceKm,
        status: f.status,
        observedAt: f.observedAt,
        aqi: f.aqi,
        aqiCategory: f.aqiCategory,
        aqiParameter: f.aqiParameter,
        readings: Object.fromEntries(
          Object.entries(f.readings || {}).map(([param, r]) => [
            param,
            { value: r.value, units: r.units, aqi: r.aqi, at: r.at },
          ]),
        ),
      })),
      nearest: aq.summary?.nearest ?? null,
      localSensor: aq.summary?.localSensor ?? null,
      worst: aq.summary?.worst ?? null,
    },
    airQualitySensors: {
      ...meta(airSensors),
      stationsInArea: airSensors.summary?.stationsInArea ?? 0,
      nearest: airSensors.summary?.nearest ?? null,
    },
    safecast: {
      ...meta(scast),
      nearest: scast.summary?.nearest ?? null,
      newest: scast.summary?.newest ?? null,
      measurementsInPull: scast.summary?.measurementsInPull ?? 0,
    },
    ebird: {
      ...meta(birds),
      configured: birds.summary?.configured ?? false,
      recentSpecies: birds.summary?.recentSpecies ?? 0,
      recentObservations: birds.summary?.recentObservations ?? 0,
      recentSample: birds.summary?.recentSample ?? [],
      notable: birds.summary?.notable ?? [],
      notableCount: birds.summary?.notableCount ?? 0,
    },
    telraam: {
      ...meta(telr),
      configured: telr.summary?.configured ?? false,
      segmentsInArea: telr.summary?.segmentsInArea ?? 0,
      segmentsTotal: telr.summary?.segmentsTotal ?? 0,
      totals: telr.summary?.totals ?? null,
      newestSnapshot: telr.summary?.newestSnapshot ?? null,
    },
    trafficIncidents: {
      ...meta(incidents),
      count: incidents.features.length,
      items: incidents.features.slice(0, 10).map((f) => ({
        type: f.title,
        road: f.road,
        from: f.from,
        description: f.description,
      })),
    },
    publicSafetyCalls: {
      ...meta(calls),
      count: calls.features.length,
      items: calls.features.slice(0, 8).map((f) => ({
        type: f.title,
        location: f.location || f.municipality || null,
        summary: f.summary || null,
        observedAt: f.observedAt || null,
      })),
    },
    patterns: {
      ...meta(patterns),
      // AI-generated HYPOTHESES from a twice-daily Gemini pass over the
      // sections above — never confirmed facts, never official guidance.
      disclaimer:
        'AI-generated pattern notes: hypotheses to check, not confirmed facts and not official guidance.',
      state: patterns.summary?.state || null,
      model: patterns.summary?.model || null,
      lastPassAt: patterns.summary?.lastPassAt || null,
      nextPassAt: patterns.summary?.nextPassAt || null,
      passesToday: patterns.summary?.passesToday ?? 0,
      estUsdToday: patterns.summary?.estUsdToday ?? 0,
      items: patterns.features.map((f) => ({
        title: f.title,
        description: f.description,
        job: f.job,
        confidence: f.confidence,
        confidenceLabel: f.confidenceLabel,
        watch: f.watch || '',
        generatedAt: f.generatedAt,
        evidence: (f.evidence || []).map((e) => ({
          source: e.source,
          at: e.at || null,
          label: e.label,
        })),
      })),
    },
    eventFeed: eventsSnap
      ? {
          sourcesOk: (eventsSnap.sources || []).filter((s) => s.ok).length,
          sourcesTotal: (eventsSnap.sources || []).length,
          summaryLines: (eventsSnap.summary?.lines || []).map((l) => l.text),
          recentEvents: (eventsSnap.events || []).slice(0, 8).map((e) => ({
            kind: e.kind,
            title: e.title,
            place: e.place || null,
            source: e.source || null,
            at: e.at ? new Date(e.at).toISOString() : null,
          })),
        }
      : null,
    radar: {
      status: 'not-summarized',
      note: 'Rain radar is an image layer; this summary cannot read rainfall from it. Check the Rain radar layer or NWS.',
    },
  };
}

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('bad json'));
      }
    });
    req.on('error', reject);
  });
}

async function verifyTurnstile(token, ip) {
  const secret = String(process.env.TURNSTILE_SECRET_KEY || '').trim();
  const required = /^(1|true|yes|on)$/i.test(
    String(process.env.GEV_REPORTS_REQUIRE_TURNSTILE || ''),
  );
  if (!secret) return required ? 'misconfigured' : 'skip';
  if (!token) return 'missing';
  const form = new URLSearchParams({
    secret,
    response: String(token).slice(0, 2048),
  });
  if (isPublicIp(ip)) form.set('remoteip', ip);
  const response = await fetch(
    'https://challenges.cloudflare.com/turnstile/v0/siteverify',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
    },
  );
  if (!response.ok) return 'failed';
  const data = await response.json();
  return data?.success === true ? 'ok' : 'failed';
}

async function createReport(req) {
  if (
    !/^application\/json(?:\s*;|$)/i.test(
      String(req.headers?.['content-type'] || ''),
    )
  ) {
    return [415, { error: 'Content-Type must be application/json.' }];
  }
  if (loadManagerConfig().settings?.reportsOpen === false) {
    return [
      503,
      {
        error:
          'Community report submissions are temporarily closed by a moderator.',
      },
    ];
  }
  const ip = clientAddress(req);
  const now = Date.now();
  const recent = (reportRate.get(ip) || []).filter(
    (t) => now - t < 24 * 3600e3,
  );
  const lastHour = recent.filter((t) => now - t < 3600e3);
  const globalLastHour = (reportRate.get('__global__') || []).filter(
    (t) => now - t < 3600e3,
  );
  if (
    lastHour.length >= 5 ||
    recent.length >= 20 ||
    globalLastHour.length >= 40
  )
    return [
      429,
      { error: 'Too many reports from this connection. Try again later.' },
    ];
  const body = await readJsonBody(req, 2 * 1024 * 1024);
  if (reportHoneypotTripped(body)) {
    reportRate.set(ip, [...recent, now]);
    reportRate.set('__global__', [...globalLastHour, now]);
    return [
      201,
      {
        id: 'received',
        status: 'pending-review',
        visibility: 'private',
        message:
          'Thanks. Your report was saved privately and is waiting for review. It is not public and has not been verified.',
      },
    ];
  }
  const turnstile = await verifyTurnstile(body.turnstileToken, ip);
  if (turnstile === 'misconfigured')
    return [503, { error: 'Reports are temporarily closed.' }];
  if (turnstile === 'missing' || turnstile === 'failed')
    return [
      400,
      { error: 'The spam check did not pass. Reload the form and try again.' },
    ];
  const text = sanitizeReportText(body.text);
  const category = REPORT_CATEGORIES.includes(body.category)
    ? body.category
    : 'other';
  if (text.length < 5 || text.length > 1000)
    return [
      400,
      { error: 'Please describe what you are seeing (5–1000 characters).' },
    ];
  let lat = Number(body.lat);
  let lon = Number(body.lon);
  // Store only an approximate location (~100 m) and only inside the region.
  if (Number.isFinite(lat) && Number.isFinite(lon) && inBox(lat, lon)) {
    lat = Math.round(lat * 1000) / 1000;
    lon = Math.round(lon * 1000) / 1000;
  } else {
    lat = null;
    lon = null;
  }
  const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    const existing = fs
      .readdirSync(REPORT_DIR)
      .filter((f) => f.endsWith('.json'));
    if (existing.length >= 200) {
      return [
        503,
        { error: 'Report queue is full awaiting moderator review.' },
      ];
    }
  } catch {
    /* no queue directory yet */
  }
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  let photo = null;
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(
    String(body.photo || ''),
  );
  if (m) {
    const buf = Buffer.from(m[1], 'base64');
    if (buf.length <= 1024 * 1024 && buf[0] === 0xff && buf[1] === 0xd8) {
      fs.writeFileSync(path.join(REPORT_DIR, `${id}.jpg`), buf);
      photo = `${id}.jpg`;
    }
  }
  const record = {
    id,
    createdAt: new Date().toISOString(),
    category,
    text,
    town: sanitizeReportText(body.town).slice(0, 80) || null,
    lat,
    lon,
    photo,
    status: 'pending-review',
    visibility: 'private',
    verified: false,
  };
  fs.writeFileSync(
    path.join(REPORT_DIR, `${id}.json`),
    JSON.stringify(record, null, 2),
  );
  reportRate.set(ip, [...recent, Date.now()]);
  reportRate.set('__global__', [...globalLastHour, Date.now()]);
  return [
    201,
    {
      id,
      status: record.status,
      visibility: record.visibility,
      message:
        'Thanks. Your report was saved privately and is waiting for review. It is not public and has not been verified.',
    },
  ];
}

function approvedReports() {
  let files = [];
  try {
    files = fs.readdirSync(REPORT_DIR).filter((f) => f.endsWith('.json'));
  } catch {
    /* none yet */
  }
  const features = [];
  for (const f of files) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(REPORT_DIR, f), 'utf8'));
      if (r.status !== 'approved' || r.visibility !== 'public' || r.lat == null)
        continue;
      features.push({
        id: `report:${r.id}`,
        kind: 'community-report',
        geometry: { type: 'Point', lat: r.lat, lon: r.lon },
        title: `Community report · ${r.category.replace('-', ' ')}`,
        text: sanitizeReportText(r.text),
        status: r.verified ? 'verified' : 'unverified',
        observedAt: r.createdAt,
        color: '#c77dff',
        label: `Report · ${r.category.replace('-', ' ')} · ${r.verified ? 'verified' : 'unverified'}`,
      });
    } catch {
      /* skip unreadable */
    }
  }
  return {
    source: {
      name: 'Community reports (residents)',
      license: 'Unverified unless marked verified',
    },
    fetchedAt: Date.now(),
    status: 'live',
    note: features.length
      ? 'Shown after moderator review. Reports are not confirmed facts unless marked verified.'
      : 'No reviewed reports right now. New reports stay private until a moderator approves them in /manager.',
    features,
  };
}

/** The feeds the watch-list matcher checks, each read from its own cache. */
async function watchEnvelopes() {
  const get = async (name) => {
    try {
      return await LOCAL_SOURCES[name].get();
    } catch {
      return { features: [] };
    }
  };
  const [calls, traffic, gauges, alerts] = await Promise.all([
    get('public-safety-calls'),
    get('traffic-incidents'),
    get('tide-gauges'),
    get('nws-alerts'),
  ]);
  let reports = { features: [] };
  try {
    reports = approvedReports();
  } catch {
    /* no reports directory yet */
  }
  return { calls, traffic, gauges, alerts, reports };
}

/**
 * The feeds the county event log follows. Unlike watchEnvelopes, a failed
 * read keeps its 'unavailable' status, so the log never mistakes a feed
 * that is down for a county where everything cleared.
 */
async function eventEnvelopes() {
  const get = async (name) => {
    try {
      return await LOCAL_SOURCES[name].get();
    } catch (error) {
      return {
        status: 'unavailable',
        fetchedAt: null,
        note: error?.message || null,
        features: [],
      };
    }
  };
  const [calls, traffic, gauges, alerts, outages, weather] = await Promise.all([
    get('public-safety-calls'),
    get('traffic-incidents'),
    get('tide-gauges'),
    get('nws-alerts'),
    get('power-outages'),
    // METAR altimeter settings, to read low aircraft altitudes correctly.
    get('airport-weather'),
  ]);
  let reports;
  try {
    reports = approvedReports();
  } catch {
    reports = { status: 'unavailable', fetchedAt: null, features: [] };
  }
  return { calls, traffic, gauges, alerts, outages, reports, weather };
}

export function localAwarenessProxy() {
  function install(server) {
    installLegalRoutes(server);
    // Resident media submission door (/submit): private, pending review.
    installMediaSubmissionRoutes(server);
    // Property File page (/property): light page, no globe.
    installPropertyRoutes(server);
    // The Daily Dispatch (/dispatch, alias /broadcast): front page composed from each
    // completed AI pattern pass (8 AM / 8 PM); the install also runs
    // the composer tick that publishes new editions.
    installBroadcastRoutes(server);
    // Home (/home): the landing front door — live-map hero, AM/PM report cards,
    // five service summaries, and member sign-in.
    installHomeRoutes(server);
    // Shared intake spine (/intake, /api/intake) and the four standalone
    // service pages (/property-report, /contractor-request,
    // /property-management, /emergency-preparedness).
    installIntakeRoutes(server);
    installPropertyReportRoutes(server);
    installContractorRequestRoutes(server);
    installPropertyManagementRoutes(server);
    installAgentCompRoutes(server, {
      fetchReport: async (pin) => {
        const res = await fetchSidecarReport(pin, {
          baseUrl: resolveSidecarUrl(),
          fetchImpl: (...args) => globalThis.fetch(...args),
        });
        return res.ok && res.data && res.data.ok !== false ? res.data : null;
      },
    });
    installEmergencyPreparednessRoutes(server, {
      getAlerts: fetchSidecarAlerts,
      getNews: fetchSidecarNews,
      getNwsAlerts: async () => {
        try {
          const env = await LOCAL_SOURCES['nws-alerts'].get();
          return Array.isArray(env?.features) ? env.features : [];
        } catch {
          return [];
        }
      },
    });
    // Public feedback & votes board (/feedback) — reviewed-before-public.
    installFeedbackRoutes(server);
    installAuthRoutes(server);
    // Members' watched places, and push alerts for incidents near them.
    installWatchRoutes(server, { loadEnvelopes: watchEnvelopes });
    // The county event log: a sweep every 2 minutes (GEV_EVENT_LOG=0 turns it off).
    installEventLog({ loadEnvelopes: eventEnvelopes });
    // AI pattern reasoning: twice-daily Gemini passes (08:00 + 20:00 ET),
    // only when GEV_PATTERN_REASONING_ENABLED is set; ships disabled.
    patternReasoningService.install({
      getConditions: localConditions,
      getAlerts: fetchSidecarAlerts,
      getNews: fetchSidecarNews,
    });
    installIncidentRoutes(server, {
      localSources: LOCAL_SOURCES,
      reportDir: REPORT_DIR,
    });
    installManagerRoutes(server);
    server.middlewares.use('/api/local', async (req, res) => {
      if (admitSameSiteKeyless(req, res)) return undefined;
      const url = new URL(req.url || '/', 'http://localhost');
      const json = (status, body) => {
        res.writeHead(status, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(body));
      };
      try {
        if (isPublicExposure() && !allowLocalReads(clientKey(req))) {
          res.setHeader('Retry-After', '60');
          return json(429, { error: 'Too many requests' });
        }
        const name = url.pathname.replace(/^\/+|\/+$/g, '');
        if (name === 'report-config') {
          const siteKey = String(
            process.env.GEV_TURNSTILE_SITE_KEY || '',
          ).trim();
          return json(200, { turnstileSiteKey: siteKey || null });
        }
        if (name === 'reports') {
          if (req.method === 'POST') {
            const [status, body] = await createReport(req);
            return json(status, body);
          }
          return json(200, approvedReports());
        }
        if (req.method !== 'GET') return json(405, { error: 'GET only' });
        if (name === 'conditions') return json(200, await localConditions());
        if (name === 'events') return json(...eventsRoute(url.searchParams));
        if (name === 'predicted-flooding')
          return json(200, await predictedFloodingPlan());
        const tile = /^slr-tile\/([a-z0-9_]+)\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(
          name,
        );
        if (tile) {
          const buf = await slrTile(tile[1], +tile[2], +tile[3], +tile[4]);
          if (!buf) {
            res.writeHead(204);
            return res.end();
          }
          res.writeHead(200, {
            'Content-Type': 'image/png',
            'Cache-Control': 'public, max-age=86400',
          });
          return res.end(buf);
        }
        const src = LOCAL_SOURCES[name];
        if (!src) return json(404, { error: 'Unknown local source' });
        return json(200, await src.get());
      } catch (error) {
        return json(500, { error: 'Local source error' });
      }
    });
  }
  return {
    name: 'local-awareness',
    configureServer: install,
    configurePreviewServer: install,
  };
}

// ---------------------------------------------------------------------------
// Local-conditions grounding for chat. A cached, compact text snapshot the
// chat handlers append to their system instructions, so "is it flooding?"
// is answered from real feeds with their sources and times — or with a plain
// "that data is unavailable" — never from guesswork.
let snapshot = { at: 0, text: null };
let snapshotInflight = null;

function conditionsText(c) {
  const lines = [];
  const stamp = (m) =>
    `[source: ${m.source || 'unknown'}; updated ${m.updated || 'never'}; status ${m.status}${m.note ? `; note: ${m.note}` : ''}]`;
  lines.push(`Snapshot generated ${c.generatedAt} (UTC).`);
  lines.push(
    `NWS ALERTS ${stamp(c.alerts)}: ${c.alerts.active.length ? c.alerts.active.map((a) => `${a.event}${a.severity ? ` (${a.severity})` : ''} for ${a.area || 'area not stated'}, until ${a.expires || 'not stated'}`).join(' | ') : c.alerts.status === 'unavailable' ? 'UNAVAILABLE' : 'none active'}`,
  );
  if (c.stormReports) {
    lines.push(
      `STORM REPORTS (LOCAL STORM REPORTS, LAST 24 H) ${stamp(c.stormReports)}: ${c.stormReports.count ? c.stormReports.items.map((r) => `${r.type}${r.magnitude ? ` ${r.magnitude}` : ''} at ${r.place || 'South Jersey'} (${r.observedAt})${r.narrative ? ` — ${r.narrative.slice(0, 120)}` : ''}`).join(' | ') : c.stormReports.status === 'unavailable' ? 'UNAVAILABLE' : 'none in the last 24 hours'}`,
    );
  }
  lines.push(
    `FLOOD GAUGES ${stamp(c.floodGauges)}: ${c.floodGauges.reporting ?? '?'} gauges reporting; at/above flood stage: ${c.floodGauges.atOrAboveFloodStage.length ? c.floodGauges.atOrAboveFloodStage.map((g) => `${g.gauge} ${g.category}${g.observedNow ? ' (OBSERVED now)' : ` (FORECAST for ${g.forecastTime})`}`).join(' | ') : 'none'}`,
  );
  for (const t of c.floodGauges.tideStations)
    lines.push(
      `TIDE ${t.station}: observed ${t.observedFtMLLW ?? 'n/a'} ft MLLW at ${t.observedAt || 'n/a'}; predicted next: ${t.nextTides.map((p) => `${p.type} ${p.ft} ft at ${p.time}`).join(', ') || 'n/a'} (predictions exclude storm surge)`,
    );
  lines.push(
    `PREDICTED FLOODING (ESTIMATE) [source: ${c.predictedFlooding.source}; status ${c.predictedFlooding.status}]: ${c.predictedFlooding.anchors.length ? c.predictedFlooding.anchors.map((a) => `~${a.levelFt} ft above normal high tide near ${a.gauge} (${a.basis}, ${a.time})`).join(' | ') : c.predictedFlooding.note}`,
  );
  lines.push(
    `POWER OUTAGES ${stamp(c.powerOutages)}: ${c.powerOutages.byCounty.map((k) => `${k.county} ${k.out} customers out of ${k.served}`).join('; ') || 'n/a'}${c.powerOutages.topTowns.length ? `; towns: ${c.powerOutages.topTowns.map((t) => `${t.town} ${t.out}`).join(', ')}` : ''}`,
  );
  lines.push(
    `MARINE ${stamp(c.marine)}: ${
      c.marine.stations
        .filter((s) => s.status === 'observed')
        .map(
          (s) =>
            `${s.station}: waves ${s.waveHeightFt ?? 'n/a'} ft, water ${s.waterTempF ?? 'n/a'}F, wind ${s.windKt ?? 'n/a'} kt at ${s.observedAt}`,
        )
        .join(' | ') || 'no stations reporting'
    }${
      c.marine.aisVessels?.countInBayAndCoast
        ? ` | AIS VESSELS IN DELAWARE BAY & CAPE MAY COAST [source: AISStream]: ${c.marine.aisVessels.countInBayAndCoast} live vessels tracked (${c.marine.aisVessels.notable
            .slice(0, 5)
            .map(
              (v) =>
                `${v.name} [${v.role}]${v.speedKt != null ? ` ${v.speedKt} kt` : ''}`,
            )
            .join(', ')})`
        : ''
    }`,
  );
  lines.push(
    `AIRPORT WEATHER ${stamp(c.airports)}: ${c.airports.local.map((a) => `${a.airport}: ${a.category || 'n/a'}, wind ${a.windKt ?? 'n/a'}${a.gustKt ? `G${a.gustKt}` : ''} kt, ${a.tempF ?? 'n/a'}F at ${a.observedAt}`).join(' | ') || 'n/a'}`,
  );
  lines.push(
    `MESONET (Rutgers NJWxNet) ${stamp(c.mesonet)}: ${
      c.mesonet.stations
        .filter((s) => s.status === 'observed')
        .map(
          (s) =>
            `${s.station}: ${s.tempF ?? 'n/a'}°F, wind ${s.windMph ?? 'n/a'} mph${s.gustMph != null ? ` gusting ${s.gustMph} mph` : ''}, rain 24h ${s.precip24hIn ?? 'n/a'} in at ${s.observedAt}`,
        )
        .join(' | ') || 'no stations reporting'
    }`,
  );
  if (c.airQuality) {
    const reporting = c.airQuality.monitors.filter(
      (m) => m.status === 'observed',
    );
    lines.push(
      `AIR QUALITY (REGIONAL monitors — no regulatory monitor inside Cape May County; the one in-county entry is a low-cost sensor, labelled as such; monitor values describe the monitor's area, not any Cape May address) ${stamp(c.airQuality)}: ${
        reporting.length
          ? reporting
              .slice(0, 4)
              .map(
                (m) =>
                  `${m.station}${m.lowCost ? ' [low-cost sensor, not a regulatory monitor]' : ''} (${m.distanceKm} km away): AQI ${m.aqi ?? 'n/a'}${m.aqiCategory ? ` ${m.aqiCategory}` : ''}${m.aqiParameter ? ` (${PARAMETER_LABEL[m.aqiParameter] || m.aqiParameter})` : ''} at ${m.observedAt}`,
              )
              .join(' | ')
          : c.airQuality.status === 'unavailable'
            ? 'UNAVAILABLE'
            : 'no regional monitors reporting'
      }`,
    );
  }
  if (c.airQualitySensors) {
    const aq = c.airQualitySensors;
    const n = aq.nearest;
    lines.push(
      `AIR QUALITY — CITIZEN SENSORS (Sensor.Community) ${stamp(aq)}: ${
        aq.stationsInArea
          ? `${aq.stationsInArea} sensor station(s) reporting in the county area`
          : 'no citizen air-quality sensors reporting in Cape May County'
      }${
        n
          ? `; nearest reporting station is ${n.distanceKm} km away (${n.lat}, ${n.lon}) — NOT a local reading: PM2.5 ${n.pm25 ?? 'n/a'} µg/m³, PM10 ${n.pm10 ?? 'n/a'} µg/m³ at ${n.observedAt || 'n/a'}`
          : ''
      }`,
    );
  }
  if (c.safecast) {
    const sc = c.safecast;
    const n = sc.nearest;
    lines.push(
      `RADIATION BASELINE (Safecast) ${stamp(sc)}: ${
        n
          ? `nearest measurement ${n.value} ${n.unit} at (${n.lat}, ${n.lon}), ${Math.round(n.distanceKm)} km away, captured ${n.capturedAt} — HISTORICAL (${n.ageDays} days old, 2017 mobile survey), NOT a current local reading; no Safecast sensor operates within 200 km of the county`
          : 'no Safecast measurements within 200 km of the county'
      }`,
    );
  }
  if (c.ebird) {
    const eb = c.ebird;
    lines.push(
      `BIRDS (eBird) ${stamp(eb)}: ${
        eb.configured
          ? `${eb.recentSpecies} species reported within 50 km in the last 14 days (${eb.recentObservations} observations); ${eb.notableCount} notable sighting(s)${eb.notable.length ? `: ${eb.notable.map((n) => `${n.comName} at ${n.locName || 'unknown location'} (${n.obsDt || 'time n/a'})`).join('; ')}` : ''}`
          : 'not configured — a free EBIRD_API_KEY on the server enables county bird sightings'
      }`,
    );
  }
  if (c.telraam) {
    const tr = c.telraam;
    lines.push(
      `TRAFFIC COUNTS (Telraam) ${stamp(tr)}: ${
        !tr.configured
          ? 'not configured — a free TELRAAM_API_KEY on the server enables citizen traffic counts; local segment coverage is unverifiable without one (API returns 403 keyless, network is Europe-first)'
          : tr.segmentsInArea
            ? `${tr.segmentsInArea} segment(s) in the county area; latest snapshot totals — cars ${tr.totals?.car ?? 0}, bikes ${tr.totals?.bike ?? 0}, pedestrians ${tr.totals?.pedestrian ?? 0}, lorries ${tr.totals?.lorry ?? 0}`
            : 'configured, but zero Telraam segments exist inside the county box — no local coverage'
      }`,
    );
  }
  lines.push(
    `TRAFFIC INCIDENTS ${stamp(c.trafficIncidents)}: ${c.trafficIncidents.count} in the three-county area${
      c.trafficIncidents.items.length
        ? `; e.g. ${c.trafficIncidents.items
            .slice(0, 5)
            .map(
              (i) =>
                `${i.type}${i.road ? ` on ${i.road}` : i.from ? ` at ${i.from}` : ''}`,
            )
            .join(', ')}`
        : ''
    }`,
  );
  if (c.publicSafetyCalls) {
    lines.push(
      `PUBLIC SAFETY & USCG SAR / MEDEVAC CALLS ${stamp(c.publicSafetyCalls)}: ${c.publicSafetyCalls.count} recent transcribed dispatches${
        c.publicSafetyCalls.items?.length
          ? `; latest: ${c.publicSafetyCalls.items
              .slice(0, 5)
              .map(
                (i) =>
                  `${i.type}${i.location ? ` at ${i.location}` : ''}${i.observedAt ? ` (${i.observedAt})` : ''}${i.summary ? ` — ${i.summary.slice(0, 120)}` : ''}`,
              )
              .join(' | ')}`
          : ''
      }`,
    );
  }
  if (c.eventFeed) {
    lines.push(
      `FUSED COUNTY EVENT LOG [${c.eventFeed.sourcesOk}/${c.eventFeed.sourcesTotal} live sources reporting]: ${
        c.eventFeed.summaryLines?.length
          ? c.eventFeed.summaryLines.join(' | ')
          : 'no active summary lines'
      }`,
    );
  }
  lines.push(
    'BARRIER ISLAND CAUSEWAYS (REFERENCE CORRIDORS): Ocean City via NJ-52 9th St Viaduct (avoids 34th St marsh); Sea Isle City via Sea Isle Blvd CR-625 (avoids Landis Ave low zones); Avalon/Stone Harbor via Avalon Blvd CR-601 (avoids Stone Harbor Blvd CR-657 marsh); North Wildwood/Wildwood via NJ-147 North Wildwood Blvd (avoids NJ-47 George Redding Bridge low approaches); Cape May via NJ-109 Canal Bridge (avoids Sunset Blvd marsh).',
  );
  lines.push(`RAIN RADAR: ${c.radar.note}`);
  return lines.join('\n').slice(0, 6000);
}

export function localConditionsPrompt() {
  if (Date.now() - snapshot.at > 2 * 60e3 && !snapshotInflight) {
    snapshotInflight = localConditions()
      .then((c) => {
        snapshot = { at: Date.now(), text: conditionsText(c) };
      })
      .catch(() => {})
      .finally(() => {
        snapshotInflight = null;
      });
  }
  const rules =
    'LOCAL CONDITIONS (Cape May County / South Jersey). When asked about local weather, flooding, tides, outages, traffic or marine conditions, answer ONLY from the snapshot below. ' +
    'Always name the source and its update time for each fact you use. Distinguish OBSERVED readings from FORECASTS and ESTIMATES. ' +
    'If a section says UNAVAILABLE, delayed, n/a or is missing, say that data is not available — never guess or fill in. ' +
    'Do not tell anyone they are safe or that an area is safe; you cannot see roads or homes. For protective actions point to the National Weather Service, Cape May County Office of Emergency Management, and 911 for emergencies. ' +
    'You are not an official source.';
  return snapshot.text
    ? `${rules}\n\n${snapshot.text}`
    : `${rules}\n\nThe local conditions snapshot is still loading. Say that local data is not available yet and to ask again in a minute.`;
}

// Warm the snapshot shortly after the server starts.
setTimeout(() => localConditionsPrompt(), 5000).unref?.();
