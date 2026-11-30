exports.handler = async (event) => {
 
  // Handle preflight CORS requests
  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 200,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
      },
      body: ''
    };
  }
 
  // Token lives securely in Netlify environment variables only
  const token = process.env.HUBSPOT_TOKEN;
 
  // Debug — remove after testing
  if (!token) {
    return {
      statusCode: 500,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ error: 'HUBSPOT_TOKEN environment variable is not set' })
    };
  }
 
  const dealId = event.queryStringParameters && event.queryStringParameters.dealId;
  const props = event.queryStringParameters && event.queryStringParameters.properties;
  const action = event.queryStringParameters && event.queryStringParameters.action;

  // ── Create a new deal from the intake form ──
  // POST ?action=create   body: { properties }   -> { id, dealname }
  // Runs before the dealId check: a new deal has no id yet.
  if (action === 'create' && event.httpMethod === 'POST') {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Content-Type': 'application/json' };
    const reply = (statusCode, obj) => ({ statusCode, headers: cors, body: JSON.stringify(obj) });
    let input;
    try { input = JSON.parse(event.body || '{}'); } catch (e) { return reply(400, { error: 'Invalid request body' }); }
    const properties = input.properties || {};
    if (!properties.dealname) return reply(400, { error: 'A deal name is required to create a deal.' });
    if (!properties.pipeline || !properties.dealstage) return reply(400, { error: 'A pipeline and an opening stage are required.' });
    try {
      const r = await fetch('https://api.hubapi.com/crm/v3/objects/deals', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ properties })
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.id) return reply(r.status || 500, { error: data.message || 'Could not create the deal in HubSpot' });
      return reply(200, { id: String(data.id), dealname: properties.dealname });
    } catch (err) {
      return reply(500, { error: err.message });
    }
  }

  // ── Candidate properties: search the Property object, attach one to a deal,
  //    create a new one, or list what is already attached.
  //    PROP_TYPE is the Property custom object.
  if (action === 'propsearch' || action === 'propcreate' || action === 'propattach' || action === 'proplist') {
    const PROP_TYPE = '2-224874715';
    const FIELDS = ['property_name', 'street', 'city', 'submarkets',
      'total_rentable_area_gla__sf_', 'owner_landlord', 'main_tenants', 'year_built'];
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Content-Type': 'application/json' };
    const reply = (statusCode, obj) => ({ statusCode, headers: cors, body: JSON.stringify(obj) });
    const auth = { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' };

    // Resolve a paired association label to its type id at run time rather
    // than hard-coding one, so a renamed or re-created label cannot silently
    // attach records under the wrong relationship.
    const resolveLabel = async (wanted) => {
      const r = await fetch(`https://api.hubapi.com/crm/v4/associations/deals/${PROP_TYPE}/labels`, { headers: auth });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.message || `Could not read association labels (HTTP ${r.status})`);
      const want = String(wanted).trim().toLowerCase();
      const hit = (d.results || []).find(x =>
        String(x.label || '').trim().toLowerCase() === want);
      if (!hit) {
        const names = (d.results || []).map(x => x.label).filter(Boolean).join(', ');
        throw new Error(`No "${wanted}" association exists between deals and properties. Available: ${names || 'none'}`);
      }
      return { typeId: hit.typeId, category: hit.category || 'USER_DEFINED', label: hit.label };
    };

    try {
      if (action === 'propsearch') {
        const q = (event.queryStringParameters.q || '').trim();
        if (q.length < 2) return reply(400, { error: 'Type at least two characters to search.' });
        const group = (prop) => ({ filters: [{ propertyName: prop, operator: 'CONTAINS_TOKEN', value: `*${q}*` }] });
        const r = await fetch(`https://api.hubapi.com/crm/v3/objects/${PROP_TYPE}/search`, {
          method: 'POST', headers: auth,
          body: JSON.stringify({
            filterGroups: [group('street'), group('property_name')],
            properties: FIELDS, limit: 25
          })
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) return reply(r.status, { error: d.message || 'Property search failed' });
        return reply(200, {
          total: d.total || 0,
          results: (d.results || []).map(x => Object.assign({ id: x.id }, x.properties))
        });
      }

      if (action === 'proplist') {
        if (!dealId) return reply(400, { error: 'Missing dealId' });
        const r = await fetch(`https://api.hubapi.com/crm/v4/objects/deals/${encodeURIComponent(dealId)}/associations/${PROP_TYPE}?limit=100`, { headers: auth });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) return reply(r.status, { error: d.message || 'Could not read attached properties' });
        const rows = d.results || [];
        if (!rows.length) return reply(200, { results: [] });
        const br = await fetch(`https://api.hubapi.com/crm/v3/objects/${PROP_TYPE}/batch/read`, {
          method: 'POST', headers: auth,
          body: JSON.stringify({ properties: FIELDS, inputs: rows.map(x => ({ id: x.toObjectId })) })
        });
        const bd = await br.json().catch(() => ({}));
        const labelsById = {};
        rows.forEach(x => { labelsById[String(x.toObjectId)] = (x.associationTypes || []).map(t => t.label).filter(Boolean); });
        return reply(200, {
          results: (bd.results || []).map(x =>
            Object.assign({ id: x.id, labels: labelsById[String(x.id)] || [] }, x.properties))
        });
      }

      if (action === 'propcreate') {
        const input = JSON.parse(event.body || '{}');
        const properties = input.properties || {};
        if (!properties.property_name && !properties.street) {
          return reply(400, { error: 'A property needs at least a name or a street address.' });
        }
        const r = await fetch(`https://api.hubapi.com/crm/v3/objects/${PROP_TYPE}`, {
          method: 'POST', headers: auth, body: JSON.stringify({ properties })
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d.id) return reply(r.status || 500, { error: d.message || 'Could not create the property' });
        return reply(200, { id: String(d.id), properties: d.properties || properties });
      }

      if (action === 'propattach') {
        if (!dealId) return reply(400, { error: 'Missing dealId' });
        const input = JSON.parse(event.body || '{}');
        const propertyId = input.propertyId;
        if (!propertyId) return reply(400, { error: 'Missing propertyId' });
        const want = await resolveLabel(input.label || 'Candidate Property');
        const r = await fetch(`https://api.hubapi.com/crm/v4/objects/deals/${encodeURIComponent(dealId)}/associations/${PROP_TYPE}/${encodeURIComponent(propertyId)}`, {
          method: 'PUT', headers: auth,
          body: JSON.stringify([{ associationCategory: want.category, associationTypeId: want.typeId }])
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) return reply(r.status, { error: d.message || 'Could not attach the property to the deal' });
        return reply(200, { attached: true, propertyId: String(propertyId), label: want.label });
      }
    } catch (err) {
      return reply(500, { error: err.message });
    }
  }

  if (!dealId) {
    return {
      statusCode: 400,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ error: 'Missing dealId parameter' })
    };
  }
 
  // ── Save a report to the deal: a note on the timeline with a Word file attached ──
  // POST ?dealId=…&action=report  body: { noteId, noteBody, fileName, fileBase64 }
  if (action === 'report' && event.httpMethod === 'POST') {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Content-Type': 'application/json' };
    const reply = (statusCode, obj) => ({ statusCode, headers: cors, body: JSON.stringify(obj) });
    const auth = { 'Authorization': `Bearer ${token}` };
    const scopeHint = (status) => (status === 401 || status === 403)
      ? 'The HubSpot access token needs more permissions: add the "files" scope and note (engagement) write access to the private app, then update HUBSPOT_TOKEN in Netlify.'
      : '';
    let input;
    try { input = JSON.parse(event.body || '{}'); } catch (e) { return reply(400, { error: 'Invalid request body' }); }
    if (!/^\d+$/.test(String(dealId))) return reply(400, { error: 'Invalid deal ID' });
    if (!input.noteBody) return reply(400, { error: 'Missing report content' });

    try {
      // 1. Upload the Word file (same folder + name each time, so a newer save replaces the older file)
      let fileId = null, fileError = null;
      if (input.fileBase64 && input.fileName) {
        try {
          const safeName = String(input.fileName).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 120);
          const form = new FormData();
          form.append('file', new Blob([Buffer.from(input.fileBase64, 'base64')], { type: 'application/msword' }), safeName);
          form.append('fileName', safeName);
          form.append('folderPath', `/deal-platform-reports/${dealId}`);
          form.append('options', JSON.stringify({ access: 'PRIVATE', overwrite: true }));
          const up = await fetch('https://api.hubapi.com/files/v3/files', { method: 'POST', headers: auth, body: form });
          const upData = await up.json().catch(() => ({}));
          if (up.ok && upData.id) fileId = String(upData.id);
          else fileError = (upData.message || `file upload failed (HTTP ${up.status})`) + (scopeHint(up.status) ? ' ' + scopeHint(up.status) : '');
        } catch (e) { fileError = e.message; }
      }

      // 2. Update the existing note for this report, or create a new one
      const properties = { hs_timestamp: new Date().toISOString(), hs_note_body: String(input.noteBody).slice(0, 65000) };
      if (fileId) properties.hs_attachment_ids = fileId;
      const jsonHeaders = Object.assign({ 'Content-Type': 'application/json' }, auth);
      let noteId = null, updated = false;
      if (input.noteId && /^\d+$/.test(String(input.noteId))) {
        const pr = await fetch(`https://api.hubapi.com/crm/v3/objects/notes/${input.noteId}`, { method: 'PATCH', headers: jsonHeaders, body: JSON.stringify({ properties }) });
        if (pr.ok) { noteId = String(input.noteId); updated = true; }
      }
      if (!noteId) {
        const cr = await fetch('https://api.hubapi.com/crm/v3/objects/notes', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ properties }) });
        const crData = await cr.json().catch(() => ({}));
        if (!cr.ok || !crData.id) return reply(cr.status || 500, { error: crData.message || 'Could not create the note in HubSpot', hint: scopeHint(cr.status), fileId, fileError });
        noteId = String(crData.id);
        const as = await fetch(`https://api.hubapi.com/crm/v4/objects/notes/${noteId}/associations/default/deals/${dealId}`, { method: 'PUT', headers: auth });
        if (!as.ok) {
          const asData = await as.json().catch(() => ({}));
          return reply(as.status, { error: 'The note was created but could not be linked to the deal: ' + (asData.message || `HTTP ${as.status}`), noteId, fileId, fileError });
        }
      }
      return reply(200, { noteId, updated, fileId, fileError });
    } catch (err) {
      return reply(500, { error: err.message });
    }
  }

  let url = `https://api.hubapi.com/crm/v3/objects/deals/${dealId}`;
  if (props) url += `?properties=${props}`;
 
  const isPost = event.httpMethod === 'POST';
 
  const options = {
    method: isPost ? 'PATCH' : 'GET',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    }
  };
 
  if (isPost && event.body) {
    options.body = event.body;
  }
 
  try {
    const res = await fetch(url, options);
    const data = await res.json();
 
    return {
      statusCode: res.status,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(data)
    };
 
  } catch (err) {
    return {
      statusCode: 500,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ error: err.message })
    };
  }
 
};
