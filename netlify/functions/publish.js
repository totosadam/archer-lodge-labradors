const crypto = require('crypto');
const J = (s, o) => ({ statusCode: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(o) });
const MAX = 5 * 1024 * 1024;
const OKPATH = /^[A-Za-z0-9_\-][A-Za-z0-9_\-\/.]*\.(html|xml|txt|webp|png|jpg|jpeg|avif|gif)$/;
const BIN = /\.(webp|png|jpg|jpeg|avif|gif)$/;

function safePath(p) {
  if (typeof p !== 'string' || p.length > 200 || p.includes('..') || p.includes('//') || !OKPATH.test(p)) return false;
  if (/^(netlify|functions|\.git|\.github)/i.test(p) || /^(edit\.html|_redirects|_headers|netlify\.toml)$/i.test(p)) return false;
  return true;
}
function same(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return J(405, { error: 'POST only' });
  const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : (event.body || '');
  if (raw.length > MAX) return J(400, { error: 'Payload too large (max about 5 MB). Publish fewer photos at once.' });
  let b;
  try { b = JSON.parse(raw); } catch (e) { return J(400, { error: 'Bad request body' }); }
  if (!b || typeof b !== 'object' || typeof b.action !== 'string') return J(400, { error: 'Bad request: missing action' });

  const { ADMIN_PASSWORD, GITHUB_TOKEN, GITHUB_REPO } = process.env;
  const branch = process.env.GITHUB_BRANCH || 'main';
  const missing = ['ADMIN_PASSWORD', 'GITHUB_TOKEN', 'GITHUB_REPO'].filter((k) => !process.env[k]);
  if (missing.length) return J(500, { error: 'Missing variable: ' + missing.join(', ') });
  if (!/^[\w.-]+\/[\w.-]+$/.test(GITHUB_REPO)) return J(500, { error: 'GITHUB_REPO must look like owner/name' });
  if (typeof b.password !== 'string' || !same(b.password, ADMIN_PASSWORD)) return J(401, { error: 'Wrong password' });

  const gh = (path, opt = {}) => fetch('https://api.github.com/repos/' + GITHUB_REPO + path, {
    ...opt,
    headers: {
      authorization: 'Bearer ' + GITHUB_TOKEN,
      accept: 'application/vnd.github+json',
      'user-agent': 'site-editor',
      'x-github-api-version': '2022-11-28',
      ...(opt.headers || {})
    }
  });
  const why = async (r) => { try { const j = await r.json(); return r.status + ' ' + (j.message || ''); } catch (e) { return String(r.status); } };
  const enc = (p) => p.split('/').map(encodeURIComponent).join('/');

  try {
    if (b.action === 'check') {
      const r = await gh('/branches/' + encodeURIComponent(branch));
      if (!r.ok) return J(502, { error: 'Could not save: GitHub says ' + (await why(r)) + '. Check GITHUB_TOKEN, GITHUB_REPO and the branch name.' });
      return J(200, { ok: true, repo: GITHUB_REPO, branch });
    }

    if (b.action === 'publish') {
      const files = b.files;
      if (!Array.isArray(files) || !files.length || files.length > 80) return J(400, { error: 'Bad request: files must be a list of 1 to 80 items' });
      for (const f of files) {
        if (!f || !safePath(f.path) || typeof f.content !== 'string') return J(400, { error: 'Bad file entry: ' + (f && f.path) });
        if (f.encoding === 'base64' && !/^[A-Za-z0-9+\/=]*$/.test(f.content)) return J(400, { error: 'Bad base64 for ' + f.path });
        if (BIN.test(f.path) && f.encoding !== 'base64') return J(400, { error: 'Photos must be sent as base64: ' + f.path });
      }
      const msg = String(b.message || 'Edit from site editor').slice(0, 200);
      const done = [];
      for (const f of files) {
        let sha;
        const cur = await gh('/contents/' + enc(f.path) + '?ref=' + encodeURIComponent(branch));
        if (cur.ok) sha = (await cur.json()).sha;
        else if (cur.status !== 404) return J(502, { error: 'Could not save ' + f.path + ': GitHub says ' + (await why(cur)) });
        const content = f.encoding === 'base64' ? f.content : Buffer.from(f.content, 'utf8').toString('base64');
        const put = await gh('/contents/' + enc(f.path), {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: msg, content, branch, ...(sha ? { sha } : {}) })
        });
        if (!put.ok) return J(502, { error: 'Could not save ' + f.path + ': GitHub says ' + (await why(put)), done });
        done.push(f.path);
      }
      return J(200, { ok: true, done });
    }

    if (b.action === 'backups') {
      const r = await gh('/commits?sha=' + encodeURIComponent(branch) + '&per_page=30');
      if (!r.ok) return J(502, { error: 'Could not load backups: GitHub says ' + (await why(r)) });
      const list = (await r.json()).map((c) => ({
        sha: c.sha,
        message: (c.commit.message || '').split('\n')[0],
        date: c.commit.author && c.commit.author.date,
        author: c.commit.author && c.commit.author.name
      }));
      return J(200, { ok: true, commits: list });
    }

    if (b.action === 'restore') {
      if (typeof b.sha !== 'string' || !/^[a-f0-9]{7,40}$/i.test(b.sha) || !safePath(b.path)) return J(400, { error: 'Bad request: sha or path' });
      const r = await gh('/contents/' + enc(b.path) + '?ref=' + b.sha);
      if (r.status === 404) return J(404, { error: 'That page did not exist in this backup.' });
      if (!r.ok) return J(502, { error: 'Could not read backup: GitHub says ' + (await why(r)) });
      const j = await r.json();
      let content = j.content;
      if (!content && j.git_url) {
        const bl = await fetch(j.git_url, { headers: { authorization: 'Bearer ' + GITHUB_TOKEN, accept: 'application/vnd.github+json', 'user-agent': 'site-editor' } });
        if (bl.ok) content = (await bl.json()).content;
      }
      if (!content) return J(502, { error: 'Backup file was empty or too large' });
      const buf = Buffer.from(content.replace(/\n/g, ''), 'base64');
      return BIN.test(b.path) ? J(200, { ok: true, encoding: 'base64', content: buf.toString('base64') }) : J(200, { ok: true, encoding: 'utf8', content: buf.toString('utf8') });
    }

    return J(400, { error: 'Unknown action' });
  } catch (e) {
    return J(502, { error: 'Could not save: ' + (e && e.message ? e.message : 'network error') });
  }
};
