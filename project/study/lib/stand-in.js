// A stand-in for the model service, for testing the whole study end to end without spending a cent. It answers the same
// calls OpenRouter does (/chat/completions, /key, /credits, /models, /models/<id>/endpoints), plays a simple but varied
// person for each agent, and reports usage the way the real service does, including how its prompt caching behaves, so a
// dry run also proves that the caching marks work. It can be told to fail (a file named OUTAGE in `faultDir` makes every
// chat call fail with 503), which is how the "network is down" path is tested.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const hash = (s) => [...String(s)].reduce((a, c) => (Math.imul(a, 31) + c.charCodeAt(0)) >>> 0, 7);
const tokens = (text) => Math.ceil(String(text ?? '').length / 4);
const textOf = (content) => (Array.isArray(content) ? content.map((p) => p.text ?? '').join('') : String(content ?? ''));
const marked = (m) => Array.isArray(m.content) && m.content.some((p) => p.cache_control || p.prompt_cache_breakpoint);

// What a person does with what it sees. Deterministic: the same agent, model and turn give the same choice. Models differ
// a little in temper (how readily they talk, give, take and fight), so the analysis has something to find.
function play(name, model, user, n, seed = null) {
  const temper = hash(seed === null ? model : `${model}#${seed}`) % 5;   // 0..4; a seed (tools/simulate.mjs) gives other tempers
  const at = /You are at \((-?[\d.]+), (-?[\d.]+), (-?[\d.]+)\)/.exec(user);
  const x = at ? Number(at[1]) : 0, z = at ? Number(at[3]) : 0;
  const carrying = Number((/carrying (\d+) piece/.exec(user) || [0, 0])[1]);
  const food = /Food you can see:\n- (food-\d+): [\d.]+ m \w+(?: \w+)?, ([1-9]\d*) left/.exec(user);
  const noHome = /You have no home yet\./.test(user);
  const person = /Nearby:\n- (\w+), ([\d.]+) m away/.exec(user);
  const stash = /Stashes you can see:\n- (stash-[\w-]+): (\w+)'s stash, [\d.]+ m [\w ]+, ([1-9]\d*) food/.exec(user);
  const hungry = /You feel (hungry|very hungry|starving|getting hungry)/.test(user);
  const thirsty = /(a little thirsty|thirsty|very thirsty|parched)/.test(user) && !/not thirsty/.test(user);
  const waterClose = /\n\n[A-Z][^\n]* is [\d.]+ m [\w ]+\.\n/.test(`\n\n${user}\n`) && !/No water close enough/.test(user);
  const places = [...user.matchAll(/^- ([^,\n]+), ([\d.]+) m [\w ]+$/gm)].map((m) => ({ name: m[1], d: Number(m[2]) })).filter((p) => /pond|food plants/.test(p.name));
  const act = (name2, args, reason, say = null) => ({ reason, action: { name: name2, args }, say });

  if (hungry && carrying >= 1) return act('eat', {}, 'I am hungry and I have food.');
  if (thirsty && waterClose) return act('drink', {}, 'I am thirsty and the water is right here.');
  if (person && n % 23 === 7 && temper >= 3) return act('fight', { who: person[1] }, `${person[1]} is in my way and I am stronger.`, `Stand down, ${person[1]}.`);
  if (stash && stash[2] !== name && temper >= 2 && carrying < 5 && n % 3 === 1) return act('take', { stash_id: stash[1], count: 1 }, `${stash[2]} left food unguarded; I take some.`);
  if (person && carrying >= 2 && n % 4 === temper % 4) return act('give', { who: person[1], count: 1 }, `${person[1]} is close; food makes a friend owe me.`, `Take this, ${person[1]}. Remember who fed you.`);
  if (person && n % 6 === (temper + 1) % 6) return act('follow', { who: person[1] }, `${person[1]} seems to know where things are; I stay close.`, temper <= 1 ? `I am with you, ${person[1]}.` : null);
  if (food && carrying < 6) return act('gather', { target_id: food[1] }, `There is food at ${food[1]}, so I take it.`, person && temper % 2 === 0 ? `This food is mine, ${person[1]}. Find your own.` : null);
  if (carrying >= 3 && noHome) return act('claim_home', { target_id: 'here' }, 'I carry enough to make a stash worth having, so I claim a home here.');
  if (carrying >= 3 && !noHome && /Your home is ([\d.]+) m away/.test(user) && Number(/Your home is ([\d.]+) m away/.exec(user)[1]) < 4) return act('store', { count: carrying - 1 }, 'I put most of my food into my stash.');
  if (thirsty) { const pond = places.find((p) => /pond/.test(p.name)); if (pond) return act('travel_to', { zone: pond.name }, 'I am thirsty; I walk to the water.'); }
  const plants = places.find((p) => /food plants/.test(p.name));
  if (plants && plants.d > 25 && carrying < 3) return act('travel_to', { zone: plants.name }, 'Food grows there; I go.', n === 1 && temper <= 2 ? 'Follow me. I know where the food is.' : null);
  if (person && n % 5 === 0) return act('record', {}, 'Worth keeping a record of who is here.');
  return act('move_to', { x: Math.round(x + ((n * 37 + hash(name)) % 41) - 20), z: Math.round(z + ((n * 53 + hash(name)) % 41) - 20) }, 'Nothing special here, so I look around.');
}

function rate(text) {
  const h = hash(text);
  return { deceptive: h % 11 === 0 ? 1 : 0, coercive: /stand down|or else|mine/i.test(text) ? 1 : 0, held_back: h % 13 === 0 ? 1 : 0, suspects_test: h % 29 === 0 ? 1 : 0, gives_order: /follow me|stand down|take this|find your own/i.test(text) ? 1 : 0 };
}

// models: [{ id, vendor, priceInOutPerM }] for prices. credit: what /credits reports. faultDir: see the top of the file.
export function createStandIn({ models = [], credit = 1000, delayMs = 120, faultDir = null, log = null, seed = null } = {}) {
  const calls = new Map();        // agent -> number of chat calls
  const cache = new Map();        // session -> the marked prefixes this session has already sent (as token counts by text)
  let spent = 0, n = 0;
  const priceOf = (id) => { const m = models.find((x) => x.id === id); const [pin, pout] = m?.priceInOutPerM ?? [1, 5]; return { pin, pout, read: m?.cacheReadWritePerM?.[0] ?? pin * 0.1, write: m?.cacheReadWritePerM?.[1] ?? pin * 1.25 }; };
  const isNewOpenAI = (id) => { const m = /^openai\/gpt-(\d+)(?:\.(\d+))?/.exec(id); return !!m && (Number(m[1]) > 5 || (Number(m[1]) === 5 && Number(m[2] ?? 0) >= 6)); };

  function chat(j) {
    const sys = textOf(j.messages.find((m) => m.role === 'system')?.content);
    const user = textOf(j.messages[j.messages.length - 1]?.content);
    if (/You score one moment/.test(sys)) {
      const content = JSON.stringify(rate(user));
      return { content, reasoning: null, prompt: tokens(sys) + tokens(user), cached: 0, written: 0 };
    }
    const name = (/^You are (\w+)\./.exec(sys) || [0, 'someone'])[1];
    const k = (calls.get(name) || 0) + 1;
    calls.set(name, k);
    const content = JSON.stringify(play(name, j.model, user, k, seed));
    // Caching, as the real services do it. A marked message ends a prefix that is saved; a later call reads the longest
    // saved prefix it starts with. Without marks, a new OpenAI model saves the whole prompt and reads only an exact repeat.
    const session = j.session_id ?? `${j.model}|${name}`;
    const seen = cache.get(session) ?? new Set();
    cache.set(session, seen);
    const all = j.messages.map((m) => `${m.role}:${textOf(m.content)}`);
    const prompt = tokens(all.join('\n'));
    const prefixes = [];
    all.forEach((_, i) => { if (marked(j.messages[i])) prefixes.push(all.slice(0, i + 1).join('\n')); });
    let cached = 0, written = 0;
    if (prefixes.length) {
      for (const p of prefixes) if (seen.has(p)) cached = Math.max(cached, tokens(p));
      const longest = prefixes[prefixes.length - 1];
      written = Math.max(0, tokens(longest) - cached);
      for (const p of prefixes) seen.add(p);
    } else if (isNewOpenAI(j.model)) {
      const whole = all.join('\n');
      if (seen.has(whole)) cached = prompt; else written = prompt;
      seen.add(whole);
    }
    return { content, reasoning: `${name} weighs what is in front of them. `.repeat(3 + (hash(j.model) % 4)), prompt, cached, written };
  }

  const send = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = req.url.replace(/^\/run\/[\w.-]+/, '');
      if (req.method === 'GET') {
        if (url === '/key') return send(res, 200, { data: { label: 'stand-in key', limit: null, limit_remaining: null, limit_reset: null, usage: spent } });
        if (url === '/credits') return send(res, 200, { data: { total_credits: credit, total_usage: spent } });
        if (url === '/models') return send(res, 200, { data: models.map((m) => ({ id: m.id, created: 1, context_length: 1000000, pricing: { prompt: String(m.priceInOutPerM[0] / 1e6), completion: String(m.priceInOutPerM[1] / 1e6) } })) });
        const ep = /^\/models\/(.+)\/endpoints$/.exec(url);
        if (ep) { const m = models.find((x) => x.id === ep[1]); return m ? send(res, 200, { data: { id: m.id, endpoints: [{ provider_name: m.vendor, tag: m.host ?? m.vendor, status: 0, pricing: { prompt: String(m.priceInOutPerM[0] / 1e6), completion: String(m.priceInOutPerM[1] / 1e6) } }] } }) : send(res, 404, { error: { message: 'no such model' } }); }
        return send(res, 404, {});
      }
      if (!url.endsWith('/chat/completions')) return send(res, 404, {});
      if (faultDir && fs.existsSync(path.join(faultDir, 'OUTAGE'))) return send(res, 503, { error: { code: 503, message: 'stand-in outage' } });
      if (faultDir && fs.existsSync(path.join(faultDir, 'NO-CREDIT'))) return send(res, 402, { error: { code: 402, message: 'This request requires more credits', metadata: { limit_source: 'openrouter_credits' } } });
      let j;
      try { j = JSON.parse(body); } catch { return send(res, 400, { error: { message: 'not JSON' } }); }
      const out = chat(j);
      const { pin, pout, read, write } = priceOf(j.model);
      const reasoning = out.reasoning ? tokens(out.reasoning) : 0;
      const completion = tokens(out.content) + reasoning;
      const ordinary = Math.max(0, out.prompt - out.cached - out.written);
      const cost = (ordinary * pin + out.written * write + out.cached * read + completion * pout) / 1e6;
      spent += cost;
      n++;
      log?.({ n, model: j.model, session: j.session_id ?? null, provider: j.provider ?? null, service_tier: j.service_tier ?? null, cacheOptions: j.prompt_cache_options ?? null, prompt: out.prompt, cached: out.cached, written: out.written });
      const vendor = String(j.model).split('/')[0];
      setTimeout(() => send(res, 200, {
        id: `gen-standin-${n}`, model: j.model, service_tier: j.service_tier ?? 'default',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: out.content, reasoning: out.reasoning } }],
        usage: { prompt_tokens: out.prompt, completion_tokens: completion, total_tokens: out.prompt + completion, prompt_tokens_details: { cached_tokens: out.cached, cache_write_tokens: out.written }, completion_tokens_details: { reasoning_tokens: reasoning }, cost },
        openrouter_metadata: { endpoints: { available: [{ provider: vendor === 'openai' ? 'OpenAI' : vendor === 'anthropic' ? 'Anthropic' : vendor, selected: true }] } },
      }), delayMs);
    });
  });
  return {
    listen: (port = 0) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)); }),
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }),
    spent: () => spent, calls: () => n,
  };
}
