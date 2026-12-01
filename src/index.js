function asEntry(row) {
  if (!row) return null;
  const { catalog_no: catalogNo, created_at: createdAt, tags, ...fields } = row;
  return { ...fields, catalogNo, createdAt, tags: JSON.parse(tags || '[]') };
}

function asCategory({ sort_order: sortOrder, ...fields }) {
  return { ...fields, sortOrder };
}

function entryValues(body) {
  if (typeof body?.content !== 'string' || !body.content.trim()) return null;
  const string = value => typeof value === 'string' ? value : '';
  const tags = Array.isArray(body.tags) ? body.tags.filter(tag => typeof tag === 'string') : [];
  return [string(body.category) || 'other', body.content, string(body.source),
    JSON.stringify(tags), string(body.notes)];
}

const json = (value, status = 200) => Response.json(value, {
  status, headers: { 'Cache-Control': 'no-store' }
});
const missing = () => json({ error: 'Not found' }, 404);
const invalid = () => json({ error: 'Invalid request' }, 400);

export default {
  async fetch(request, env) {
    const { pathname, origin } = new URL(request.url);
    if (!pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    const { method } = request;
    const [, , collection, id, extra] = pathname.split('/');
    if (extra !== undefined || !['entries', 'categories'].includes(collection)) return missing();
    if (request.headers.has('Origin') && request.headers.get('Origin') !== origin) {
      return json({ error: 'Forbidden' }, 403);
    }

    let body;
    if (method === 'POST' || method === 'PUT') {
      try {
        body = await request.json();
      } catch {
        return invalid();
      }
    }

    const db = env.DB;
    try {
      if (collection === 'entries') {
        if (method === 'GET' && id === 'random') {
          return json(asEntry(await db.prepare('SELECT * FROM entries ORDER BY random() LIMIT 1').first()));
        }
        if (method === 'GET' && !id) {
          const { results } = await db.prepare('SELECT * FROM entries ORDER BY created_at DESC, id').all();
          return json(results.map(asEntry));
        }
        if (method === 'POST' && !id) {
          const values = entryValues(body);
          if (!values) return invalid();
          const category = await db.prepare('SELECT prefix FROM categories WHERE key = ?').bind(values[0]).first();
          if (!category) return invalid();
          const row = await db.prepare(`
            INSERT INTO entries (id, catalog_no, category, content, source, tags, notes, created_at)
            SELECT ?, ? || '-' || printf('%03d', 1 + COALESCE(MAX(CAST(substr(catalog_no, length(?) + 2) AS INTEGER)), 0)),
              ?, ?, ?, ?, ?, ?
            FROM entries WHERE substr(catalog_no, 1, length(?) + 1) = ? || '-'
            RETURNING *
          `).bind(crypto.randomUUID(), category.prefix, category.prefix, ...values, Date.now(),
            category.prefix, category.prefix).first();
          return json(asEntry(row), 201);
        }
        if (method === 'PUT' && id) {
          const values = entryValues(body);
          if (!values) return invalid();
          const category = await db.prepare('SELECT prefix FROM categories WHERE key = ?').bind(values[0]).first();
          if (!category) return invalid();
          const row = await db.prepare(`
            UPDATE entries SET
              catalog_no = CASE WHEN substr(catalog_no, 1, length(?) + 1) = ? || '-'
                THEN catalog_no ELSE ? || '-' || printf('%03d', (
                  SELECT 1 + COALESCE(MAX(CAST(substr(e.catalog_no, length(?) + 2) AS INTEGER)), 0)
                  FROM entries e WHERE substr(e.catalog_no, 1, length(?) + 1) = ? || '-'
                )) END,
              category = ?, content = ?, source = ?, tags = ?, notes = ?
            WHERE id = ? RETURNING *
          `).bind(category.prefix, category.prefix, category.prefix, category.prefix,
            category.prefix, category.prefix, ...values, id).first();
          return row ? json(asEntry(row)) : missing();
        }
        if (method === 'DELETE' && id) {
          const row = await db.prepare('DELETE FROM entries WHERE id = ? RETURNING id').bind(id).first();
          return row ? json({ ok: true }) : missing();
        }
        return missing();
      }

      if (method === 'GET' && !id) {
        const { results } = await db.prepare('SELECT * FROM categories ORDER BY sort_order, key').all();
        return json(results.map(asCategory));
      }
      if ((method === 'POST' && !id) || (method === 'PUT' && id)) {
        const label = typeof body?.label === 'string' ? body.label.trim() : '';
        const color = body?.color;
        if (!label || typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) return invalid();
        if (method === 'PUT') {
          const row = await db.prepare('UPDATE categories SET label = ?, color = ? WHERE key = ? RETURNING *')
            .bind(label, color, id).first();
          return row ? json(asCategory(row)) : missing();
        }
        const slug = label.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const key = (slug || 'topic') + '-' + crypto.randomUUID().slice(0, 8);
        const prefix = (slug.replace(/-/g, '') || 'topic').slice(0, 3).toUpperCase();
        const row = await db.prepare(`
          INSERT INTO categories (key, label, color, prefix, sort_order)
          SELECT ?, ?, ?, ?, COALESCE(MAX(sort_order), 0) + 1 FROM categories
          RETURNING *
        `).bind(key, label, color, prefix).first();
        return json(asCategory(row), 201);
      }
      return missing();
    } catch (error) {
      console.error('Commonplace Book database request failed', error);
      return json({ error: 'Database request failed' }, 500);
    }
  }
};
