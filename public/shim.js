// Connects the Nourish page to this app's own server: sign-in, storage, AI and downloads.
// It provides the same small interface the page uses (window.claude.use(...)).
(() => {
  const api = async (url, opts = {}) => {
    const r = await fetch(url, Object.assign({ credentials: 'same-origin', headers: { 'content-type': 'application/json' } }, opts));
    let data = null; try { data = await r.json(); } catch (_) {}
    if (!r.ok) { const e = new Error((data && data.error) || 'Request failed'); e.status = r.status; e.code = (data && data.code) || (r.status === 429 ? 'rate_limited' : 'error'); throw e; }
    return data;
  };

  /* ---------- sign-in screen ---------- */
  let me = null, cfg = { signupCode: false, ai: false };
  const css = `
  .auth{position:fixed;inset:0;z-index:80;background:var(--bg,#fff);display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr)}
  .auth .art{background:#1d8a5a;color:#fff;padding:clamp(24px,5vw,64px);display:flex;flex-direction:column;justify-content:center;gap:14px}
  .auth .art h1{color:#fff;font-size:clamp(32px,4.4vw,46px);line-height:1.05;margin:0;max-width:12ch}
  .auth .art p{opacity:.92;font-size:17px;max-width:40ch;margin:0}
  .auth form{padding:clamp(24px,5vw,64px);max-width:520px;width:100%;align-self:center}
  .auth .err{background:#fff4e5;color:#8a4b00;border-radius:12px;padding:10px 14px;margin:10px 0}
  .auth .sw{background:none;border:0;color:#1d8a5a;font-weight:700;padding:0;min-height:44px;cursor:pointer}
  @media(max-width:760px){.auth{grid-template-columns:1fr;overflow:auto}.auth .art{min-height:200px}}`;
  function authScreen() {
    return new Promise(resolve => {
      const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
      const el = document.createElement('div'); el.className = 'auth';
      let signup = true;
      const draw = (err = '') => {
        const keep = {}; el.querySelectorAll('input').forEach(i => { if (i.type !== 'password' || err) keep[i.id] = i.value; });
        el.innerHTML = `<div class="art"><h1>Nourish</h1><p>Healthy, sustainable weight loss with a personal AI meal plan, recipes and grocery lists.</p></div>
        <form novalidate><h2 style="margin:0 0 6px">${signup ? 'Create your account' : 'Welcome back'}</h2>
        <p class="muted" style="margin:0 0 18px">${signup ? 'Your plan and progress are saved to your account.' : 'Sign in to continue your plan.'}</p>
        <div class="fld"><label for="au-email">Email</label><input id="au-email" type="email" autocomplete="email" required></div>
        <div class="fld"><label for="au-pass">Password</label><input id="au-pass" type="password" autocomplete="${signup ? 'new-password' : 'current-password'}" minlength="8" required></div>
        ${signup && cfg.signupCode ? '<div class="fld"><label for="au-code">Invite code</label><input id="au-code" autocomplete="off" required></div>' : ''}
        ${err ? `<div class="err" role="alert"></div>` : ''}
        <button class="pri" style="width:100%;margin-top:6px">${signup ? 'Create account' : 'Sign in'}</button>
        <p style="margin-top:14px">${signup ? 'Already have an account?' : 'New here?'} <button type="button" class="sw">${signup ? 'Sign in' : 'Create an account'}</button></p>
        <p class="tiny">Wellness and meal-planning tool, not medical advice.</p></form>`;
        if (err) el.querySelector('.err').textContent = err;
        for (const id in keep) { const i = el.querySelector('#' + id); if (i) i.value = keep[id]; }
        el.querySelector('.sw').onclick = () => { signup = !signup; draw(); };
        el.querySelector('form').onsubmit = async e => {
          e.preventDefault();
          const btn = el.querySelector('button.pri'); btn.disabled = true;
          const body = { email: el.querySelector('#au-email').value.trim(), password: el.querySelector('#au-pass').value };
          const c = el.querySelector('#au-code'); if (c) body.code = c.value.trim();
          try { me = await api(signup ? '/api/signup' : '/api/login', { method: 'POST', body: JSON.stringify(body) }); el.remove(); resolve(me); }
          catch (err) { draw(err.message); }
        };
        const f = el.querySelector('#au-email'); f && f.focus();
      };
      draw(); document.body.appendChild(el);
    });
  }
  const ready = (async () => {
    try { cfg = await api('/api/config'); } catch (_) {}
    try { me = await api('/api/me'); } catch (_) { await new Promise(r => document.readyState === 'loading' ? addEventListener('DOMContentLoaded', r) : r()); await authScreen(); }
    addSignOut();
    return me;
  })();
  function addSignOut() {
    const go = () => { const foot = document.querySelector('.side .foot'); if (!foot) return setTimeout(go, 300);
      const p = document.createElement('p'); p.style.marginTop = '10px';
      const b = document.createElement('button'); b.className = 'ghost sm'; b.textContent = 'Sign out'; b.title = me ? me.email : '';
      b.onclick = async () => { await api('/api/logout', { method: 'POST' }).catch(() => {}); try { localStorage.removeItem('nourish-v1'); } catch (_) {} location.reload(); };
      p.appendChild(b); foot.appendChild(p); };
    go();
  }

  /* ---------- storage ---------- */
  const db = {
    collection: () => ({
      onSnapshot(cb, onErr) {
        let live = true;
        api('/api/docs').then(rows => { if (live) cb({ docs: rows.map(v => ({ data: () => v })), metadata: { fromCache: false } }); }).catch(e => onErr && onErr(e));
        return () => { live = false; };
      },
    }),
    doc: p => {
      const k = String(p).split('/').pop();
      return {
        set: v => api('/api/docs/' + encodeURIComponent(k), { method: 'PUT', body: JSON.stringify(v) }),
        delete: () => api('/api/docs/' + encodeURIComponent(k), { method: 'DELETE' }),
      };
    },
  };
  const user = { id: async () => (await ready).id };

  /* ---------- AI ---------- */
  const toMsgs = input => typeof input === 'string' ? [{ role: 'user', content: input }] : input.map(m => ({ role: m.role, content: m.content }));
  async function sample(input, opts = {}) {
    const messages = toMsgs(input);
    const tools = (opts.tools || []).map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema || { type: 'object', properties: {} } }));
    let text = '';
    for (let round = 0; round < 6; round++) {
      const r = await api('/api/ai/messages', { method: 'POST', body: JSON.stringify({ messages, tools }) });
      const content = r.content || [];
      text = content.filter(c => c.type === 'text').map(c => c.text).join('\n').trim() || text;
      if (text && opts.onText) opts.onText({ text, delta: text });
      if (r.stop_reason !== 'tool_use') break;
      messages.push({ role: 'assistant', content });
      const results = [];
      for (const c of content.filter(c => c.type === 'tool_use')) {
        const tool = (opts.tools || []).find(t => t.name === c.name);
        try { const out = tool ? await tool.execute(c.input || {}) : { error: 'Unknown tool' }; results.push({ type: 'tool_result', tool_use_id: c.id, content: JSON.stringify(out ?? null) }); }
        catch (e) { results.push({ type: 'tool_result', tool_use_id: c.id, content: String(e.message || e), is_error: true }); }
      }
      messages.push({ role: 'user', content: results });
    }
    return { text, truncated: false };
  }
  sample.json = async prompt => (await api('/api/ai/json', { method: 'POST', body: JSON.stringify({ prompt: typeof prompt === 'string' ? prompt : JSON.stringify(prompt) }) })).value;
  sample.limits = async () => ({ images: false, webSearch: false });

  /* ---------- downloads ---------- */
  const downloads = {
    save: async ({ filename, data }) => {
      const blob = data instanceof Blob ? data : new Blob([data]);
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename;
      document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    },
  };

  window.claude = {
    use: async name => {
      if (name === 'downloads') return downloads;
      await ready;
      if (name === 'db') return db;
      if (name === 'user') return user;
      if (name === 'sample') return cfg.ai ? sample : null;
      return null;
    },
  };
})();
