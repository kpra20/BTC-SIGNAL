// ===== CORE LOGIC (shared by n8n Code node and GitHub Actions script) =====
// c = closed candles oldest->newest [{t,o,h,l,c}], sd = persistent state object
function analyze(c, sd, CFG) {
  const msgs = [];
  sd.pending = sd.pending || [];
  sd.stats = sd.stats || { tp: 0, sl: 0 };
  const fmt = x => x.toFixed(2);
  const ts = t => new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  const rec = () => 'Record: ' + sd.stats.tp + ' TP / ' + sd.stats.sl + ' SL';

  // 1) look for a new setup (only one active signal at a time)
  function detectAt(j) {
    const N = CFG.N;
    if (j < 2 * N + CFG.ATR_N) return null;
    const last = c[j];
    const w1 = c.slice(j - N, j), w2 = c.slice(j - 2 * N, j - N);
    const hh = Math.max(...w1.map(x => x.h)), ll = Math.min(...w1.map(x => x.l));
    const hh2 = Math.max(...w2.map(x => x.h)), ll2 = Math.min(...w2.map(x => x.l));
    let sum = 0;
    for (let i = j - CFG.ATR_N + 1; i <= j; i++) {
      const pc = c[i - 1].c;
      sum += Math.max(c[i].h - c[i].l, Math.abs(c[i].h - pc), Math.abs(c[i].l - pc));
    }
    const buf = (sum / CFG.ATR_N) * CFG.BUFFER_ATR;
    if (CFG.SIDES !== 'buy' && last.c < ll && hh < hh2) {          // lower high + break of structure down
      const entry = (ll + hh) / 2, sl = hh + buf, risk = sl - entry;
      return { side: 'SELL', entry, sl, tp: entry - CFG.RR * risk, risk, t: last.t };
    }
    if (CFG.SIDES !== 'sell' && last.c > hh && ll > ll2) {         // higher low + break of structure up
      const entry = (ll + hh) / 2, sl = ll - buf, risk = entry - sl;
      return { side: 'BUY', entry, sl, tp: entry + CFG.RR * risk, risk, t: last.t };
    }
    return null;
  }

  if (sd.pending.length === 0) {
    for (const j of [c.length - 2, c.length - 1]) {                // last two closed candles
      const sig = detectAt(j);
      if (!sig) continue;
      const rp = (sig.risk / sig.entry) * 100;
      const key = sig.side + sig.t;
      if (sd.lastKey === key || rp < CFG.MIN_RISK_PCT || rp > CFG.MAX_RISK_PCT) continue;
      sd.lastKey = key;
      sd.pending.push({ side: sig.side, entry: sig.entry, sl: sig.sl, tp: sig.tp, status: 'pending', bars: 0, lastT: sig.t });
      msgs.push(
        (sig.side === 'SELL' ? '🔴 SELL LIMIT' : '🟢 BUY LIMIT') + ' | BTC/USD M5\n' +
        'Entry: ' + fmt(sig.entry) + '\nSL: ' + fmt(sig.sl) + '\nTP: ' + fmt(sig.tp) + ' (RR 1:' + CFG.RR + ')\n' +
        'Risk: ' + fmt(sig.risk) + ' pts (' + rp.toFixed(2) + '%)\n' +
        'Break candle: ' + ts(sig.t) + '\n' +
        'Valid ' + CFG.EXPIRE_BARS + ' candles (~1h). Skip if price runs without filling.\nNot financial advice.'
      );
      break;
    }
  }

  // 2) manage active signal: fill / TP / SL / expiry
  const keep = [];
  for (const p of sd.pending) {
    let done = false;
    const sell = p.side === 'SELL';
    for (const k of c) {
      if (k.t <= p.lastT) continue;
      p.lastT = k.t;
      if (p.status === 'pending') {
        p.bars++;
        const filled = sell ? k.h >= p.entry : k.l <= p.entry;
        const missed = sell ? k.l <= p.tp : k.h >= p.tp;
        if (filled) {
          p.status = 'open';
          msgs.push('✅ ' + p.side + ' FILLED @ ' + fmt(p.entry) + ' (' + ts(k.t) + ')\nSL ' + fmt(p.sl) + ' | TP ' + fmt(p.tp));
        } else if (missed) {
          msgs.push('⏭ ' + p.side + ' signal cancelled: price hit the TP level without filling the entry.');
          done = true; break;
        } else if (p.bars >= CFG.EXPIRE_BARS) {
          msgs.push('⌛ ' + p.side + ' signal expired, entry ' + fmt(p.entry) + ' was not filled.');
          done = true; break;
        } else continue;
      }
      const hitSL = sell ? k.h >= p.sl : k.l <= p.sl;
      const hitTP = sell ? k.l <= p.tp : k.h >= p.tp;
      if (hitSL) { sd.stats.sl++; msgs.push('❌ ' + p.side + ' STOP LOSS @ ' + fmt(p.sl) + ' (' + ts(k.t) + ')\n' + rec()); done = true; break; }
      if (hitTP) { sd.stats.tp++; msgs.push('🎯 ' + p.side + ' TARGET HIT @ ' + fmt(p.tp) + ' (' + ts(k.t) + ')\n' + rec()); done = true; break; }
    }
    if (!done) keep.push(p);
  }
  sd.pending = keep;
  return msgs;
}

const CFG = {
  SIDES: 'both',        // 'both' | 'sell' | 'buy'
  N: 10, RR: 3, ATR_N: 14, BUFFER_ATR: 0.25,
  MIN_RISK_PCT: 0.15, MAX_RISK_PCT: 1.5, EXPIRE_BARS: 12
};

const fs = require('fs');
const STATE = 'state.json';
const { TD_KEY, TG_TOKEN, TG_CHAT } = process.env;

async function main() {
  const sd = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
  const before = JSON.stringify(sd);
  const url = 'https://api.twelvedata.com/time_series?symbol=BTC/USD&interval=5min&outputsize=200&timezone=UTC&apikey=' + TD_KEY;
  const res = await (await fetch(url)).json();
  const out = [];

  if (!res.values || res.values.length < 60) {
    const now = Date.now();
    if (!sd.lastErr || now - sd.lastErr > 6 * 3600 * 1000) {
      sd.lastErr = now;
      out.push('⚠️ BTC signal bot: no data from Twelve Data (' + (res.message || 'unknown error') + ')');
    }
  } else {
    const c = res.values.map(v => ({
      t: Date.parse(v.datetime.replace(' ', 'T') + 'Z'),
      o: +v.open, h: +v.high, l: +v.low, c: +v.close
    })).sort((a, b) => a.t - b.t);
    if (c[c.length - 1].t + 300000 > Date.now()) c.pop();
    out.push(...analyze(c, sd, CFG));
  }

  for (const text of out) {
    const r = await fetch('https://api.telegram.org/bot' + TG_TOKEN + '/sendMessage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TG_CHAT, text })
    });
    if (!r.ok) console.error('Telegram error', r.status, await r.text());
  }
  if (JSON.stringify(sd) !== before) fs.writeFileSync(STATE, JSON.stringify(sd, null, 2));
  console.log('done, messages sent:', out.length);
}
main().catch(e => { console.error(e); process.exit(1); });

        p.bars++;
        const filled = sell ? k.h >= p.entry : k.l <= p.entry;
        const missed = sell ? k.l <= p.tp : k.h >= p.tp;
        if (filled) {
          p.status = 'open';
          msgs.push('✅ ' + p.side + ' FILLED @ ' + fmt(p.entry) + ' (' + ts(k.t) + ')\nSL ' + fmt(p.sl) + ' | TP ' + fmt(p.tp));
        } else if (missed) {
          msgs.push('⏭ ' + p.side + ' signal cancelled: price hit the TP level without filling the entry.');
          done = true; break;
        } else if (p.bars >= CFG.EXPIRE_BARS) {
          msgs.push('⌛ ' + p.side + ' signal expired, entry ' + fmt(p.entry) + ' was not filled.');
          done = true; break;
        } else continue;
      }
      const hitSL = sell ? k.h >= p.sl : k.l <= p.sl;
      const hitTP = sell ? k.l <= p.tp : k.h >= p.tp;
      if (hitSL) { sd.stats.sl++; msgs.push('❌ ' + p.side + ' STOP LOSS @ ' + fmt(p.sl) + ' (' + ts(k.t) + ')\n' + rec()); done = true; break; }
      if (hitTP) { sd.stats.tp++; msgs.push('🎯 ' + p.side + ' TARGET HIT @ ' + fmt(p.tp) + ' (' + ts(k.t) + ')\n' + rec()); done = true; break; }
    }
    if (!done) keep.push(p);
  }
  sd.pending = keep;
  return msgs;
}

const CFG = {
  SIDES: 'both',        // 'both' | 'sell' | 'buy'
  N: 10, RR: 3, ATR_N: 14, BUFFER_ATR: 0.25,
  MIN_RISK_PCT: 0.15, MAX_RISK_PCT: 1.5, EXPIRE_BARS: 12
};

const fs = require('fs');
const STATE = 'state.json';
const { TD_KEY, TG_TOKEN, TG_CHAT } = process.env;

async function main() {
  let sd = {};
if (fs.existsSync(STATE)) {
  const rawState = fs.readFileSync(STATE, 'utf8').trim();
  if (rawState) {
    try {
      sd = JSON.parse(rawState);
    } catch (err) {
      console.log('[WARN] state.json tidak valid, reset ke {}:', err.message);
      sd = {};
    }
  }
}

  if (!res.values || res.values.length < 60) {
  const now = Date.now();
  if (!sd.lastErr || now - sd.lastErr > 6 * 3600 * 1000) {
    sd.lastErr = now;
    out.push('BTC signal bot: no data from Twelve Data (' + (res.message || 'unknown error') + ')');
  }
} else {
  const c = res.values.map(v => ({
  t: Date.parse(v.datetime.replace(' ', ' ') + 'Z'),
  o: +v.open, h: +v.high, l: +v.low, c: +v.close
})).sort((a, b) => a.t - b.t);
  if (c[c.length - 1].t + 300000 > Date.now()) c.pop();
  out.push(...analyze(c, sd, CFG));
}
      t: Date.parse(v.datetime.replace(' ', 'T') + 'Z'),
      o: +v.open, h: +v.high, l: +v.low, c: +v.close
    })).sort((a, b) => a.t - b.t);
    if (c[c.length - 1].t + 300000 > Date.now()) c.pop();
    out.push(...analyze(c, sd, CFG));
  }

  for (const text of out) {
    const r = await fetch('https://api.telegram.org/bot' + TG_TOKEN + '/sendMessage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TG_CHAT, text })
    });
    if (!r.ok) console.error('Telegram error', r.status, await r.text());
  }
  if (JSON.stringify(sd) !== before) fs.writeFileSync(STATE, JSON.stringify(sd, null, 2));
  console.log('done, messages sent:', out.length);
}
main().catch(e => { console.error(e); process.exit(1); });
