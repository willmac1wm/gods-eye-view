/**
 * The local-awareness map layers: one entry per /api/local source, with the
 * details record each map item opens. Records only carry what the source
 * provided; the details window drops empty fields.
 */
import { easternTime } from '../../local/format.js';

const ft = (v) => (v == null ? null : `${Number(v).toFixed(1)} ft`);
const deg = (v) => (v == null ? null : `${v}°`);
const src = (env) => ({
  source: env.source?.name || null,
  sourceUrl: env.source?.url || null,
});
const at = (iso) => (iso ? easternTime(iso) : null);
const titleCase = (s) =>
  String(s || '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());

export const LOCAL_LAYER_DEFINITIONS = [
  {
    id: 'nws-alerts',
    name: 'NWS Alerts',
    icon: '⚠️',
    sourceLabel: 'National Weather Service',
    endpoint: 'nws-alerts',
    filterable: false, // never hide an official warning
    updateInterval: 120000,
    labelLimit: 6,
    fillAlpha: 0.1,
    toRecord: (f, env) => ({
      kindLabel: 'NWS ALERT',
      title: f.title,
      subtitle: f.headline,
      status: 'official',
      timeLabel: 'Issued',
      observedAt: f.observedAt,
      ...src(env),
      link: f.link,
      instruction: f.instruction,
      description: f.description,
      fields: [
        ['Severity', f.severity],
        ['Urgency', f.urgency],
        ['Certainty', f.certainty],
        ['Areas', f.areaDesc],
        ['In effect from', at(f.effective)],
        ['Expires', at(f.expires)],
        ['Issued by', f.sender],
        ['Message', f.messageType],
      ],
      note: 'Official NWS text. Follow the issuing office and Cape May County OEM for protective actions.',
    }),
  },
  {
    id: 'storm-reports',
    name: 'Storm Reports',
    icon: '⛈️',
    sourceLabel: 'Iowa Environmental Mesonet / NWS',
    endpoint: 'storm-reports',
    updateInterval: 120000,
    labelLimit: 24,
    toRecord: (f, env) => ({
      kindLabel: 'LOCAL STORM REPORT',
      title: f.title,
      subtitle: f.narrative,
      status: f.status,
      timeLabel: 'Reported',
      observedAt: f.observedAt,
      ...src(env),
      fields: [
        ['Report type', titleCase(f.reportType)],
        [
          'Magnitude',
          f.magnitudeText
            ? `${f.magnitudeText}${f.qualifier === 'M' ? ' (measured)' : f.qualifier === 'E' ? ' (estimated)' : ''}`
            : null,
        ],
        ['Place', f.city],
        ['County', f.county],
        ['Issued by', f.wfo ? `NWS ${f.wfo}` : null],
        ['Reported by', f.reporter],
        ['Narrative', f.narrative],
      ],
      note: 'Local Storm Reports are ground-truth reports collected by the National Weather Service (here, NWS Mount Holly) from spotters, agencies and sensors, republished by the Iowa Environmental Mesonet. A report confirms what was seen at that place and time; it is not a forecast.',
    }),
  },
  {
    id: 'air-quality-monitors',
    name: 'Air Quality Monitors',
    icon: '🌫️',
    sourceLabel: 'OpenAQ · AirNow (NJ DEP, DNREC)',
    endpoint: 'air-quality-monitors',
    updateInterval: 900000,
    labelLimit: 12,
    toRecord: (f, env) => {
      const paramLabel = {
        pm25: 'PM2.5',
        pm1: 'PM1',
        pm10: 'PM10',
        o3: 'Ozone (O3)',
        no2: 'Nitrogen dioxide (NO2)',
        so2: 'Sulfur dioxide (SO2)',
        co: 'Carbon monoxide (CO)',
      };
      const reading = (param) => {
        const r = f.readings?.[param];
        if (!r) return null;
        return `${r.value} ${r.units}${r.aqi != null ? ` · AQI ${r.aqi}` : ''}`;
      };
      return {
        kindLabel: f.lowCost
          ? 'AIR QUALITY SENSOR (LOW-COST, IN-COUNTY)'
          : 'AIR QUALITY MONITOR (REGIONAL)',
        title: f.title,
        subtitle: f.locality,
        status: f.status,
        timeLabel: 'Latest reading',
        observedAt: f.observedAt,
        ...src(env),
        link: f.link,
        fields: [
          [
            'US AQI (overall)',
            f.aqi != null ? `${f.aqi} — ${f.aqiCategory}` : null,
          ],
          ['AQI driven by', f.aqiParameter ? paramLabel[f.aqiParameter] : null],
          ['PM2.5', reading('pm25')],
          ['PM1', reading('pm1')],
          ['PM10', reading('pm10')],
          ['Ozone (O3)', reading('o3')],
          ['Nitrogen dioxide (NO2)', reading('no2')],
          ['Sulfur dioxide (SO2)', reading('so2')],
          ['Carbon monoxide (CO)', reading('co')],
          [
            'Distance from Cape May County centre',
            f.distanceKm != null ? `${f.distanceKm} km` : null,
          ],
          ['Network', f.provider],
          ['Operator', f.operator],
        ],
        note: f.lowCost
          ? 'Low-cost sensor inside Cape May County, via OpenAQ. It is NOT a regulatory monitor: treat its PM2.5/PM1 as a local indication, not an official reading. AQI is the US EPA index computed from the latest reported reading.'
          : 'Regional government monitor, via OpenAQ (AirNow). No regulatory air-quality monitor sits inside Cape May County — the nearest are tens of kilometres away, so a reading describes the region around that monitor, not conditions at any Cape May address. AQI is the US EPA index computed from the latest reported reading.',
      };
    },
  },
  {
    id: 'tide-gauges',
    name: 'Tide & Flood Gauges',
    icon: '🌊',
    sourceLabel: 'NOAA / NWS NWPS · CO-OPS',
    endpoint: 'tide-gauges',
    updateInterval: 360000,
    labelLimit: 24,
    toRecord: (f, env) =>
      f.kind === 'tide-station'
        ? {
            kindLabel: 'TIDE STATION',
            title: f.title,
            status: f.status,
            timeLabel: 'Observed',
            observedAt: f.observedAt,
            ...src(env),
            link: f.link,
            fields: [
              [
                'Observed water level',
                f.observed
                  ? `${ft(f.observed.value)} above MLLW`
                  : 'No recent observation',
              ],
              ['Data quality', f.observed?.quality],
              ...f.predictions.map((p) => [
                `Predicted ${p.type} tide`,
                `${ft(p.ft)} · ${at(p.time)}`,
              ]),
              ['NOAA station', f.stationId],
            ],
            note: 'Predicted tides are astronomical only and do not include storm surge. Observed level is a measurement.',
          }
        : {
            kindLabel: f.tidal ? 'TIDAL FLOOD GAUGE' : 'RIVER GAUGE',
            title: f.title,
            status: f.status,
            timeLabel: 'Observed',
            observedAt: f.observedAt,
            ...src(env),
            link: f.link,
            fields: [
              [
                'Observed',
                f.observed
                  ? `${ft(f.observed.value)} (${f.datum})`
                  : 'Not reporting in the last 3 h',
              ],
              [
                'Observed category',
                f.observed?.category ? titleCase(f.observed.category) : null,
              ],
              [
                'Forecast peak (FORECAST)',
                f.forecast
                  ? `${ft(f.forecast.value)} · ${at(f.forecast.time)}`
                  : null,
              ],
              [
                'Forecast category',
                f.forecast?.category ? titleCase(f.forecast.category) : null,
              ],
              [
                'Official flood stages',
                f.floodStages
                  ? ['action', 'minor', 'moderate', 'major']
                      .filter((k) => f.floodStages[k] != null)
                      .map((k) => `${titleCase(k)} ${f.floodStages[k]} ft`)
                      .join(' · ')
                  : null,
              ],
              ['Gauge id', f.lid],
            ],
            note: f.tidal
              ? 'Tidal gauge: feet above MLLW. Compare only with this gauge’s own flood stages.'
              : 'River gauge: feet of stage. Compare only with this gauge’s own flood stages.',
          },
  },
  {
    id: 'power-outages',
    name: 'Power Outages',
    icon: '💡',
    sourceLabel: 'MassOutage',
    endpoint: 'power-outages',
    updateInterval: 300000,
    toRecord: (f, env) => ({
      kindLabel: 'POWER OUTAGE',
      title: f.title,
      // i18n-ignore: the Local panel is English-only county content.
      subtitle: `${f.county} County`,
      status: 'reported',
      ...src(env),
      sourceUrl: 'https://massoutage.com',
      fields: [
        ['Customers out', f.customersOut?.toLocaleString('en-US')],
        ['Customers served', f.customersServed?.toLocaleString('en-US')],
        ['Percent out', f.percentOut != null ? `${f.percentOut}%` : null],
        ['Outage incidents', f.outageCount],
        ['Estimated restoration', f.etr],
      ],
      note: 'Customer counts as reported by MassOutage (massoutage.com), an unofficial aggregate of public utility and government data — not utility-authoritative (town totals, not exact locations). Map point = town area centre.',
    }),
  },
  {
    id: 'traffic-incidents',
    name: 'Traffic Incidents',
    icon: '🚧',
    sourceLabel: 'TomTom',
    endpoint: 'traffic-incidents',
    updateInterval: 180000,
    labelLimit: 20,
    toRecord: (f, env) => ({
      kindLabel: 'TRAFFIC INCIDENT',
      title: f.title,
      subtitle: f.road || f.from || null,
      status: 'reported',
      timeLabel: 'Last reported',
      observedAt: f.observedAt,
      ...src(env),
      description: f.description,
      fields: [
        ['Road', f.road],
        ['From', f.from],
        ['To', f.to],
        [
          'Delay',
          f.delaySeconds ? `${Math.round(f.delaySeconds / 60)} min` : null,
        ],
        ['Started', at(f.startTime)],
        ['Expected end', at(f.endTime)],
      ],
      note: 'Reported by TomTom. Traffic flow (speeds) is the separate Street Traffic layer.',
    }),
  },
  {
    id: 'emergency-facilities',
    name: 'Emergency Facilities',
    icon: '🏥',
    sourceLabel: 'OpenStreetMap',
    endpoint: 'emergency-facilities',
    updateInterval: 6 * 3600e3,
    labelLimit: 30,
    toRecord: (f, env) => ({
      kindLabel: String(f.facilityType || 'Facility').toUpperCase(),
      title: f.title,
      status: 'reference',
      ...src(env),
      link: f.link,
      fields: [
        ['Type', f.facilityType],
        ['Address', f.address],
        ['Phone', f.phone],
        ['Operator', f.operator],
        ['Emergency department', f.emergencyDepartment],
        ['Website', f.website],
      ],
      note: 'Location from OpenStreetMap (volunteer-mapped). Confirm before relying on it. This is not a list of open shelters — check Cape May County OEM. In an emergency call 911.',
    }),
  },
  {
    id: 'marine-buoys',
    name: 'Marine Buoys',
    icon: '🛟',
    sourceLabel: 'NOAA NDBC',
    endpoint: 'marine-buoys',
    updateInterval: 900000,
    toRecord: (f, env) => ({
      kindLabel: 'MARINE BUOY / STATION',
      title: f.title,
      status: f.status,
      timeLabel: 'Observed',
      observedAt: f.observedAt,
      ...src(env),
      link: f.link,
      fields: [
        [
          'Wave height',
          f.reading?.waveHeightFt != null
            ? `${f.reading.waveHeightFt} ft`
            : null,
        ],
        [
          'Dominant wave period',
          f.reading?.dominantPeriodS != null
            ? `${f.reading.dominantPeriodS} s`
            : null,
        ],
        [
          'Water temperature',
          f.reading?.waterTempF != null ? `${f.reading.waterTempF} °F` : null,
        ],
        [
          'Air temperature',
          f.reading?.airTempF != null ? `${f.reading.airTempF} °F` : null,
        ],
        [
          'Wind',
          f.reading?.windSpeedKt != null
            ? `${deg(f.reading.windDirDeg) || ''} ${f.reading.windSpeedKt} kt${f.reading.gustKt ? `, gusts ${f.reading.gustKt} kt` : ''}`.trim()
            : null,
        ],
        [
          'Pressure',
          f.reading?.pressureMb != null ? `${f.reading.pressureMb} mb` : null,
        ],
        ['Station type', f.stationType],
        ['Error', f.error],
      ],
      note:
        f.status === 'not-reporting'
          ? 'No observation in the last 3 hours.'
          : 'Measured values; sensors a station lacks are not shown.',
    }),
  },
  {
    id: 'airport-weather',
    name: 'Airport Weather',
    icon: '🛬',
    sourceLabel: 'NOAA Aviation Weather Center',
    endpoint: 'airport-weather',
    updateInterval: 600000,
    labelLimit: 18,
    toRecord: (f, env) => ({
      kindLabel: 'AIRPORT WEATHER (METAR)',
      title: f.title,
      status: f.status,
      timeLabel: 'Observed',
      observedAt: f.observedAt,
      ...src(env),
      link: f.link,
      fields: [
        ['Flight category', f.flightCategory],
        [
          'Wind',
          f.windKt != null
            ? `${deg(f.windDirDeg) || f.windDirDeg || ''} ${f.windKt} kt${f.gustKt ? `, gusts ${f.gustKt} kt` : ''}`.trim()
            : null,
        ],
        [
          'Visibility',
          f.visibility != null ? `${f.visibility} statute mi` : null,
        ],
        ['Temperature', f.tempF != null ? `${f.tempF} °F` : null],
        [
          'Altimeter',
          f.altimeterInHg != null ? `${f.altimeterInHg} inHg` : null,
        ],
        ['Raw METAR', f.rawMetar],
      ],
    }),
  },
  {
    id: 'whale-zones',
    name: 'Right Whale Speed Zones',
    icon: '🐋',
    sourceLabel: 'NOAA Fisheries',
    endpoint: 'whale-zones',
    filterable: false,
    updateInterval: 6 * 3600e3,
    fillAlpha: 0.08,
    toRecord: (f, env) => ({
      kindLabel: 'RIGHT WHALE SEASONAL MANAGEMENT AREA',
      title: f.title,
      status: 'regulatory',
      ...src(env),
      fields: [
        [
          'In effect today',
          f.inEffect === true
            ? 'Yes'
            : f.inEffect === false
              ? 'No'
              : 'Check NOAA',
        ],
        ['Season', f.period],
        ['Restriction', f.restriction],
        ['Regulation', f.regulation],
      ],
      note: 'During the season, vessels 65 ft (19.8 m) or longer must travel 10 knots or less in this area (50 CFR 224.105). Dynamic or temporary zones are not shown — check NOAA Fisheries.',
    }),
  },
  {
    id: 'military-areas',
    name: 'Military / USCG Areas',
    icon: '🎖️',
    sourceLabel: 'OpenStreetMap',
    endpoint: 'military-areas',
    filterable: false,
    updateInterval: 6 * 3600e3,
    fillAlpha: 0.06,
    labelLimit: 10,
    toRecord: (f, env) => ({
      kindLabel: 'MILITARY / USCG AREA',
      title: f.title,
      status: 'reference',
      ...src(env),
      link: f.link,
      fields: [
        ['Branch', f.branch],
        ['Operator', f.operator],
      ],
      note: 'Boundary from OpenStreetMap (volunteer-mapped, not authoritative). Not an airspace or navigation chart.',
    }),
  },
  {
    id: 'reported-vessels',
    name: 'Reported Vessels',
    icon: '🧭',
    sourceLabel: 'Ship reports received by Cape May Dispatch',
    endpoint: 'reported-vessels',
    filterable: false, // an estimate at sea is not a town item
    updateInterval: 60000,
    labelLimit: 12,
    toRecord: (f, env) => ({
      kindLabel: 'REPORTED VESSEL — ESTIMATED POSITION',
      title: f.title,
      status: f.status,
      timeLabel: 'Reported',
      observedAt: f.reportedAt,
      source: f.sourceLabel || env.source?.name || null,
      link: f.link,
      fields: [
        ['Reported position', f.positionText],
        [
          'Probability radius',
          f.radiusNm != null ? `${f.radiusNm} nautical miles` : null,
        ],
        ['Report age', f.ageText],
        ['Reported course', f.courseDeg != null ? `${f.courseDeg}°` : null],
        ['Reported speed', f.speedKt != null ? `${f.speedKt} knots` : null],
        [
          'Stated uncertainty',
          f.uncertaintyNm != null ? `${f.uncertaintyNm} nautical miles` : null,
        ],
        ['Source reference', f.sourceRef],
        ['Report text', f.sourceText],
      ],
      note: 'Estimated from a report — not a live position or AIS fix. The marker is the estimated centre; the dashed circle is the probability area, which starts at the report’s own uncertainty and grows as the report ages. A newer report replaces the estimate, and reports age off the map after 48 hours.',
    }),
  },
  {
    id: 'airport-radio',
    name: 'Airport Radio (ATC)',
    icon: '🛫',
    sourceLabel: 'LiveATC KACY · transcribed locally',
    endpoint: 'airport-radio',
    filterable: false,
    updateInterval: 30000,
    labelLimit: 1,
    // Every transmission is at the same tower; the map shows the newest one
    // and the Calls board lists the rest.
    include: (f, index) => index === 0,
    toRecord: (f, env) => atcRecord(f, env),
  },
  {
    id: 'scanner-calls',
    name: 'Police, Fire & EMS Calls',
    icon: '🚨',
    sourceLabel: 'Fire Wire scanner',
    endpoint: 'public-safety-calls',
    updateInterval: 30000,
    labelLimit: 30,
    toRecord: (f, env) => callRecord(f, env),
  },
  {
    id: 'predicted-flooding',
    name: 'Predicted Flooding (estimate)',
    icon: '🌧️',
    sourceLabel: 'NOAA SLR Viewer + NWS forecasts',
    endpoint: 'predicted-flooding',
    filterable: false,
    updateInterval: 600000,
    toRecord: (f, env) => ({
      kindLabel: 'FLOOD ESTIMATE',
      title: f.title,
      status: 'estimated',
      ...src(env),
      fields: [
        [
          'Estimated water level',
          `about ${f.levelFt} ft above normal high tide (MHHW)`,
        ],
        ['Based on', `${f.gauge} gauge — ${f.basis}`],
        ['Gauge category', f.category ? titleCase(f.category) : null],
        ['Forecast peak time', at(f.time)],
      ],
      note: env.note,
    }),
  },
  {
    id: 'community-reports',
    name: 'Community Reports',
    icon: '📣',
    sourceLabel: 'Residents (reviewed, unverified)',
    endpoint: 'reports',
    updateInterval: 300000,
    toRecord: (f, env) => ({
      kindLabel: 'COMMUNITY REPORT',
      title: f.title,
      status: f.status,
      timeLabel: 'Reported',
      observedAt: f.observedAt,
      ...src(env),
      link: f.id ? `/incidents/${encodeURIComponent(f.id)}` : null,
      description: f.text,
      note: 'Shared by a resident and reviewed for publication. Not a confirmed fact unless marked VERIFIED.',
    }),
  },
  {
    id: 'air-quality-sensors',
    name: 'Air Quality Sensors',
    icon: '🌫️',
    sourceLabel: 'Sensor.Community',
    endpoint: 'air-quality-sensors',
    updateInterval: 600000,
    labelLimit: 24,
    toRecord: (f, env) => ({
      kindLabel: 'CITIZEN AIR-QUALITY SENSOR',
      title: f.title,
      status: f.status,
      timeLabel: 'Observed',
      observedAt: f.observedAt,
      ...src(env),
      link: f.link,
      fields: [
        ['PM2.5', f.reading?.pm25 != null ? `${f.reading.pm25} µg/m³` : null],
        ['PM10', f.reading?.pm10 != null ? `${f.reading.pm10} µg/m³` : null],
        [
          'Temperature',
          f.reading?.tempC != null ? `${f.reading.tempC} °C` : null,
        ],
        [
          'Humidity',
          f.reading?.humidityPct != null ? `${f.reading.humidityPct}%` : null,
        ],
        [
          'Pressure',
          f.reading?.pressureHPa != null
            ? `${f.reading.pressureHPa} hPa`
            : null,
        ],
        ['Sensor types', f.sensorTypes?.join(', ')],
      ],
      note: 'Citizen-run low-cost sensors (Sensor.Community open data). Indicative readings, not regulatory monitors — official air quality is the Air Quality layer (AirNow / NJ DEP).',
    }),
  },
  {
    id: 'ebird-notable',
    name: 'Notable Birds',
    icon: '🦅',
    sourceLabel: 'eBird',
    endpoint: 'ebird',
    requiresKeyId: 'ebird',
    updateInterval: 1800000,
    labelLimit: 24,
    toRecord: (f, env) => ({
      kindLabel: 'NOTABLE BIRD SIGHTING',
      title: f.title,
      status: f.status,
      timeLabel: 'Observed',
      observedAt: f.observedAt,
      ...src(env),
      link: f.link,
      fields: [
        ['Species', f.sighting?.sciName],
        ['Location', f.sighting?.locName],
        [
          'Count',
          f.sighting?.howMany != null ? String(f.sighting.howMany) : null,
        ],
      ],
      note: 'Birder-reported sighting via the eBird API. Notable records can be unreviewed — treat as a lead, not a confirmation. Needs a free EBIRD_API_KEY on the server; without one this layer stays empty.',
    }),
  },
];

export function callRecord(f, env) {
  const cleanId = f?.id ? String(f.id).replace(/^call:/i, '') : null;
  return {
    kindLabel: 'POLICE / FIRE / EMS CALL',
    title: f.title,
    subtitle: [f.location, f.municipality].filter(Boolean).join(' · ') || null,
    status: 'transcribed',
    timeLabel: 'Heard',
    observedAt: f.observedAt,
    source: env?.source?.name || 'Fire Wire scanner',
    link: cleanId ? `/incidents/${encodeURIComponent(cleanId)}` : null,
    audioUrl: f.audio,
    description: f.summary,
    fields: [
      ['Priority', f.priority ? titleCase(f.priority) : null],
      ['Units heard', f.units],
    ],
    note: 'Automatically transcribed from public scanner audio. Unconfirmed — not an official dispatch record. Sensitive calls are withheld.',
  };
}

export function atcRecord(f, env) {
  return {
    kindLabel: 'AIRPORT RADIO · ATLANTIC CITY (KACY)',
    title: f.title,
    status: 'transcribed',
    timeLabel: 'Transmitted',
    observedAt: f.observedAt,
    source: env?.source?.name || 'LiveATC KACY (transcribed locally)',
    sourceUrl: env?.source?.url || null,
    transcript: f.transcript,
    transcriptNote: f.transcriptNote,
    audioUrl: f.audio,
    fields: [
      ['Callsigns heard', f.callsigns],
      ['Runway', f.runway],
      ['Facility', f.facility],
      [
        'Emergency flagged',
        f.emergency ? 'Yes (automatic keyword match — unconfirmed)' : null,
      ],
    ],
    note: 'Machine transcript of public air-traffic radio; it may mishear callsigns and numbers.',
  };
}
