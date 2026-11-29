// netlify/functions/hubspot-intake.js
//
// Reads and writes deal intake data on HubSpot deals.
// The token lives in a Netlify environment variable, never in the page.
//
// GET  /.netlify/functions/hubspot-intake?dealId=123&properties=office_sf,year_built
//      -> { dealname, properties: { ... } }
//
// POST /.netlify/functions/hubspot-intake
//      body: { dealId, properties: {...}, note: "text" }
//      -> { ok: true, updated: n, noteId }

const HS = 'https://api.hubapi.com';
const TOKEN = process.env.HUBSPOT_TOKEN;

// HubSpot's association type id for Note -> Deal
const NOTE_TO_DEAL = 214;

const json = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

async function hs(path, options = {}) {
  const res = await fetch(HS + path, {
    ...options,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HubSpot ${res.status}: ${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : {};
}

exports.handler = async (event) => {
  if (!TOKEN) return json(500, { error: 'HUBSPOT_TOKEN is not set on this site.' });

  try {
    // ---------- read a deal back into the form ----------
    if (event.httpMethod === 'GET') {
      const { dealId, properties = '' } = event.queryStringParameters || {};
      if (!dealId) return json(400, { error: 'dealId is required' });

      const names = properties.split(',').map((s) => s.trim()).filter(Boolean);
      const qs = ['dealname', ...names].map((n) => `properties=${encodeURIComponent(n)}`).join('&');
      const deal = await hs(`/crm/v3/objects/deals/${encodeURIComponent(dealId)}?${qs}`);

      return json(200, {
        dealname: deal.properties?.dealname || '',
        properties: deal.properties || {},
      });
    }

    // ---------- write the intake onto the deal ----------
    if (event.httpMethod === 'POST') {
      const { dealId, properties = {}, note } = JSON.parse(event.body || '{}');
      if (!dealId) return json(400, { error: 'dealId is required' });

      const clean = {};
      for (const [k, v] of Object.entries(properties)) {
        if (v !== undefined && v !== null && v !== '') clean[k] = v;
      }

      if (Object.keys(clean).length) {
        await hs(`/crm/v3/objects/deals/${encodeURIComponent(dealId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ properties: clean }),
        });
      }

      let noteId = null;
      if (note && note.trim()) {
        const created = await hs('/crm/v3/objects/notes', {
          method: 'POST',
          body: JSON.stringify({
            properties: {
              hs_note_body: note.replace(/\n/g, '<br>'),
              hs_timestamp: new Date().toISOString(),
            },
            associations: [
              {
                to: { id: String(dealId) },
                types: [
                  {
                    associationCategory: 'HUBSPOT_DEFINED',
                    associationTypeId: NOTE_TO_DEAL,
                  },
                ],
              },
            ],
          }),
        });
        noteId = created.id || null;
      }

      return json(200, { ok: true, updated: Object.keys(clean).length, noteId });
    }

    return json(405, { error: 'Method not allowed' });
  } catch (err) {
    return json(502, { error: String(err.message || err) });
  }
};
