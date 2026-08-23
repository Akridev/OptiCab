// opticab-backend/api/fares.js
// Multi-Provider Fare Matrix Engine (Vercel Serverless Function)
// Uses OneMap Singapore for real road distance & driving time

// ─── Surge Profiles ──────────────────────────────────────────────────────────
// Time slots (Singapore time):
//   peakMorning : 07:00 – 09:00  (all days)
//   peakEvening : 17:00 – 20:00  (all days)
//   offPeak     : everything else
//
// Rain multiplier applied on top when supplyFactor < 0.5 (proxy for rain —
// taxi supply drops sharply when it rains in Singapore).
// TADA and Ryde caps at 1.0 — no surge regardless of time, supply, or rain.
const SURGE_PROFILES = {
  grab: {
    peakMorning: 1.8,
    peakEvening: 2.2,
    offPeak:     1.0,
    cap:         3.0,
  },
  gojek: {
    peakMorning: 1.5,
    peakEvening: 1.8,
    offPeak:     1.0,
    cap:         2.0,
  },
  tada: {
    peakMorning: 1.0,
    peakEvening: 1.0,
    offPeak:     1.0,
    cap:         1.0,
  },
  ryde: {
    peakMorning: 1.0,
    peakEvening: 1.0,
    offPeak:     1.0,
    cap:         1.0,
  },
  cdg: {
    peakMorning: 1.25,
    peakEvening: 1.25,
    offPeak:     1.0,
    cap:         1.5,
  },
};
// ─── Rate Cards ───────────────────────────────────────────────────────────────
// Source: premiertaxi.com.sg/fare-guides/ride-hailing-app-features (early 2025)
// Surge logic is in SURGE_PROFILES above — surgeCapMultiplier removed.
const FARE_CONFIG = {
  grab: {
    baseFare:   3.50,       // GrabCar standard (premiertaxi.com.sg)
    perKmRate:  0.85,       // $0.70–$1.00/km midpoint
    perMinRate: 0.30,       // $0.25–$0.35/min midpoint
    bookingFee: 1.00,       // $0.70–$1.30 midpoint
    minFare:    5.80,       // Effective minimum (Nov 2024 ST)
    baseEta:    3,
  },
  tada: {
    baseFare:   3.00,       // premiertaxi.com.sg
    perKmRate:  0.50,       // premiertaxi.com.sg
    perMinRate: 0.15,       // premiertaxi.com.sg
    bookingFee: 0.50,       // Driver-side platform fee reflected in fare
    minFare:    6.00,
    baseEta:    5,
  },
  gojek: {
    baseFare:   3.50,       // premiertaxi.com.sg
    perKmRate:  0.60,       // premiertaxi.com.sg
    perMinRate: 0.16,       // premiertaxi.com.sg
    bookingFee: 1.45,       // premiertaxi.com.sg
    minFare:    8.50,
    baseEta:    4,
  },
  ryde: {
    baseFare:   3.00,       // Zig standard (premiertaxi.com.sg)
    perKmRate:  0.60,       // Zig standard (premiertaxi.com.sg)
    perMinRate: 0.20,       // Zig standard (premiertaxi.com.sg)
    bookingFee: 1.35,       // premiertaxi.com.sg
    minFare:    9.00,
    baseEta:    6,
  },
  cdg: {
    baseFare:   3.90,       // LTA metered flag-fall (standard taxi, 2025)
    perKmRate:  0.70,       // premiertaxi.com.sg
    perMinRate: 0.22,       // premiertaxi.com.sg
    bookingFee: 1.15,       // Mid-range $1.00–$1.30 (Jan 2026, ST)
    minFare:    7.50,
    baseEta:    3,
  },
};

// ─────────────────────────────────────────────
// OneMap Integration: Auth, Geocode, Route
// ─────────────────────────────────────────────

let cachedToken = null;
let tokenExpiry = 0;

async function getOneMapToken() {
  // Return cached token if still valid
  if (cachedToken && Date.now() < tokenExpiry) return cachedToken;

  const response = await fetch('https://www.onemap.gov.sg/api/auth/post/getToken', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: process.env.ONEMAP_EMAIL,
      password: process.env.ONEMAP_PASSWORD,
    }),
  });
  const data = await response.json();
  cachedToken = data.access_token;
  // Token lasts 3 days, refresh after 2 days
  tokenExpiry = Date.now() + 2 * 24 * 60 * 60 * 1000;
  return cachedToken;
}

async function geocodeLocation(searchQuery, token) {
  const encoded = encodeURIComponent(searchQuery);
  const response = await fetch(
    `https://www.onemap.gov.sg/api/common/elastic/search?searchVal=${encoded}&returnGeom=Y&getAddrDetails=Y&pageNum=1`,
    { headers: { Authorization: token } }
  );
  const data = await response.json();
  if (data.results && data.results.length > 0) {
    return { lat: parseFloat(data.results[0].LATITUDE), lng: parseFloat(data.results[0].LONGITUDE) };
  }
  return null;
}

async function getOneMapRoute(startLat, startLng, endLat, endLng, token) {
  const response = await fetch(
    `https://www.onemap.gov.sg/api/public/routingsvc/route?start=${startLat},${startLng}&end=${endLat},${endLng}&routeType=drive`,
    { headers: { Authorization: token } }
  );
  const data = await response.json();
  if (data.route_summary) {
    return {
      distanceKm: data.route_summary.total_distance / 1000,
      durationMinutes: Math.round(data.route_summary.total_time / 60),
    };
  }
  return null;
}

// ─────────────────────────────────────────────
// Taxi Availability: Real-time supply data from LTA
// Used to adjust surge pricing based on actual supply/demand
// ─────────────────────────────────────────────

async function getTaxiAvailability() {
  const response = await fetch('https://api.data.gov.sg/v1/transport/taxi-availability');
  const data = await response.json();
  if (data.features && data.features.length > 0) {
    const feature = data.features[0];
    return {
      coordinates: feature.geometry?.coordinates || [], // Array of [lng, lat] pairs
      totalCount: feature.properties?.taxi_count || 0,
      timestamp: feature.properties?.timestamp || null,
    };
  }
  return { coordinates: [], totalCount: 0, timestamp: null };
}

function countTaxisNearby(taxiCoordinates, lat, lng, radiusKm = 2.0) {
  // taxiCoordinates are [lng, lat] pairs (GeoJSON format)
  let count = 0;
  for (const coord of taxiCoordinates) {
    const taxiLng = coord[0];
    const taxiLat = coord[1];
    // Quick approximate distance (good enough for Singapore's small area)
    const dLat = (taxiLat - lat) * 111; // ~111km per degree latitude
    const dLng = (taxiLng - lng) * 111 * Math.cos(lat * Math.PI / 180);
    const dist = Math.sqrt(dLat * dLat + dLng * dLng);
    if (dist <= radiusKm) count++;
  }
  return count;
}

// Compute a supply factor from nearby taxi count
// Returns a value between 0.0 (no supply) and 1.5+ (oversupply)
// Baseline: ~15 taxis within 2km is "normal" supply in Singapore
function computeSupplyFactor(nearbyTaxis) {
  const BASELINE = 15;
  if (nearbyTaxis === 0) return 0.3; // Very low supply
  return Math.min(2.0, nearbyTaxis / BASELINE);
}

// ─────────────────────────────────────────────
// Fare Calculation Logic
// ─────────────────────────────────────────────

function parseCoordinates(locationString) {
  if (!locationString || typeof locationString !== 'string') return null;
  const parts = locationString.split(',').map((p) => parseFloat(p.trim()));
  if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
    return { lat: parts[0], lng: parts[1] };
  }
  return null;
}

function getSurgeMultiplier(providerKey, sgHour, supplyFactor = 1.0, isRaining = false) {
  const profile = SURGE_PROFILES[providerKey];

  // ── Step 1: Base surge from time slot ─────────────────────────────────────
  let rawSurge;
  if (sgHour >= 7 && sgHour < 9)        rawSurge = profile.peakMorning;
  else if (sgHour >= 17 && sgHour < 20) rawSurge = profile.peakEvening;
  else                                   rawSurge = profile.offPeak;

  // ── Step 2: Supply factor scales surge ────────────────────────────────────
  //   >= 1.2  oversupply → cut surge effect by 60%
  //   >= 0.8  normal     → cut surge effect by 30%
  //   <  0.8  low supply → keep raw surge as-is
  if (supplyFactor >= 1.2) {
    rawSurge = 1.0 + (rawSurge - 1.0) * 0.4;
  } else if (supplyFactor >= 0.8) {
    rawSurge = 1.0 + (rawSurge - 1.0) * 0.7;
  }

  // ── Step 3: Rain multiplier ────────────────────────────────────────────────
  // Heavy rain near pickup = 1.25x on top of current surge.
  // cap still enforced below, so TADA/Ryde (cap=1.0) are unaffected.
  if (isRaining) {
    rawSurge = rawSurge * 1.25;
  }

  // ── Step 4: Hard cap per provider ─────────────────────────────────────────
  return parseFloat(Math.min(rawSurge, profile.cap).toFixed(3));
}

function computeEta(providerKey, surgeMultiplier, supplyFactor = 1.0, isRaining = false) {
  const config = FARE_CONFIG[providerKey];
  const surgeEtaDiscount = surgeMultiplier > 1.3 ? -1 : 0;
  const fleetNoise = Math.floor(Math.random() * 3) - 1;

  // Supply-based ETA adjustment
  let supplyEtaAdjust = 0;
  if (supplyFactor >= 1.5)      supplyEtaAdjust = -2;
  else if (supplyFactor >= 1.0) supplyEtaAdjust = -1;
  else if (supplyFactor < 0.5)  supplyEtaAdjust = +3;
  else if (supplyFactor < 0.8)  supplyEtaAdjust = +1;

  // Rain adds wait time — fewer drivers, more demand
  const rainEtaAdjust = isRaining ? 3 : 0;

  const totalEta = config.baseEta + surgeEtaDiscount + fleetNoise + supplyEtaAdjust + rainEtaAdjust;
  return Math.max(2, Math.min(20, totalEta));
}

function calculateFare(providerKey, distanceKm, rideDurationMinutes, sgHour, supplyFactor = 1.0, isRaining = false) {
  const config = FARE_CONFIG[providerKey];
  const surge = getSurgeMultiplier(providerKey, sgHour, supplyFactor, isRaining);
  const chargeableKm = Math.max(0, distanceKm - 1.0);
  const distanceCharge = chargeableKm * config.perKmRate;
  const timeCharge = rideDurationMinutes * config.perMinRate;
  const surgedFare = (config.baseFare + distanceCharge + timeCharge) * surge + config.bookingFee;
  const finalFare = Math.max(config.minFare, surgedFare);

  return {
    estimatedFare: parseFloat(finalFare.toFixed(2)),
    baseEtaMinutes: computeEta(providerKey, surge, supplyFactor, isRaining),
    rideDurationMinutes,
    surgeMultiplier: surge,
    isRaining,
    breakdown: {
      baseFare: config.baseFare,
      distanceCharge: parseFloat(distanceCharge.toFixed(2)),
      timeCharge: parseFloat(timeCharge.toFixed(2)),
      bookingFee: config.bookingFee,
      surgeApplied: surge > 1.0,
    },
  };
}

// get closest area to pickup
function getHaversineDistance(lat1, lon1, lat2, lon2) {
    const R = 6371; // Earth's radius in kilometers
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = 
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * 
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c; 
}

async function getSGAreaName(myLat, myLng) {
    try {
        const response = await fetch('https://data.gov.sg');
        if (!response.ok) throw new Error('API request failed');
        
        const payload = await response.json();
        
        // Target the area_metadata array for local towns (ignore region_metadata)
        const townsMetadata = payload.data.area_metadata;
        
        let closestAreaName = "";
        let shortestDistance = Infinity;

        // Loop through all official town coordinates
        townsMetadata.forEach(town => {
            const { latitude, longitude } = town.label_location;
            const distance = getHaversineDistance(myLat, myLng, latitude, longitude);

            // Keep tracking the minimum distance
            if (distance < shortestDistance) {
                shortestDistance = distance;
                closestAreaName = town.name;
            }
        });

        return closestAreaName; // Returns official name (e.g., "Bukit Batok", "Yishun")

    } catch (error) {
        console.error("Error mapping coordinates:", error);
        return null;
    }
}

async function getCurrentWeather() {
  const response = await fetch('https://api.data.gov.sg/v1/environment/2-hour-weather-forecast');
  const data = await response.json();
  if (data.items && data.items.length > 0) {
    return data.items[0].forecasts || []; // Array of { area, forecast }
  }
  return [];
}

async function getIsRaining(forecasts, pickupName) {
  // Check if any forecast area matches or contains the dropoff name, and has rain
  const rainKeywords = /rain|shower|thunder|storm/i;
  const dropoffLower = (typeof dropoffName === 'string' ? dropoffName : '').toLowerCase();

  for (const f of forecasts) {
    const areaLower = f.area.toLowerCase();
    // Check if the area name overlaps with the dropoff (fuzzy match)
    const isNearby = dropoffLower.includes(areaLower) || areaLower.includes(dropoffLower) ||
      dropoffLower.split(' ').some(word => word.length > 3 && areaLower.includes(word));

    if (isNearby && rainKeywords.test(f.forecast)) {
      return true;
    }
  }

  // Also check if it's raining across most of Singapore (widespread rain)
  const rainyAreas = forecasts.filter(f => rainKeywords.test(f.forecast));
  if (rainyAreas.length >= forecasts.length * 0.5) {
    return true; // More than half of Singapore has rain
  }

  return false;
}

// ─────────────────────────────────────────────
// Handler
// ─────────────────────────────────────────────

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body ?? {};
    const { pickupLocation, dropoffLocation, distanceKmOverride, needsLargeVehicle } = body;

    let distanceKm;
    let rideDurationMinutes;
    let pickupCoords = null;

    // Fetch taxi availability immediately — runs in parallel with OneMap routing
    const taxiPromise = getTaxiAvailability().catch(() => ({ coordinates: [], totalCount: 0, timestamp: null }));

    // Try OneMap for real road distance + resolve pickup coords first
    try {
      const token = await getOneMapToken();

      pickupCoords = parseCoordinates(pickupLocation);
      let dropoffCoords = parseCoordinates(dropoffLocation);

      if (!pickupCoords && pickupLocation) {
        pickupCoords = await geocodeLocation(pickupLocation, token);
      }
      if (!dropoffCoords && dropoffLocation) {
        const dropoffStr = typeof dropoffLocation === 'object' ? dropoffLocation.address || JSON.stringify(dropoffLocation) : dropoffLocation;
        dropoffCoords = await geocodeLocation(dropoffStr, token);
      }

      if (pickupCoords && dropoffCoords) {
        const route = await getOneMapRoute(pickupCoords.lat, pickupCoords.lng, dropoffCoords.lat, dropoffCoords.lng, token);
        if (route) {
          distanceKm = route.distanceKm;
          rideDurationMinutes = route.durationMinutes;
        }
      }
    } catch (oneMapError) {
      console.warn('OneMap fallback — using LLM estimate:', oneMapError.message);
    }

    // Fire rain check now that we have pickup coords — runs in parallel with taxiPromise resolution
    const areaPromise = getCurrentWeather().catch(() => []);
    const weatherPromise = getCurrentWeather().catch(() => []);
    const [areaName, weatherForecasts] = await Promise.all([areaPromise, weatherPromise]);

    const rainPromise = pickupCoords
      ? getIsRaining(weatherForecasts, areaName).catch(() => false)
      : Promise.resolve(false);

    // Fallback: use LLM-provided distance if OneMap failed
    if (!distanceKm) {
      distanceKm = distanceKmOverride && typeof distanceKmOverride === 'number' ? distanceKmOverride : 8.5;
    }
    if (!rideDurationMinutes) {
      rideDurationMinutes = Math.max(3, Math.round((distanceKm / 30) * 60));
    }

    distanceKm = Math.max(0.5, Math.min(50, distanceKm));
    rideDurationMinutes = Math.max(3, Math.min(60, rideDurationMinutes));

    const sgHour = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Singapore' })).getHours();

    // Resolve taxi supply + rain in parallel
    const [taxiData, isRaining] = await Promise.all([taxiPromise, rainPromise]);

    let supplyFactor = 1.0;
    let nearbyTaxis = null;

    if (pickupCoords && taxiData.coordinates.length > 0) {
      nearbyTaxis = countTaxisNearby(taxiData.coordinates, pickupCoords.lat, pickupCoords.lng, 2.0);
      supplyFactor = computeSupplyFactor(nearbyTaxis);
    }

    const vehicleMultiplier = needsLargeVehicle ? 1.5 : 1.0;

    const applyVehicleMultiplier = (fareResult) => ({
      ...fareResult,
      estimatedFare: parseFloat((fareResult.estimatedFare * vehicleMultiplier).toFixed(2)),
    });

    const responsePayload = {
      distanceKm: parseFloat(distanceKm.toFixed(2)),
      rideDurationMinutes,
      sgHour,
      isRaining,
      source: distanceKm !== distanceKmOverride ? 'onemap' : 'llm-estimate',
      supplyData: {
        nearbyTaxis,
        totalAvailable: taxiData.totalCount,
        supplyFactor: parseFloat(supplyFactor.toFixed(2)),
        timestamp: taxiData.timestamp,
      },
      grab:  applyVehicleMultiplier(calculateFare('grab',  distanceKm, rideDurationMinutes, sgHour, supplyFactor, isRaining)),
      tada:  applyVehicleMultiplier(calculateFare('tada',  distanceKm, rideDurationMinutes, sgHour, supplyFactor, isRaining)),
      gojek: applyVehicleMultiplier(calculateFare('gojek', distanceKm, rideDurationMinutes, sgHour, supplyFactor, isRaining)),
      ryde:  applyVehicleMultiplier(calculateFare('ryde',  distanceKm, rideDurationMinutes, sgHour, supplyFactor, isRaining)),
      cdg:   applyVehicleMultiplier(calculateFare('cdg',   distanceKm, rideDurationMinutes, sgHour, supplyFactor, isRaining)),
    };

    return res.status(200).json(responsePayload);
  } catch (error) {
    console.error('Fare engine error:', error);
    return res.status(500).json({ error: 'Fare matrix computation failed.', details: error.message });
  }
}
