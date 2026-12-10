// Private persistence gateway. No Supabase secret is exported to Render or the browser.
const base = Deno.env.get('SUPABASE_URL')!;
const key = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}').default
  || Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const bucket = 'vigia-report-photos';
const headers = {apikey: key, Authorization: `Bearer ${key}`};
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: {'Content-Type': 'application/json', 'Cache-Control': 'no-store'},
});
async function db(path: string, method = 'GET', body?: unknown) {
  const response = await fetch(`${base}/rest/v1/${path}`, {
    method, headers: {...headers, 'Content-Type': 'application/json', Prefer: 'return=representation'},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error('Database unavailable');
  return response.status === 204 ? [] : await response.json();
}
async function removePhoto(photo: string) {
  const response = await fetch(`${base}/storage/v1/object/${bucket}`, {
    method: 'DELETE', headers: {...headers, 'Content-Type': 'application/json'},
    body: JSON.stringify({prefixes: [photo]}),
  });
  if (!response.ok) throw new Error('Storage unavailable');
}
async function collectPhotos() {
  const cutoff = encodeURIComponent(new Date(Date.now() - 3600000).toISOString());
  const rows = await db(`vigia_photo_gc?select=photo&created_at=lt.${cutoff}&limit=20`);
  for (const row of rows) {
    // A queued orphan must never remove an object referenced by a live report.
    const live = await db(`vigia_reports?select=id&photo=eq.${row.photo}&limit=1`);
    if (!live.length) await removePhoto(row.photo);
    await db(`vigia_photo_gc?photo=eq.${row.photo}`, 'DELETE');
  }
}
export async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') return json({error: 'Method not allowed'}, 405);
  const token = req.headers.get('X-Vigia-Storage-Token') || '';
  if (token.length < 32 || token.length > 256) return json({error: 'Unauthorized'}, 401);
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    const hash = [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, '0')).join('');
    const auth = await db('vigia_gateway_auth?select=token_hash&id=eq.true&limit=1');
    if (auth[0]?.token_hash !== hash) return json({error: 'Unauthorized'}, 401);
    if (Number(req.headers.get('Content-Length') || 0) > 12000000) return json({error: 'Too large'}, 413);
    const input = await req.json();
    const jobId = String(input.job_id || '');
    const validJob = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(jobId);
    const id = Number(input.id);
    const validId = Number.isSafeInteger(id) && id > 0;
    switch (input.action) {
      case 'worker_claim':
        return json((await db('rpc/vigia_claim_photo_job', 'POST', {}))[0] || null);
      case 'worker_complete': {
        const lease = String(input.lease_id || '');
        if (!validJob || !/^[0-9a-f-]{36}$/.test(lease) || !input.result)
          return json({error: 'Invalid job'}, 400);
        const rows = await db(`vigia_photo_jobs?id=eq.${jobId}&lease_id=eq.${lease}&result=is.null`,
          'PATCH', {result: input.result, image: ''});
        return json(rows.length > 0);
      }
      case 'job_create': {
        if (!validJob || typeof input.image !== 'string' || input.image.length > 11200000)
          return json({error: 'Invalid image'}, 400);
        const worker = (await db('vigia_worker?select=seen_at&id=eq.true'))[0];
        if (!worker || Date.now() - new Date(worker.seen_at).getTime() > 45000)
          return json({error: 'worker_offline'}, 409);
        const pending = await db('vigia_photo_jobs?select=id&result=is.null&limit=16');
        if (pending.length >= 16) return json({error: 'worker_busy'}, 429);
        await db('vigia_photo_jobs', 'POST', {id: jobId, image: input.image});
        return json({id: jobId});
      }
      case 'job_result':
        if (!validJob) return json({error: 'Invalid job'}, 400);
        return json((await db(`vigia_photo_jobs?select=result&id=eq.${jobId}`))[0]?.result || null);
      case 'job_cancel':
        if (!validJob) return json({error: 'Invalid job'}, 400);
        await db(`vigia_photo_jobs?id=eq.${jobId}`, 'DELETE');
        return json({ok: true});
      case 'health':
        await db('vigia_reports?select=id&limit=1');
        return json({ok: true});
      case 'list': {
        const offset = Number(input.offset || 0);
        const since = Number(input.since_id || 0);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(since) || since < 0)
          return json({error: 'Invalid query'}, 400);
        let path = `vigia_reports?select=*&order=id.${input.recent ? 'asc' : 'desc'}&limit=500&offset=${offset}`;
        if (input.recent) {
          const cutoff = new Date(input.cutoff);
          if (!Number.isFinite(cutoff.getTime())) return json({error: 'Invalid date'}, 400);
          path += `&id=gt.${since}&created_at=gte.${encodeURIComponent(cutoff.toISOString())}`;
        }
        return json(await db(path));
      }
      case 'get':
        if (!validId) return json({error: 'Invalid id'}, 400);
        return json((await db(`vigia_reports?select=*&id=eq.${id}`))[0] || null);
      case 'note':
        if (!validId || typeof input.note !== 'string' || input.note.length > 1000)
          return json({error: 'Invalid note'}, 400);
        return json((await db(`vigia_reports?id=eq.${id}`, 'PATCH', {
          note: input.note.trim(), note_updated_at: input.note.trim() ? new Date().toISOString() : null,
        }))[0] || null);
      case 'photo': {
        if (!validId) return json({error: 'Invalid id'}, 400);
        const row = (await db(`vigia_reports?select=photo&id=eq.${id}`))[0];
        if (!row) return json({error: 'Not found'}, 404);
        const photo = await fetch(`${base}/storage/v1/object/${bucket}/${row.photo}`, {headers});
        if (photo.status === 404) return json({error: 'Not found'}, 404);
        if (!photo.ok) throw new Error('Storage unavailable');
        return new Response(photo.body, {headers: {'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store'}});
      }
      case 'add': {
        // Deterministic key makes a retry safe; queue before upload for crash recovery.
        if (!/^[0-9a-f-]{36}\.jpg$/.test(input.photo_key || '') || typeof input.image !== 'string'
            || input.image.length > 11200000) return json({error: 'Invalid photo'}, 400);
        const photo = input.photo_key;
        const found = await db(`vigia_reports?select=*&photo=eq.${photo}`);
        if (found.length) return json(found[0]);
        await db('vigia_photo_gc', 'POST', {photo});
        const data = Uint8Array.from(atob(input.image), c => c.charCodeAt(0));
        if (data[0] !== 255 || data[1] !== 216) return json({error: 'Invalid JPEG'}, 400);
        const uploaded = await fetch(`${base}/storage/v1/object/${bucket}/${photo}`, {
          method: 'POST', headers: {...headers, 'Content-Type': 'image/jpeg', 'x-upsert': 'true'}, body: data,
        });
        if (!uploaded.ok) throw new Error('Storage unavailable');
        const allowed = ['barrio_id','cell_id','lat','lon','label','confidence','severity','predicted_level',
          'result','scenario_extra_rain_mm','scenario_month_rain_mm','source','scores'];
        const fields: Record<string, unknown> = {photo};
        for (const field of allowed) fields[field] = input.fields[field] ?? null;
        const report = (await db('vigia_reports', 'POST', fields))[0];
        await db(`vigia_photo_gc?photo=eq.${photo}`, 'DELETE');
        return json(report);
      }
      case 'delete': {
        if (!validId) return json({error: 'Invalid id'}, 400);
        const removed = await db(`vigia_reports?id=eq.${id}`, 'DELETE');
        try { await collectPhotos(); } catch { /* durable queue retries on next delete/maintenance */ }
        return json(removed.length > 0);
      }
      case 'cleanup':
        await collectPhotos();
        return json({ok: true});
      default: return json({error: 'Unknown action'}, 400);
    }
  } catch {
    // Never return DB errors, secret-bearing URLs or request headers to clients/logs.
    return json({error: 'Persistence unavailable'}, 503);
  }
}
Deno.serve(handler);
