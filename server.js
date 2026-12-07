const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());

const PORT = process.env.PORT || 3000;
const OCM_KEY = process.env.OCM_API_KEY || '';
const GOOGLE_KEY = process.env.GOOGLE_API_KEY || '';

function detectCompanyAndColor(text) {
  const s = (text || '').toLowerCase();
  if (s.includes('tata')) return { company: 'Tata Power', color: '#1d4ed8' };
  if (s.includes('statiq')) return { company: 'Statiq', color: '#059669' };
  if (s.includes('zeon')) return { company: 'Zeon', color: '#7c3aed' };
  if (s.includes('jio')) return { company: 'Jio-bp', color: '#0d9488' };
  if (s.includes('chargezone') || s.includes('charge zone')) return { company: 'ChargeZone', color: '#dc2626' };
  if (s.includes('glida')) return { company: 'GLIDA', color: '#ca8a04' };
  if (s.includes('ather')) return { company: 'Ather Grid', color: '#16a34a' };
  return { company: 'Other EV Network', color: '#ea580c' };
}

// 1. Fetch from OpenChargeMap
async function fetchOpenChargeMap(midLat, midLng, radiusKm) {
  if (!OCM_KEY) return [];
  const url = `https://api.openchargemap.io/v3/poi/?output=json&latitude=${midLat}&longitude=${midLng}&distance=${radiusKm}&distanceunit=KM&maxresults=250&key=${OCM_KEY}`;
  const res = await fetch(url);
  if (!res.ok) return [];
  const data = await res.json();

  return data.map((item) => {
    const addr = item.AddressInfo || {};
    const conns = item.Connections || [];
    const bestConn = conns.sort((a, b) => (b.PowerKW || 0) - (a.PowerKW || 0))[0] || {};
    const rawOp = item.OperatorInfo?.Title || addr.Title || '';
    const { company, color } = detectCompanyAndColor(rawOp);

    return {
      id: `ocm-${item.ID}`,
      company: item.OperatorInfo?.Title || company,
      name: addr.Title || 'EV Charging Station',
      lat: addr.Latitude,
      lng: addr.Longitude,
      type: bestConn.ConnectionType?.Title?.includes('CCS') ? 'CCS2' : (bestConn.ConnectionType?.Title || 'EV Charger'),
      capacityKw: Math.round(bestConn.PowerKW || 30),
      status: item.StatusType?.IsOperational === false ? 'Offline' : 'Operational',
      color
    };
  }).filter((c) => c.lat && c.lng);
}

// 2. Fetch from Google Places API (New) at 3 points along the bounding box
async function fetchGooglePlaces(south, west, north, east) {
  if (!GOOGLE_KEY) return [];
  const samplePoints = [
    { lat: south + (north - south) * 0.2, lng: west + (east - west) * 0.2 },
    { lat: (south + north) / 2, lng: (west + east) / 2 },
    { lat: south + (north - south) * 0.8, lng: west + (east - west) * 0.8 }
  ];

  const results = [];
  for (const pt of samplePoints) {
    const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': GOOGLE_KEY,
        'X-Goog-FieldMask': 'places.id,places.displayName,places.location,places.evChargeOptions'
      },
      body: JSON.stringify({
        textQuery: 'EV charging station',
        maxResultCount: 20,
        locationBias: {
          circle: { center: { latitude: pt.lat, longitude: pt.lng }, radius: 40000 }
        }
      })
    });

    if (!res.ok) continue;
    const json = await res.json();
    for (const p of json.places || []) {
      const name = p.displayName?.text || 'EV Station';
      const { company, color } = detectCompanyAndColor(name);
      const aggs = p.evChargeOptions?.connectorAggregation || [];
      const best = aggs.sort((a, b) => (b.maxChargeRateKw || 0) - (a.maxChargeRateKw || 0))[0] || {};
      const type = String(best.type || '').includes('CCS') ? 'CCS2' :
                   String(best.type || '').includes('TYPE_2') ? 'Type 2' : 'CCS2 / Type 2';

      results.push({
        id: `g-${p.id}`,
        company,
        name,
        lat: p.location?.latitude,
        lng: p.location?.longitude,
        type,
        capacityKw: Math.round(best.maxChargeRateKw || 30),
        color
      });
    }
  }
  return results.filter((c) => c.lat && c.lng);
}

// 3. Combined endpoint called by your phone PWA
app.get('/chargers', async (req, res) => {
  try {
    const bbox = (req.query.bbox || '').split(',').map(Number);
    if (bbox.length !== 4 || bbox.some(Number.isNaN)) {
      return res.status(400).json({ error: 'Invalid bbox parameter' });
    }
    const [south, west, north, east] = bbox;
    const midLat = (south + north) / 2;
    const midLng = (west + east) / 2;
    const approxRadiusKm = Math.max(40, Math.round(Math.hypot(north - south, east - west) * 65));

    const [ocm, google] = await Promise.all([
      fetchOpenChargeMap(midLat, midLng, approxRadiusKm),
      fetchGooglePlaces(south, west, north, east)
    ]);

    // Merge & deduplicate stations that are within ~100 meters of each other
    const merged = [...google, ...ocm];
    const unique = [];
    for (const st of merged) {
      const duplicate = unique.some(
        (u) => Math.abs(u.lat - st.lat) < 0.001 && Math.abs(u.lng - st.lng) < 0.001
      );
      if (!duplicate) unique.push(st);
    }

    res.json(unique);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => console.log(`EV Backend running on port ${PORT}`));