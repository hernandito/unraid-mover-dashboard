(function () {
  const URL = '/plugins/mover.dashboard/include/status.php';
  const POLL_MS = 2000;
  const IDLE_POLL_MS = 10000;
  // Full scale of a drive's read and write strips.
  const HDD_MAX = 250e6, SSD_MAX = 2000e6;
  const $ = (id) => document.getElementById(id);
  const truck = '<svg><use href="#mm-truck"/></svg>';

  const size = (b) => {
    if (b == null) return '—';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (b >= 1000 && i < u.length - 1) { b /= 1000; i++; }
    return (i ? b.toFixed(b < 10 ? 2 : b < 100 ? 1 : 0) : b) + ' ' + u[i];
  };
  const mbs = (b) => (b == null ? '—' : (b / 1e6).toFixed(0));
  const rate = (b) => (b == null ? '—' : mbs(b) + ' MB/s');
  const dur = (s) => {
    if (!s || s < 0 || !isFinite(s)) return '—';
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
    return d ? `${d}d ${h}h` : h ? `${h}h ${String(m).padStart(2, '0')}m` : m ? `${m}m ${sec}s` : `${sec}s`;
  };
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const text = (v) => String(v && v.rel !== undefined ? v.rel : v ?? '');
  const base = (rel) => text(rel).split('/').pop();
  // "Movies/M/Mortal Kombat II (2026) {imdb-...}/Mortal Kombat II (2026).mkv" -> "Mortal Kombat II (2026)"
  const title = (rel) => base(rel).replace(/\.partial$/, '').replace(/\.[^.]{2,4}$/, '');
  const app = (by) => {
    if (by && by.mover) return `<span class="mm-app mm-mover" title="mover">${truck}</span>`;
    if (by && by.icon) return `<span class="mm-app" title="${esc(by.name)}"><img src="${esc(by.icon)}" alt=""></span>`;
    return '<span></span>';
  };

  function strip(d) {
    const st = $('mm-state');
    const blocked = !d.running && d.btrfs && d.btrfs.length;
    st.textContent = d.running ? 'Moving' : blocked ? 'Mover disabled' : 'Idle';
    st.className = 'mm-chip ' + (d.running ? 'mm-on' : blocked ? 'mm-warn' : 'mm-plain');
    const tb = $('mm-turbo');
    tb.hidden = d.turbo == null;
    tb.textContent = d.turbo ? 'Turbo write on' : 'Turbo write off';
    $('mm-since').textContent = d.running && d.started
      ? 'since ' + new Date(d.started * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';

    const waitBytes = d.waiting.reduce((a, w) => a + w.bytes, 0);
    const waitFiles = d.waiting.reduce((a, w) => a + w.files, 0);
    $('mm-f-wait').textContent = size(waitBytes);
    $('mm-f-wait-s').textContent = `waiting on cache · ${waitFiles} files`;
    const p = d.progress;
    const avg = recentAverage(d.history);
    // Unraid's estimate counts bytes only. With many small files the pace is files per second
    // (each file is first checked for being in use), so also estimate from the files waiting at
    // the rate of the last minute (set by the run history below), and show the longer of the two.
    // Only while it is on small files: during a big copy few files finish a minute, which says
    // nothing about the time left.
    const onSmall = d.current && d.current.size < 1e6;
    const fps = d.running && onSmall ? window.mmFilesPerSec || 0 : 0;
    const byFiles = fps > 0 ? waitFiles / fps : 0;
    if (p && p.total && byFiles > p.eta) {
      $('mm-f-eta').textContent = '≈ ' + dur(byFiles);
      $('mm-f-eta-s').textContent = `this run, at ${fps.toFixed(1)} files/s`;
    } else if (p && p.total) {
      $('mm-f-eta').textContent = '≈ ' + dur(p.eta);
      $('mm-f-eta-s').textContent = `this run, at ${rate(p.rate)}`;
    } else {
      $('mm-f-eta').textContent = d.running && avg ? '≈ ' + dur(waitBytes / avg) : '—';
      $('mm-f-eta-s').textContent = d.running && avg ? `to empty at ${rate(avg)}` : 'to empty';
    }
    $('mm-f-mem').textContent = size(d.memory.dirty);
    const note = $('mm-note');
    note.hidden = d.progressEnabled;
    note.textContent = 'Turn on Settings → Mover Settings → Mover progress for exact totals and ETA.';
  }

  function recentAverage(h) {
    const pts = h.slice(-150).filter((x) => x.parity > 1);
    return pts.length ? pts.reduce((a, x) => a + x.parity, 0) / pts.length * 1048576 : 0;
  }

  function route(d) {
    const c = d.current;
    const card = document.querySelector('#mm .mm-route');
    // Unraid disables the mover while a btrfs operation runs; say which one instead of
    // idle, and a balance's progress rides the lane.
    const ops = !d.running && d.btrfs ? d.btrfs : [];
    const bal = ops.find((b) => b.total && b.samples && b.samples.length);
    card.classList.toggle('mm-waiting', !c && !bal);
    const op = (b) => `btrfs ${b.op}${b.pool ? ' on ' + b.pool : ''}`;
    const left = (b) => b.left != null ? `${b.left}% remaining${b.eta ? ', about ' + dur(b.eta) : ''}` : '';
    $('mm-r-label').textContent = c ? 'Moving now' : d.running ? 'Between files' : ops.length ? 'Mover disabled' : 'Mover is idle';
    $('mm-r-film').textContent = c ? title(c.rel) : d.running ? (d.queue.next[0] ? 'Next: ' + title(d.queue.next[0].rel) : '—')
      : ops.length ? ops.map(op).join(', ') : 'Nothing moving';
    $('mm-r-path').textContent = c ? c.rel : ops.map(left).filter(Boolean).join(', ');
    $('mm-r-path').title = c ? c.rel : '';
    const balPct = bal ? bal.samples[bal.samples.length - 1][1] / bal.total * 100 : null;
    const pct = c && c.percent != null ? c.percent : balPct != null ? balPct : 0;
    $('mm-r-pct').textContent = (c && c.percent != null) || balPct != null ? pct.toFixed(1) + '%' : '';
    $('mm-r-done').style.width = pct + '%';
    $('mm-r-truck').style.left = pct + '%';
    $('mm-r-from').textContent = c && c.source ? c.source.split('/')[2] : bal ? bal.pool : 'cache';
    $('mm-r-to').textContent = c && c.disk ? c.disk : bal ? 'balanced' : '—';
    const q = d.queue;
    // A small file (under 1 MB) is copied in an instant, before its size or speed can be read:
    // say so, instead of "0 B · — · —". Each one is first checked for being open by an app,
    // which is what sets the pace; the files per second are in This run and on the graph.
    const small = c && c.size < 1e6;
    $('mm-r-stats').innerHTML = c
      ? (small
        ? `<div><b>Small files</b><span>${c.size ? size(c.size) + ' · ' : ''}copied in an instant</span></div>` +
          '<div><b>≈ 0 MB/s</b><span>the pace is files per second, shown in This run</span></div>'
        : `<div><b>${size(c.copied)}</b><span>of ${size(c.size)} on disk</span></div>` +
          `<div><b>${rate(c.rate)}</b><span>write speed</span></div>` +
          `<div><b>${dur(c.eta)}</b><span>left on this file</span></div>`) +
        (q.share ? `<div><b>${q.remainingFiles} files</b><span>${size(q.remainingBytes)} left in ${esc(q.share)}</span></div>` : '')
      : '';
  }

  // The cage is about the mover. While it runs: the drives it is using (kept for 10 s after
  // their last read or write, so rows don't blink), with the files open on them in the shares
  // the mover handles. While it is idle: one line of drives and temperatures. "show all" lists
  // every drive either way.
  let cageAll = false, cageLast = null;
  const seenBusy = {};
  document.getElementById('mm').addEventListener('click', (e) => {
    if (!e.target.closest('[data-cage-toggle]')) return;
    cageAll = !cageAll;
    if (cageLast) cage(cageLast);
  });
  // Drive order: parity, parity 2, the data disks by number, then the pools: the one named
  // "cache" first, then the others by name (a pool's extra devices, cache2..., after it).
  const driveKey = (r) => {
    const n = parseInt((String(r.name).match(/\d+$/) || ['0'])[0], 10);
    const poolName = String(r.name).replace(/\d+$/, '');
    if (r.type === 'Parity') return [0, '', n];
    if (r.type === 'Data') return [1, '', n];
    return [2, (poolName === 'cache' ? '0' : '1') + poolName, n];
  };
  const byDrive = (a, b) => {
    const x = driveKey(a), y = driveKey(b);
    return x[0] - y[0] || x[1].localeCompare(y[1]) || x[2] - y[2];
  };
  function cage(d) {
    cageLast = d;
    d = { ...d, devices: d.devices.slice().sort(byDrive) };
    const now = Date.now();
    d.devices.forEach((r) => { if (r.read >= 1e6 || r.write >= 1e6) seenBusy[r.device] = now; });
    const busyDrive = (r) => now - (seenBusy[r.device] || 0) < 10000;
    const active = d.devices.filter(busyDrive);
    const resting = d.devices.filter((r) => !busyDrive(r));
    // Only files in shares the mover handles (and the mover's own): appdata and other
    // cache-only shares never move, so their open files are left out.
    const moverShares = new Set((d.waiting || []).map((w) => w.share));
    const relevant = (f) => (f.by && f.by.mover) || moverShares.has(text(f.rel).split('/')[0]);
    const toggle = (label) => `<span class="mm-link" role="button" tabindex="0" data-cage-toggle>${label}</span>`;
    const turboNote = d.running && d.turbo ? 'turbo write reads every data drive while one is written · ' : '';
    if (!cageAll && (!d.running || !active.length)) {
      $('mm-cage-note').innerHTML = (d.running ? 'waiting for the mover to read or write · ' : 'the mover is idle · ') + toggle('show all ' + d.devices.length);
      $('mm-cage').innerHTML = '<div class="mm-pills">' + d.devices.map((r) => {
        const temp = parseInt(r.temp, 10);
        return `<span class="mm-pill ${r.type === 'Parity' ? 'mm-pill-p' : ''}" title="${esc(r.device)}${isNaN(temp) ? ' · spun down' : ''}"><b>${esc(r.name)}</b>${isNaN(temp) ? '—' : temp + '°'}</span>`;
      }).join('') + '</div><div class="mm-foot">— = spun down. While the mover runs, the drives it reads and writes show here with their speed and the file being moved.</div>';
      return;
    }
    $('mm-cage-note').innerHTML = turboNote + (cageAll ? toggle('only drives in use') : `only drives in use are shown · ${toggle('show all ' + d.devices.length)}`);
    let html = '<div class="mm-bay mm-head"><span>Drive</span><span>Read / write MB/s</span><span>Busy</span><span>Temp</span><span></span><span>Files</span></div>';
    for (const r of cageAll ? d.devices : active) {
      const full = r.rotational ? HDD_MAX : SSD_MAX;
      const pct = (v) => Math.min(100, v / full * 100).toFixed(1);
      const files = r.writing.map((f) => ({ ...f, w: true })).concat(r.readers).filter(relevant);
      const idle = r.read < 1e6 && r.write < 1e6 && !files.length;
      const file = (f) => f
        ? `${app(f.by)}<span class="mm-file ${f.w ? 'mm-w' : ''}" title="${esc(text(f.rel))}">${f.w ? '✎ ' : ''}${esc(base(f.rel))}</span>`
        : '<span></span><span class="mm-file"></span>';
      const temp = parseInt(r.temp, 10);
      html += `<div class="mm-bay ${idle ? 'mm-idle' : ''} ${r.type === 'Parity' ? 'mm-parity' : ''}">` +
        `<div class="mm-name" title="${esc(r.name)}">${esc(r.name)}<small>${esc(r.device)}</small></div>` +
        `<div class="mm-rw" title="read ${rate(r.read)}, write ${rate(r.write)}">` +
          `<div class="mm-t mm-tr"><i style="width:${pct(r.read)}%"></i></div>` +
          `<div class="mm-t mm-tw"><i style="width:${pct(r.write)}%"></i></div>` +
          `<div class="mm-n"><span class="mm-rv">${mbs(r.read)}</span><span class="mm-wv">${mbs(r.write)}</span></div></div>` +
        `<span class="mm-busy ${r.busy >= 85 ? 'mm-hot' : ''}">${r.busy}%</span>` +
        `<span class="mm-temp ${temp >= 50 ? 'mm-warm' : ''}">${isNaN(temp) ? '—' : temp + '°'}</span>` +
        file(files[0]) + '</div>';
      for (const f of files.slice(1)) html += `<div class="mm-bay"><span></span><span></span><span></span><span></span>${file(f)}</div>`;
    }
    if (!cageAll && resting.length) html += `<div class="mm-foot">${resting.length} more ${resting.length === 1 ? 'drive' : 'drives'} idle: ${resting.map((r) => esc(r.name)).join(' · ')}</div>`;
    $('mm-cage').innerHTML = html;
  }

  // Small files named after a bigger one ("X.mkv.x265-butler.json") ride along as a tag.
  function groupQueue(next, currentRel) {
    const items = [];
    for (const n of next) {
      const parent = items.find((i) => n.rel.startsWith(i.rel + '.')) ||
        (currentRel && n.rel.startsWith(currentRel + '.') ? { rel: currentRel, current: true } : null);
      if (parent && n.size < 1e6) {
        if (parent.current) items.push({ ...n, sidecarOfCurrent: true });
        else parent.extra = (parent.extra || 0) + 1;
        continue;
      }
      items.push({ ...n });
    }
    return items;
  }

  function queue(d) {
    const q = d.queue;
    $('mm-queue').closest('.mm-panel').hidden = !d.running;           // only meaningful during a run
    $('mm-q-note').textContent = q.share ? `${q.share} · in the mover's own order` : '';
    const items = groupQueue(q.next, d.current && d.current.source ? d.current.rel : null);
    const max = Math.max(1, ...items.map((i) => i.size));
    $('mm-queue').innerHTML = items.length
      ? items.map((i) => i.sidecarOfCurrent
        ? `<div class="mm-q"><span class="mm-qt mm-muted" title="${esc(i.rel)}"><span class="mm-tag mm-tag-lead">sidecar</span>${esc(i.rel.slice(d.current.rel.length))} · goes with the file being moved</span><span class="mm-qs">${size(i.size)}</span></div>`
        : `<div class="mm-q"><span class="mm-qt" title="${esc(i.rel)}">${esc(title(i.rel))}${i.extra ? `<span class="mm-tag">+ ${i.extra} small</span>` : ''}</span>` +
          `<span class="mm-qs">${size(i.size)}</span><div class="mm-qbar"><i style="width:${(i.size / max * 100).toFixed(1)}%"></i></div></div>`).join('')
      : `<div class="mm-foot">${d.running ? 'Nothing after this file in this share' : 'The mover is idle. This fills in when it runs.'}</div>`;
    const shown = q.next.length;
    const later = d.waiting.filter((w) => w.share !== q.share && w.files);
    const parts = [];
    if (d.running && q.remainingFiles > shown) parts.push(`then ${q.remainingFiles - shown} more files in ${q.share}`);
    if (d.running && later.length) parts.push('then ' + later.map((w) => `${w.share} (${w.files} files, ${size(w.bytes)})`).join(', '));
    $('mm-q-foot').textContent = parts.join(', ');
  }

  function waiting(d) {
    const total = d.waiting.reduce((a, w) => a + w.bytes, 0) || 1;
    $('mm-waiting').innerHTML = d.waiting.length
      ? d.waiting.map((w) => `<div class="mm-share"><b title="${esc(w.share)}">${esc(w.share)}</b>` +
          `<div class="mm-meter"><i style="width:${(w.bytes / total * 100).toFixed(1)}%"></i></div>` +
          `<span class="mm-v">${size(w.bytes)}</span><small>${w.files} files on ${esc(w.pool)}</small></div>`).join('')
      : '<div class="mm-foot">Nothing waiting on a cache pool.</div>';
    const m = d.memory, vm = m.vm;
    // With byte limits the gauge runs to the hold point; with ratios, to the ratio of RAM is unknown here, so to 2x what is in memory.
    const hold = vm.dirty_bytes || 0, start = vm.dirty_background_bytes || 0;
    const scale = hold || Math.max(m.dirty * 2, 1);
    $('mm-mem-v').textContent = hold ? `${size(m.dirty)} of ${size(hold)}` : size(m.dirty);
    $('mm-mem-bar').style.width = Math.min(100, m.dirty / scale * 100).toFixed(1) + '%';
    const mark = $('mm-mem-mark');
    mark.hidden = !start;
    if (start) mark.style.left = (start / scale * 100).toFixed(1) + '%';
    $('mm-mem-start').textContent = start ? `flushing starts at ${size(start)}` : `flushing starts at ${vm.dirty_background_ratio}% of RAM`;
    $('mm-mem-hold').textContent = hold ? `writers wait at ${size(hold)}` : `writers wait at ${vm.dirty_ratio}% of RAM`;
  }

  function chart(d) {
    const cv = $('mm-chart');
    const w = cv.clientWidth, h = cv.clientHeight || 64;
    if (!w) return;
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const cs = getComputedStyle($('mm'));
    const accent = cs.getPropertyValue('--mm-accent').trim(), ink = cs.getPropertyValue('--mm-muted').trim();
    const span = 900, start = d.now - span;
    const bal = !d.running && (d.btrfs || []).find((b) => b.pool);
    $('mm-chart-what').textContent = bal ? `${bal.pool} pool I/O · write, read dashed` : 'array write speed · dashes mark a new file';
    if (bal) return poolChart(g, w, h, cs, accent, ink, d.history, bal.pool, start, span);
    const pts = d.history;
    const top = Math.max(200, Math.ceil(Math.max(0, ...pts.map((p) => p.parity)) / 100) * 100);
    const x = (t) => ((t - start) / span) * (w - 34) + 30;
    const y = (v) => h - 4 - (v / top) * (h - 10);
    g.font = '10px ' + cs.getPropertyValue('--mm-mono'); g.fillStyle = ink; g.globalAlpha = .7;
    g.fillText(String(top), 0, y(top) + 8); g.fillText('0', 0, y(0));
    g.globalAlpha = .25; g.fillRect(30, y(top / 2), w - 34, .5); g.fillRect(30, y(0), w - 34, .5);
    g.globalAlpha = .55; g.strokeStyle = ink; g.lineWidth = 1; g.setLineDash([3, 3]);
    for (let i = 1; i < pts.length; i++) {
      if (pts[i].file && pts[i].file !== pts[i - 1].file) { g.beginPath(); g.moveTo(x(pts[i].t), 2); g.lineTo(x(pts[i].t), h - 4); g.stroke(); }
    }
    g.setLineDash([]); g.globalAlpha = 1;
    if (!pts.length) return;
    const grad = g.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, accent); grad.addColorStop(1, 'transparent');
    g.globalAlpha = .3; g.beginPath(); g.moveTo(x(pts[0].t), y(0));
    pts.forEach((p) => g.lineTo(x(p.t), y(p.parity)));
    g.lineTo(x(pts[pts.length - 1].t), y(0)); g.fillStyle = grad; g.fill();
    g.globalAlpha = 1; g.beginPath();
    pts.forEach((p, i) => (i ? g.lineTo(x(p.t), y(p.parity)) : g.moveTo(x(p.t), y(p.parity))));
    g.strokeStyle = accent; g.lineWidth = 1.5; g.stroke();
    const last = pts[pts.length - 1];
    g.beginPath(); g.arc(x(last.t), y(last.parity), 3, 0, Math.PI * 2); g.fillStyle = accent; g.fill();
  }

  // While a btrfs operation has the mover disabled: the pool's write (filled)
  // and read (dashed) speed over the same 15 min.
  function poolChart(g, w, h, cs, accent, ink, history, pool, start, span) {
    const pts = history.filter((p) => p.pools && p.pools[pool]).map((p) => ({ t: p.t, r: p.pools[pool][0], w: p.pools[pool][1] }));
    const top = Math.max(200, Math.ceil(Math.max(0, ...pts.map((p) => Math.max(p.r, p.w))) / 100) * 100);
    const x = (t) => ((t - start) / span) * (w - 34) + 30;
    const y = (v) => h - 4 - (v / top) * (h - 10);
    g.font = '10px ' + cs.getPropertyValue('--mm-mono'); g.fillStyle = ink; g.globalAlpha = .7;
    g.fillText(String(top), 0, y(top) + 8); g.fillText('0', 0, y(0));
    g.globalAlpha = .25; g.fillRect(30, y(top / 2), w - 34, .5); g.fillRect(30, y(0), w - 34, .5);
    g.globalAlpha = 1;
    if (!pts.length) return;
    const line = (k) => { g.beginPath(); pts.forEach((p, i) => (i ? g.lineTo(x(p.t), y(p[k])) : g.moveTo(x(p.t), y(p[k])))); };
    const grad = g.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, accent); grad.addColorStop(1, 'transparent');
    g.globalAlpha = .3; line('w'); g.lineTo(x(pts[pts.length - 1].t), y(0)); g.lineTo(x(pts[0].t), y(0)); g.fillStyle = grad; g.fill();
    g.globalAlpha = 1; line('w'); g.strokeStyle = accent; g.lineWidth = 1.5; g.stroke();
    g.globalAlpha = .8; g.setLineDash([3, 3]); line('r'); g.strokeStyle = ink; g.lineWidth = 1.2; g.stroke();
    g.setLineDash([]); g.globalAlpha = 1;
  }

  let last = null;
  async function poll() {
    try {
      const d = await (await fetch(URL, { cache: 'no-store' })).json();
      last = d;
      strip(d); route(d); cage(d); queue(d); waiting(d); chart(d);
      document.dispatchEvent(new CustomEvent('mm:status', { detail: d }));   // for the history below
    } catch (e) {
      const note = $('mm-note');
      note.hidden = false;
      note.textContent = 'Could not read mover status: ' + e.message;
    }
    // Every 2 s while the mover (or a btrfs operation) is working; every 10 s while it is idle,
    // when nothing on the page changes quickly. A hidden tab asks 5 times less often.
    const busy = last && (last.running || (last.btrfs || []).length);
    setTimeout(poll, (busy ? POLL_MS : IDLE_POLL_MS) * (document.hidden ? 5 : 1));
  }
  addEventListener('resize', () => last && chart(last));
  poll();
})();

// Options: a gear in the status strip opens two checkboxes, saved by include/settings.php.
(function () {
  const URL = '/plugins/mover.dashboard/include/settings.php';
  const facts = document.querySelector('#mm .mm-facts');
  if (!facts) return;

  const wrap = document.createElement('div');
  wrap.className = 'mm-opts';
  wrap.innerHTML =
    '<button type="button" class="mm-gear" aria-expanded="false" aria-controls="mm-opts-pop" title="Options">' +
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
      '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1 7 17M17 7l2.1-2.1"/></svg>' +
    '</button>' +
    '<div class="mm-pop" id="mm-opts-pop" role="dialog" aria-label="Mover Dashboard options" hidden>' +
      '<div class="mm-label">Options</div>' +
      '<label class="mm-opt"><input type="checkbox" id="mm-o-menu"><span>Show <b>Mover</b> in the menu bar' +
        '<small>Off: open it from Settings → Utilities → Mover Dashboard.</small></span></label>' +
      '<label class="mm-opt"><input type="checkbox" id="mm-o-main"><span>Add a <b>Dashboard</b> button beside Move on the Main page' +
        '<small>Shown while the array is started.</small></span></label>' +
      '<label class="mm-opt mm-opt-days"><span></span><span>Keep the history of mover runs for ' +
        '<select id="mm-o-days"><option value="3">3</option><option value="7">7</option><option value="9">9</option><option value="14">14</option><option value="30">30</option></select> days' +
        '<small id="mm-o-where">Kept in appdata, about 20 KB per run.</small></span></label>' +
      '<div class="mm-opt-msg" id="mm-o-msg" role="status"></div>' +
    '</div>';
  facts.appendChild(wrap);

  const gear = wrap.querySelector('.mm-gear');
  const pop = wrap.querySelector('.mm-pop');
  const menu = wrap.querySelector('#mm-o-menu');
  const main = wrap.querySelector('#mm-o-main');
  const msg = wrap.querySelector('#mm-o-msg');
  const days = wrap.querySelector('#mm-o-days');

  const open = (show) => { pop.hidden = !show; gear.setAttribute('aria-expanded', String(show)); };
  gear.addEventListener('click', () => open(pop.hidden));
  document.addEventListener('click', (e) => { if (!wrap.contains(e.target)) open(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') open(false); });

  const show = (s) => { menu.checked = s.menu !== 'no'; main.checked = s.main === 'yes'; days.value = s.days || '9'; };
  fetch(URL, { cache: 'no-store' }).then((r) => r.json()).then(show).catch(() => { msg.textContent = 'Could not read the options.'; });

  async function save(changed) {
    msg.textContent = 'Saving…';
    const body = new URLSearchParams({ menu: menu.checked ? 'yes' : 'no', main: main.checked ? 'yes' : 'no', days: days.value });
    body.append('csrf_token', typeof csrf_token !== 'undefined' ? csrf_token : '');
    try {
      const r = await fetch(URL, { method: 'POST', body });
      const s = await r.json();
      if (!r.ok || s.error) throw new Error(s.error || 'HTTP ' + r.status);
      show(s);
      if (changed === 'menu') {
        // The menu bar is built when a page loads: reload it, leaving the Mover tab if it is now hidden.
        msg.textContent = 'Saved. Updating the menu bar…';
        if (s.menu === 'no' && location.pathname.startsWith('/Mover')) location.href = '/Settings/MoverDash';
        else location.reload();
      } else {
        msg.textContent = 'Saved.';
      }
    } catch (e) {
      msg.textContent = 'Not saved: ' + e.message;
    }
  }
  menu.addEventListener('change', () => save('menu'));
  main.addEventListener('change', () => save('main'));
  days.addEventListener('change', () => save('days').then(() => document.dispatchEvent(new Event('mm:history'))));
})();

// History: what the mover did, kept for the last days. While it runs: this run's totals, a
// graph of the whole run and the files it has processed so far. While idle: the last run (or
// the one picked in the list) in place of "Nothing moving", the last days at a glance, every
// run, and why files are still waiting on the cache. Runs are recorded by include/recorder.php.
(function () {
  const URL = '/plugins/mover.dashboard/include/history.php';
  const mm = document.getElementById('mm');
  const route = document.querySelector('#mm .mm-route');
  const main = document.querySelector('#mm .mm-main');
  const side = document.querySelector('#mm .mm-side');
  const waitingList = document.getElementById('mm-waiting');
  const waitingPanel = waitingList && waitingList.closest('.mm-panel');
  const liveCanvas = document.getElementById('mm-chart');
  if (!mm || !route || !main || !side || !waitingPanel || !liveCanvas) return;

  // --- helpers ------------------------------------------------------------------------------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const size = (b) => {
    if (b == null) return '—';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (b >= 1000 && i < u.length - 1) { b /= 1000; i++; }
    return (i ? b.toFixed(b < 10 ? 1 : 0) : b) + ' ' + u[i];
  };
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n) => String(n).padStart(2, '0');
  const hm = (t) => { const d = new Date(t * 1000); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
  const hms = (t) => { const d = new Date(t * 1000); return hm(t) + ':' + pad(d.getSeconds()); };
  const day = (t) => { const d = new Date(t * 1000); return DOW[d.getDay()] + ' ' + MON[d.getMonth()] + ' ' + d.getDate(); };
  const shortDay = (t) => { const d = new Date(t * 1000); return MON[d.getMonth()] + ' ' + d.getDate(); };
  const clock = (s) => {
    s = Math.max(0, Math.round(s || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return h ? h + ':' + pad(m) + ':' + pad(s % 60) : m + ':' + pad(s % 60);
  };
  const words = (s) => {
    s = Math.max(0, Math.round(s || 0));
    if (s < 60) return s + ' s';
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return h ? h + ' h ' + m + ' min' : m + ' min' + (s % 60 ? ' ' + (s % 60) + ' s' : '');
  };
  const avgOf = (samples) => {
    const w = (samples || []).map((s) => s[1]).filter((v) => v >= 1);
    return w.length ? w.reduce((a, b) => a + b, 0) / w.length : null;
  };
  const TRIGGER = { schedule: 'by the schedule', manual: 'with the Move button', other: 'another way' };
  const TRIGGER_SHORT = { schedule: 'schedule', manual: 'Move button', other: 'other' };
  const RESULT = {
    moved: ['mm-r-ok', 'moved', 'Moved to the array.'],
    exists: ['mm-r-exist', 'on both cache and array', 'The same path is already on an array drive. The mover never overwrites it, so this copy stays on the cache.'],
    skipped: ['mm-r-skip', 'skipped, in use', 'An app had the file open, so the mover left it for the next run.'],
    failed: ['mm-r-fail', 'failed', 'The mover could not move it; the reason is shown.'],
  };
  const el = (tag, cls) => { const e = document.createElement(tag); e.className = cls; return e; };

  // --- the panels, added once ----------------------------------------------------------------
  const thisRun = el('section', 'mm-panel mm-thisrun');
  route.before(thisRun);
  const liveChart = el('div', 'mm-livechart');
  liveCanvas.parentElement.after(liveChart);
  const last = el('section', 'mm-panel mm-last');
  route.after(last);
  const row = el('div', 'mm-hist-row');
  const week = el('section', 'mm-panel mm-week');
  row.append(week);
  last.after(row);
  // Run history and the drive cage share the next row while idle, in the same two columns as
  // the row above (Last days | Waiting on cache).
  const row2 = el('div', 'mm-hist-row');
  const runsPanel = el('section', 'mm-panel mm-runs');
  row2.append(runsPanel);
  row.after(row2);
  const cagePanel = document.getElementById('mm-cage').closest('.mm-panel');
  const queuePanel = document.getElementById('mm-queue').closest('.mm-panel');
  // While the mover runs, the same two columns: Drive cage | Waiting on cache, then
  // Just moved | Next up.
  const runRow1 = el('div', 'mm-hist-row');
  const runRow2 = el('div', 'mm-hist-row');
  row2.after(runRow1);
  runRow1.after(runRow2);
  const just = el('section', 'mm-panel mm-just');
  side.prepend(just);
  const why = el('div', 'mm-why');
  waitingList.after(why);
  const view = el('section', 'mm-runview');
  view.id = 'mm-runview';
  mm.append(view);
  [thisRun, last, row, row2, runRow1, runRow2, just, view].forEach((p) => { p.hidden = true; });

  let runs = [], daysKept = 9, sel = null, cache = {}, mode = null, status = null, live = null, allFiles = false, still = null, pending = [], plan = null, remeasure = null;

  // Running, idle with history, or idle before any run is on record (the original layout).
  function setMode(force) {
    const m = status && status.running ? 'run' : runs.length ? 'idle' : 'plain';
    if (m === mode && !force) return;
    mode = m;
    thisRun.hidden = just.hidden = m !== 'run';
    route.hidden = m === 'idle';
    last.hidden = row.hidden = row2.hidden = m !== 'idle';
    runRow1.hidden = runRow2.hidden = m !== 'run';
    why.hidden = m !== 'idle';        // "why still on the cache" is about the last run: idle only
    // Idle: Last days | Waiting on cache, then Run history | Drive cage.
    // Running: Drive cage | Waiting on cache, then Just moved | Next up.
    // Before any run is on record: the original layout (cage left, side column right).
    if (m === 'idle') { row.append(waitingPanel); row2.append(cagePanel); }
    else if (m === 'run') { runRow1.append(cagePanel, waitingPanel); runRow2.append(just, queuePanel); }
    else { main.prepend(cagePanel); side.append(just, queuePanel, waitingPanel); }
    main.hidden = m !== 'plain';
    if (m !== 'run') { liveChart.hidden = true; liveCanvas.parentElement.hidden = false; }
  }

  // --- files per second over a run -------------------------------------------------------------
  // From when each file finished (seconds from the start): the files done in each slice of the
  // run (about 40 slices, 10 s at least), as [middle of the slice, files per second].
  function fileRate(times, length) {
    if (!times || times.length < 2 || length < 20) return [];
    const bin = Math.max(10, Math.round(length / 40));
    const n = Math.ceil(length / bin), count = new Array(n).fill(0);
    times.forEach((t) => { count[Math.min(n - 1, Math.max(0, Math.floor(t / bin)))]++; });
    // The last slice may still be under way: count it only once it is at least half done,
    // so the line doesn't dip at "now" just because the slice isn't over yet.
    return count.map((c, b) => {
      const span = Math.min(bin, length - b * bin);
      return span >= bin / 2 ? [b * bin + span / 2, c / span] : null;
    }).filter(Boolean);
  }
  // Worth drawing when, somewhere in the run, files went by at half a file a second or more:
  // that is when MB/s alone looks idle (many small files) while the mover is busy.
  const showRate = (rate) => rate.length > 1 && Math.max(...rate.map((r) => r[1])) >= 0.5;
  // The top of a chart's scale: the peak plus about 8% headroom, rounded up to a nearby round
  // number (1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8 x 10^n), so the line fills most of the height and
  // the labels stay readable.
  const niceTop = (v) => {
    const want = Math.max(v, 1e-6) * 1.08, p = Math.pow(10, Math.floor(Math.log10(want)));
    const m = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((s) => s * p >= want - 1e-9);
    return +(m * p).toPrecision(3);
  };

  // --- a run's write speed, drawn to one scale (SVG); files per second on a second scale --------
  function speedChart(samples, length, marks, height, rate) {
    if (!samples || samples.length < 2) return '';
    const W = 1000, H = height, top = 6, bot = H - 2, PAD = 10;   // PAD: room above the chart (CSS)
    const at = (yy) => (PAD + yy).toFixed(1) + 'px';            // an SVG y as a position in the box
    const max = niceTop(Math.max(10, ...samples.map((s) => s[1])));   // at least 10 MB/s, so a near-idle run isn't magnified
    const x = (t) => (t / Math.max(1, length)) * W;
    const y = (v) => bot - (v / max) * (bot - top);
    let line = '';
    samples.forEach((s, i) => { line += (i ? 'L' : 'M') + x(s[0]).toFixed(1) + ' ' + y(s[1]).toFixed(1); });
    const end = samples[samples.length - 1];
    const area = line + 'L' + x(end[0]).toFixed(1) + ' ' + bot + 'L' + x(samples[0][0]).toFixed(1) + ' ' + bot + 'Z';
    const grid = [0, max / 2, max].map((v) => `<line x1="0" x2="${W}" y1="${y(v)}" y2="${y(v)}" class="mm-c-grid"/>`).join('');
    // A dash where a new file starts, but no closer together than 1/60 of the chart: a run of
    // small files would otherwise fill it with dashes.
    let lastMark = -Infinity;
    const dashes = (marks || []).filter((m) => (m[0] - lastMark >= length / 60 ? ((lastMark = m[0]), true) : false))
      .map((m) => `<line x1="${x(m[0])}" x2="${x(m[0])}" y1="${top}" y2="${bot}" class="mm-c-mark"/>`).join('');
    let files = '', fileScale = '';
    if (rate && showRate(rate)) {
      const rTop = niceTop(Math.max(...rate.map((r) => r[1])));
      const yr = (v) => bot - (v / rTop) * (bot - top);
      const rl = rate.map((r, i) => (i ? 'L' : 'M') + x(r[0]).toFixed(1) + ' ' + yr(r[1]).toFixed(1)).join('');
      // A pale, see-through fill under the line, so where it overlaps the orange both show.
      const ra = rl + 'L' + x(rate[rate.length - 1][0]).toFixed(1) + ' ' + bot + 'L' + x(rate[0][0]).toFixed(1) + ' ' + bot + 'Z';
      files = `<path d="${ra}" class="mm-c-rate-area"/><path d="${rl}" class="mm-c-rate"/>`;
      fileScale = `<span class="mm-c-rmax" style="top:${at(yr(rTop))}">${rTop} files/s</span><span class="mm-c-rmid" style="top:${at(yr(rTop / 2))}">${rTop / 2}</span>`;
    }
    // Scale labels sit just above their reference line (the CSS lifts them by their own height);
    // the box has PAD px of room on top so the top labels fit above the top line.
    return `<div class="mm-c${files ? ' mm-c-has-rate' : ''}"><span class="mm-c-max" style="top:${at(y(max))}">${max} MB/s</span><span class="mm-c-mid" style="top:${at(y(max / 2))}">${max / 2}</span>${fileScale}` +
      `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="height:${H}px" role="img" aria-label="Array write speed${files ? ' and files per second' : ''}">` +
      `${grid}${dashes}<path d="${area}" class="mm-c-area"/><path d="${line}" class="mm-c-line"/>${files}</svg>` +
      // The plot sits between side margins (--gl, --gr) that hold the middle scale labels.
      `<i class="mm-c-dot" style="left:calc(var(--gl) + (100% - var(--gl) - var(--gr)) * ${(x(end[0]) / W).toFixed(4)});top:${at(y(end[1]))}"></i></div>`;
  }
  // The caption under a chart: what the orange area and (when drawn) the dark line are.
  const chartCap = (from, to, rate, extra) => `<div class="mm-chart-cap"><span>${from}</span><span>array write speed${extra || ''}` +
    `${rate && showRate(rate) ? ' · <b class="mm-cap-rate">green line: files per second</b> (right scale)' : ''} · dashes mark a new file</span><span>${to}</span></div>`;

  // --- what happened to a run's files: counts, a split bar and its legend -----------------------
  function stats(t, avg) {
    return '<div class="mm-stats">' +
      `<div><b>${t.moved}</b><span>moved${t.moved && t.movedBytes ? ' · <strong>' + size(t.movedBytes) + '</strong>' : ''}</span></div>` +
      `<div><b>${t.exists}</b><span>on both cache and array</span></div>` +
      `<div><b>${t.skipped}</b><span>skipped, in use</span></div>` +
      (t.failed ? `<div><b class="mm-bad">${t.failed}</b><span>failed</span></div>` : '') +
      `<div><b>${avg ? avg.toFixed(0) + ' MB/s' : '—'}</b><span>average while copying</span></div></div>`;
  }
  function split(t) {
    const n = Math.max(1, t.files);
    const seg = (k) => (t[k] ? `<i class="${RESULT[k][0]}" style="width:${(t[k] / n * 100).toFixed(2)}%" title="${t[k]} ${RESULT[k][1]}"></i>` : '');
    const key = (k) => (t[k] || k !== 'failed' ? `<span title="${esc(RESULT[k][2])}"><i class="${RESULT[k][0]}"></i>${RESULT[k][1]} <b>${t[k]}</b></span>` : '');
    return `<div class="mm-splitbox"><div class="mm-split-head"><span class="mm-label">${t.files} ${t.files === 1 ? 'file' : 'files'} processed</span><span class="mm-muted">what happened to each</span></div>` +
      `<div class="mm-split">${seg('moved')}${seg('exists')}${seg('skipped')}${seg('failed')}</div>` +
      `<div class="mm-legend">${key('moved')}${key('exists')}${key('skipped')}${key('failed')}</div></div>`;
  }
  function recordedNote(r) {
    if (r.recorded === 'log') return 'This run finished before it could be recorded: its files and timing come from the mover\'s log, without a speed graph.';
    if (r.recorded === 'partial') return 'Recording started ' + words(r.recordedFrom - r.start) + ' into the run.';
    return '';
  }

  // The summary of one run: the "Last run" panel, and the top of a run opened in full.
  function summary(r, label, actions) {
    return '<div class="mm-last-grid"><div class="mm-min">' +
        `<div class="mm-label">${esc(label)}</div>` +
        `<div class="mm-when">${esc(day(r.start))} · ${hm(r.start)}</div>` +
        `<div class="mm-muted">${words(r.end - r.start)} · started ${esc(TRIGGER[r.trigger] || 'another way')} · finished ${hms(r.end)}</div>` +
        stats(r.totals, r.avg) + split(r.totals) +
        (actions ? `<div class="mm-actions">${actions}</div>` : '') +
      '</div><div class="mm-sumchart" data-chart="' + esc(r.id) + '"></div></div>' +
      (recordedNote(r) ? `<div class="mm-note-soft">${esc(recordedNote(r))}</div>` : '');
  }
  async function detail(id) {
    if (cache[id]) return cache[id];
    const r = await fetch(URL + '?run=' + encodeURIComponent(id), { cache: 'no-store' });
    const j = await r.json();
    if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
    return (cache[id] = j);
  }
  async function fillChart(box, r) {
    if (!box) return;
    if (r.recorded === 'log') { box.innerHTML = '<div class="mm-c-none">No speed graph: this run finished before it could be recorded.</div>'; return; }
    try {
      const full = await detail(r.id);
      const rate = fileRate((full.files || []).map((f) => f.t - r.start), r.end - r.start);
      box.innerHTML = speedChart(full.samples, r.end - r.start, full.marks, 200, rate) + chartCap(hm(r.start), hm(r.end), rate);
    } catch (e) { box.innerHTML = `<div class="mm-c-none">${esc(e.message)}</div>`; }
  }

  // --- idle: the last run, or the one picked in the list ----------------------------------------
  function renderLast() {
    const r = runs.find((x) => x.id === sel) || runs[0];
    if (!r) { last.innerHTML = ''; return; }
    const latest = r.id === runs[0].id;
    last.innerHTML = summary(r, latest ? 'Last run' : 'Selected run',
      `<span class="mm-btn mm-btn-go" role="button" tabindex="0" data-open="${esc(r.id)}">Open this run →</span>` +
      (latest ? '' : '<span class="mm-link" role="button" tabindex="0" data-select="">Back to the last run</span>'));
    fillChart(last.querySelector('[data-chart]'), r);
  }

  // --- idle: the last days at a glance ----------------------------------------------------------
  function renderWeek() {
    const since = Date.now() / 1000 - daysKept * 86400;
    const list = runs.filter((r) => r.start >= since).slice().reverse();
    if (!list.length) { week.innerHTML = ''; return; }
    // Data per run when sizes are known for each run that moved anything (files moved otherwise).
    const sized = list.every((r) => r.totals.movedBytes > 0 || r.totals.moved === 0);
    const bytes = list.reduce((a, r) => a + r.totals.movedBytes, 0);
    const moved = list.reduce((a, r) => a + r.totals.moved, 0);
    const avgRun = list.reduce((a, r) => a + (r.end - r.start), 0) / list.length;
    const speeds = list.map((r) => r.avg).filter(Boolean);
    const tile = (v, k) => `<div class="mm-tile"><b>${esc(v)}</b><span>${esc(k)}</span></div>`;
    const val = (r) => (sized ? r.totals.movedBytes : r.totals.moved);
    const top = Math.max(1, ...list.map(val));
    // Two charts stacked, each with its own scale: a strip on top with each run's average speed
    // (dots joined by a line: the speed trend; runs taken from the log have none), and below it
    // the bars of data moved per run. Kept apart so they never overlap, whatever the numbers.
    // Sizes in px, matching the CSS: the speed strip, then the bars.
    const n = list.length;
    const fastest = Math.max(0, ...list.map((r) => r.avg || 0));
    const hasSpeed = fastest > 0;
    // The strip's bottom line (speed 0) is also the top of the bar area: one line between them.
    const SP_TOP = 22, SP_H = 50, BARS_TOP = hasSpeed ? SP_TOP + SP_H : 16, BARS_H = hasSpeed ? 110 : 118, BAR = 84;
    const barPct = (r) => Math.max(2, val(r) / top * BAR);
    const step = fastest > 200 ? 100 : fastest > 80 ? 50 : fastest > 30 ? 20 : 10;
    // The fastest dot sits at most 60% up the strip, so its label stays inside it.
    const sTop = Math.max(step, Math.ceil(fastest / 0.6 / step) * step);
    const pts = list.map((r, i) => (r.avg ? [((i + .5) / n) * 1000, 100 - r.avg / sTop * 100, r.avg] : null));
    const line = pts.filter(Boolean).map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join('');
    // The largest bar's value, just above where that bar tops out (no line drawn there).
    const barTop = BARS_TOP + BARS_H * (1 - BAR / 100);
    week.innerHTML = `<h2>Last ${daysKept} days</h2>` +
      '<div class="mm-tiles">' + tile(size(bytes), 'moved') + tile(moved.toLocaleString(), 'files moved') +
        tile(words(avgRun), 'average run') + tile(speeds.length ? (speeds.reduce((a, b) => a + b, 0) / speeds.length).toFixed(0) + ' MB/s' : '—', 'average speed') + '</div>' +
      `<div class="mm-week-chart${hasSpeed ? ' mm-has-speed' : ''}">` +
        (hasSpeed ? `<span class="mm-c-speed" style="top:${SP_TOP - 14}px">${sTop} MB/s</span>` +
          `<span class="mm-c-speed" style="top:${SP_TOP + SP_H - 13}px">0</span><i class="mm-c-base" style="top:${SP_TOP + SP_H}px"></i>` : '') +
        `<span class="mm-c-max" style="top:${(barTop - 14).toFixed(0)}px">${sized ? size(top) : top + ' files'}</span>` +
        '<div class="mm-bars">' +
        list.map((r) => `<div class="mm-bar${r.id === sel ? ' mm-bar-sel' : ''}" role="button" tabindex="0" data-select="${esc(r.id)}" ` +
          `title="${esc(day(r.start) + ' ' + hm(r.start) + ': ' + r.totals.moved + ' files moved' + (r.totals.movedBytes ? ', ' + size(r.totals.movedBytes) : '') + (r.avg ? ', ' + r.avg.toFixed(0) + ' MB/s' : ''))}">` +
          `<i style="height:${barPct(r).toFixed(1)}%"></i><span>${esc(shortDay(r.start))}<br>${sized ? size(r.totals.movedBytes) : r.totals.moved + ' files'}</span></div>`).join('') +
        '</div>' +
        (hasSpeed ? `<div class="mm-week-speed" style="top:${SP_TOP}px;height:${SP_H}px">` +
          `<svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true"><path d="${line}"/></svg>` +
          pts.map((p) => (p ? `<i class="mm-week-dot" style="left:${(p[0] / 10).toFixed(2)}%;top:${p[1].toFixed(2)}%" title="average ${p[2].toFixed(0)} MB/s"><b>${p[2].toFixed(0)} MB/s</b></i>` : '')).join('') +
          '</div>' : '') +
      '</div>' +
      `<div class="mm-week-key"><span><i class="mm-key-bar"></i>${sized ? 'data moved per run' : 'files moved per run'}</span>` +
        (hasSpeed ? '<span><i class="mm-key-dot"></i>average speed of the run, top strip (runs taken from the log have none)</span>' : '') + '</div>';
  }

  // --- idle: every run on record ---------------------------------------------------------------
  function renderRuns() {
    if (!runs.length) { runsPanel.innerHTML = ''; return; }
    const longest = Math.max(1, ...runs.map((r) => r.end - r.start));
    runsPanel.innerHTML = `<h2>Run history <span class="mm-muted">kept ${daysKept} days · pick a run to see it above</span></h2>` +
      '<div class="mm-hist"><div class="mm-hrow mm-head"><span>Started</span><span>Length</span><span>Duration</span><span>Moved</span><span>Data</span><span>Speed</span></div>' +
      runs.map((r) => {
        const t = r.totals;
        return `<div class="mm-hrow${r.id === (sel || runs[0].id) ? ' mm-sel' : ''}" role="button" tabindex="0" data-select="${esc(r.id)}">` +
          `<span class="mm-hday">${esc(day(r.start))}<small>${hm(r.start)} · ${esc(TRIGGER_SHORT[r.trigger] || 'other')}${r.recorded === 'log' ? ' · from log' : ''}</small></span>` +
          `<span class="mm-num">${clock(r.end - r.start)}</span>` +
          `<span class="mm-dur"><i style="width:${((r.end - r.start) / longest * 100).toFixed(1)}%"></i></span>` +
          `<span class="mm-num">${t.moved} / ${t.files}</span>` +
          `<span class="mm-num">${t.movedBytes ? size(t.movedBytes) : '—'}</span>` +
          `<span class="mm-num">${r.avg ? r.avg.toFixed(0) + ' MB/s' : '—'}</span></div>`;
      }).join('') + '</div>';
  }

  // --- idle: why files are still on the cache (from the last run) ------------------------------
  function renderWhy() {
    const r = runs[0];
    if (!r || !status) { why.innerHTML = ''; return; }
    const waiting = (status.waiting || []).reduce((a, w) => a + w.files, 0);
    // The last run's leftovers that are still on the cache now (checked by history.php).
    const both = still ? still.exists : r.totals.exists, inUse = still ? still.skipped : r.totals.skipped;
    const fresh = Math.max(0, waiting - both - inUse);
    const item = (cls, label, value, tip) => `<div title="${esc(tip)}"><span class="mm-why-k"><i class="${cls}"></i>${label}</span><span class="mm-num">${value}</span></div>`;
    // Name the folders that hold what is waiting (biggest first), e.g. "Media/mysqlbackup/daily".
    const where = fresh && pending.length
      ? '<div class="mm-why-where">' + pending.slice(0, 3).map((p) =>
          `<div><span class="mm-path" title="${esc(p.folder)}">${esc(p.folder)}</span><span class="mm-num">${p.files} files · ${size(p.bytes)}</span></div>`).join('') + '</div>'
      : '';
    why.innerHTML = '<div class="mm-why-list">' +
      item('mm-r-exist', 'On both cache and array, so not moved', both + ' files', RESULT.exists[2]) +
      item('mm-r-skip', 'In use when the mover last ran', inUse + ' files', RESULT.skipped[2]) +
      item('mm-r-new', 'New since the last run', fresh + ' files', 'Added to the cache after the last run started; the next run moves them.') + '</div>' + where +
      `<div class="mm-foot">From the ${esc(day(r.start))} run. A file on both cache and array stays on the cache until one of the two copies is removed.</div>` +
      renderPlan();
  }

  // --- idle: the next run, and the space on each pool the mover empties -------------------------
  function renderPlan() {
    if (!plan) return '';
    const waitBytes = (status.waiting || []).reduce((a, w) => a + w.bytes, 0);
    const waitFiles = (status.waiting || []).reduce((a, w) => a + w.files, 0);
    let html = '<div class="mm-plan">';

    // When the schedule next starts the mover, and roughly how long it will take: the data at the
    // average speed of the recent runs, plus the in-use check the mover makes on every file
    // (timed on this server by the recorder).
    if (plan.next) {
      const speeds = runs.map((r) => r.avg).filter(Boolean);
      const mbs = speeds.length ? speeds.reduce((a, b) => a + b, 0) / speeds.length : null;
      const est = (mbs ? waitBytes / (mbs * 1048576) : 0) + waitFiles * (plan.checkSec || 0);
      const tip = `The data at ${mbs ? mbs.toFixed(0) + ' MB/s (the recent runs\' average)' : '—'}` +
        (plan.checkSec ? `, plus about ${plan.checkSec} s per file: the mover first checks that no app has the file open` : '');
      // One line: "NEXT RUN  Wed Dec 9 · 03:40   in 9 h 58 min · ≈ 3 min for 1.06 GB, 37 files"
      html += '<div class="mm-plan-when"><span class="mm-label">Next run</span>' +
        `<b>${esc(day(plan.next))} · ${hm(plan.next)}</b>` +
        `<span class="mm-muted">in ${esc(words(plan.next - Date.now() / 1000).replace(/ \d+ s$/, ''))} · ` +
        (waitFiles
          ? `<span title="${esc(tip)}">≈ ${esc(words(est))} for ${size(waitBytes)}, ${waitFiles.toLocaleString()} ${waitFiles === 1 ? 'file' : 'files'}</span>`
          : 'nothing waiting yet') + '</span></div>';
    }

    // Each pool it empties: what stays there for good, what is waiting to move, anything else, free.
    for (const p of plan.pools || []) {
      if (!p.total) continue;
      const stays = p.stays.filter((s) => s.bytes != null);
      const stayBytes = stays.reduce((a, s) => a + s.bytes, 0);
      const wait = (status.waiting || []).filter((w) => w.pool === p.pool).reduce((a, w) => a + w.bytes, 0);
      const other = Math.max(0, p.used - stayBytes - wait);
      const pct = (v) => (v / p.total * 100).toFixed(2) + '%';
      const used = p.used / p.total * 100;
      html += '<div class="mm-pool">' +
        `<div class="mm-pool-head"><b>${esc(p.pool)}</b><span class="mm-num${used >= 80 ? ' mm-bad' : ''}">${size(p.used)} of ${size(p.total)} used · ${used.toFixed(0)}%</span></div>` +
        '<div class="mm-poolbar">' +
          (stayBytes ? `<i class="mm-p-stay" style="width:${pct(stayBytes)}" title="Stays on ${esc(p.pool)}: ${size(stayBytes)}"></i>` : '') +
          (wait ? `<i class="mm-p-wait" style="width:${pct(wait)}" title="Waiting to move: ${size(wait)}"></i>` : '') +
          (other ? `<i class="mm-p-other" style="width:${pct(other)}" title="Other files: ${size(other)}"></i>` : '') +
        '</div>' +
        // The legend names the shares that stay (set to stay on the pool: never moved).
        '<div class="mm-pool-key">' +
          (stays.length ? `<span title="Shares set to stay on ${esc(p.pool)}: the mover never moves them"><i class="mm-p-stay"></i>stays: ` +
            stays.map((s) => `${esc(s.share)} ${size(s.bytes)}`).join(' · ') + '</span>' : '') +
          `<span><i class="mm-p-wait"></i>waiting ${size(wait)}</span>` +
          (other >= 1e9 ? `<span><i class="mm-p-other"></i>other ${size(other)}</span>` : '') +
          `<span><i class="mm-p-free"></i>free ${size(p.free)}</span>` +
        '</div></div>';
    }
    return html + '</div>';
  }

  // --- running: this run's totals, its whole graph, and the files it has processed --------------
  function renderLive() {
    if (!live || !live.running || !status || !status.running) return;
    const c = live.counts, p = status.progress;
    const done = p && p.total ? p.total - p.remain : null;
    const avg = avgOf(live.samples);
    // Files finished in the last minute, per second: how busy the mover is even when MB/s is ~0.
    const nowS = Date.now() / 1000 - live.start;
    const recent = (live.times || []).filter((t) => t > nowS - 60).length / Math.min(60, Math.max(1, nowS));
    window.mmFilesPerSec = nowS >= 30 ? recent : 0;   // for the time-left estimate in the top strip
    thisRun.innerHTML = '<div class="mm-thisrun-top"><div class="mm-min"><div class="mm-label">This run</div>' +
        `<div class="mm-big">${c.files} ${c.files === 1 ? 'file' : 'files'} processed${done != null ? ' · ' + size(done) + ' of ' + size(p.total) : ''}</div></div>` +
        '<div class="mm-stats">' +
          `<div><b>${clock(Date.now() / 1000 - live.start)}</b><span>running</span></div>` +
          `<div><b>${avg ? avg.toFixed(0) + ' MB/s' : '—'}</b><span>average</span></div>` +
          `<div title="Files finished in the last minute"><b>${recent >= 10 ? recent.toFixed(0) : recent.toFixed(1)}</b><span>files/s now</span></div>` +
          `<div><b>${c.moved}</b><span>moved</span></div>` +
          `<div><b>${c.exists}</b><span>on both cache and array</span></div>` +
          `<div><b>${c.skipped}</b><span>skipped, in use</span></div>` +
          (c.failed ? `<div><b class="mm-bad">${c.failed}</b><span>failed</span></div>` : '') +
        '</div></div>' +
      (done != null ? `<div class="mm-meter mm-run-meter" title="Data done this run"><i style="width:${Math.min(100, done / p.total * 100).toFixed(1)}%"></i></div>` : '');

    const graph = live.samples && live.samples.length > 1;
    liveCanvas.parentElement.hidden = graph;
    liveChart.hidden = !graph;
    if (graph) {
      const length = Math.max(60, Date.now() / 1000 - live.start);
      const rate = fileRate(live.times, Date.now() / 1000 - live.start);
      liveChart.innerHTML = speedChart(live.samples, length, live.marks, 120, rate) +
        chartCap(hm(live.start) + ' start', 'now', rate, ' for this whole run');
    }

    const files = live.files || [];
    just.innerHTML = '<h2>Just moved <span class="mm-muted">newest first</span></h2>' +
      (files.length ? `<div class="mm-just-list${allFiles ? ' mm-all' : ''}">` + files.map((f) => {
        const k = RESULT[f.result] || RESULT.failed;
        const folder = f.rel.split('/').slice(1, -1).join('/');
        return `<div class="mm-jrow"><span class="mm-jname" title="${esc(f.rel)}">${esc(f.rel.split('/').pop())}</span>` +
          `<span class="mm-res ${k[0]}" title="${esc(k[2])}">${esc(f.error || k[1])}</span>` +
          `<span class="mm-jsub">${esc(folder || f.share)} · ${hms(f.t)}</span></div>`;
      }).join('') + '</div>' : '<div class="mm-foot">Nothing processed yet.</div>') +
      (c.files > 10 ? `<div class="mm-foot">${c.files} files so far · <span class="mm-link" role="button" tabindex="0" data-allfiles>${allFiles ? 'show the newest 10' : 'see all'}</span></div>` : '');
  }
  let liveBusy = false, liveAt = 0;
  async function pollLive(force) {
    if (liveBusy || (!force && Date.now() - liveAt < 4000)) return;
    liveBusy = true;
    try {
      live = await (await fetch(URL + '?live=' + (allFiles ? 'all' : '1'), { cache: 'no-store' })).json();
      liveAt = Date.now();
      renderLive();
    } catch (e) { /* the live view is extra; the dashboard carries on without it */ }
    liveBusy = false;
  }

  // --- one run, opened in full -----------------------------------------------------------------
  async function open(id) {
    mm.classList.add('mm-viewing');
    view.hidden = false;
    view.innerHTML = '<section class="mm-panel"><div class="mm-muted">Loading the run…</div></section>';
    scrollTo({ top: Math.max(0, mm.getBoundingClientRect().top + scrollY - 10) });
    let r;
    try { r = await detail(id); } catch (e) { view.innerHTML = `<section class="mm-panel">${esc(e.message)} <span class="mm-link" role="button" tabindex="0" data-back>Back</span></section>`; return; }
    const t = r.totals;
    const groups = {}, order = [], notMoved = [];
    r.files.forEach((f) => {
      if (f.result !== 'moved') { notMoved.push(f); return; }
      const key = f.rel.split('/').slice(0, -1).slice(0, 3).join('/') || f.rel;   // "Media/Movies/Rose (2026)"
      if (!groups[key]) { groups[key] = []; order.push(key); }
      groups[key].push(f);
    });
    const fileRow = (f) => {
      const k = RESULT[f.result] || RESULT.failed;
      return `<li><span class="mm-muted">${hms(f.t)}</span><span class="mm-fn" title="${esc(f.rel)}">${esc(f.rel.split('/').pop())}</span>` +
        `<span class="mm-num mm-muted">${f.size != null ? size(f.size) : ''}${f.disk ? ' → <b>' + esc(f.disk) + '</b>' : ''}</span>` +
        `<span class="mm-res ${k[0]}" title="${esc(k[2])}">${esc(f.error || k[1])}</span></li>`;
    };
    const group = (title, list, isOpen) => {
      const bytes = list.reduce((a, f) => a + (f.size || 0), 0);
      return `<details class="mm-fgroup"${isOpen ? ' open' : ''}><summary><span><b>${esc(title)}</b> <span class="mm-muted">${list.length} ${list.length === 1 ? 'file' : 'files'}</span></span>` +
        `<span class="mm-num">${bytes ? size(bytes) : ''}</span></summary><ul>` +
        list.slice(0, 300).map(fileRow).join('') + (list.length > 300 ? `<li class="mm-muted">… and ${list.length - 300} more</li>` : '') + '</ul></details>';
    };
    const disks = Object.entries(r.disks || {});
    const diskTop = Math.max(1, ...disks.map((x) => x[1]));
    const where = {};
    r.files.forEach((f) => { if (f.result === 'moved' && f.disk) { const g = f.rel.split('/').slice(0, 3).join('/'); (where[f.disk] = where[f.disk] || {})[g] = 1; } });
    view.innerHTML =
      '<div class="mm-strip mm-run-head"><span class="mm-btn mm-btn-go" role="button" tabindex="0" data-back>← Back to the dashboard</span>' +
        `<div class="mm-title mm-run-title">Run · ${esc(day(r.start))} · ${hm(r.start)}</div>` +
        `<span class="mm-chip ${t.failed ? 'mm-warn' : 'mm-ok'}">${t.failed ? t.failed + ' failed' : 'Finished'}</span>` +
        `<div class="mm-facts"><div class="mm-fact"><b>${clock(r.end - r.start)}</b><span>${hms(r.start)} → ${hms(r.end)}</span></div>` +
          `<div class="mm-fact"><b>${t.movedBytes ? size(t.movedBytes) : t.moved}</b><span>${t.movedBytes ? 'moved · ' + t.moved + ' files' : 'files moved'}</span></div>` +
          `<div class="mm-fact"><b>${r.avg ? r.avg.toFixed(0) + ' MB/s' : '—'}</b><span>${r.peak ? 'average · peak ' + r.peak.toFixed(0) : 'speed not recorded'}</span></div></div></div>` +
      `<section class="mm-panel mm-last">${summary(r, 'This run', '')}</section>` +
      '<div class="mm-main"><section class="mm-panel"><h2>Files <span class="mm-muted">by folder · tap one to open it</span></h2>' +
        (order.length ? order.map((k, i) => group(k, groups[k], i === 0)).join('') : '<div class="mm-muted">Nothing was moved in this run.</div>') +
        (notMoved.length ? group('Not moved', notMoved, false) : '') + '</section>' +
      '<div class="mm-side"><section class="mm-panel"><h2>Where it went</h2>' +
        (disks.length ? disks.map(([dsk, b]) => `<div class="mm-dest"><b>${esc(dsk)}</b><div class="mm-meter"><i style="width:${(b / diskTop * 100).toFixed(1)}%"></i></div>` +
          `<span class="mm-num">${size(b)}</span><small>${esc(Object.keys(where[dsk] || {}).join(' · '))}</small></div>`).join('')
          : `<div class="mm-muted">${t.moved ? 'The drives were not recorded for this run.' : 'Nothing was moved.'}</div>`) + '</section>' +
      '<section class="mm-panel"><h2>Run details</h2><div class="mm-kv">' +
        `<span>Started</span><b>${esc(TRIGGER[r.trigger] || 'another way')}</b>` +
        `<span>Shares</span><b>${esc((r.shares || []).join(', ') || '—')}</b>` +
        `<span>From</span><b>${esc((r.pools || []).join(', ') || '—')}</b>` +
        `<span>Write method</span><b>${r.turbo === true ? 'reconstruct (turbo)' : r.turbo === false ? 'read/modify/write' : '—'}</b>` +
        `<span>Recorded</span><b>${r.recorded === 'full' ? 'the whole run, every 5 s' : r.recorded === 'partial' ? 'from ' + hms(r.recordedFrom) : 'from the mover\'s log'}</b>` +
      '</div></section></div></div>';
    fillChart(view.querySelector('[data-chart]'), r);
  }
  function close() {
    mm.classList.remove('mm-viewing');
    view.hidden = true;
    view.innerHTML = '';
  }

  // --- clicks and keys ---------------------------------------------------------------------------
  function act(target) {
    const b = target.closest('[data-select],[data-open],[data-back],[data-allfiles]');
    if (!b || !mm.contains(b)) return false;
    if (b.hasAttribute('data-back')) close();
    else if (b.hasAttribute('data-open')) open(b.getAttribute('data-open'));
    else if (b.hasAttribute('data-allfiles')) { allFiles = !allFiles; pollLive(true); }
    else {
      sel = b.getAttribute('data-select') || (runs[0] && runs[0].id);
      renderLast(); renderRuns(); renderWeek();
      last.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    return true;
  }
  mm.addEventListener('click', (e) => act(e.target));
  mm.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[role="button"]') && act(e.target)) e.preventDefault();
  });

  // --- keeping it current --------------------------------------------------------------------------
  async function load() {
    try {
      const j = await (await fetch(URL, { cache: 'no-store' })).json();
      const ids = (j.runs || []).map((r) => r.id).join();
      const changed = ids !== runs.map((r) => r.id).join() || j.days !== daysKept;
      runs = j.runs || [];
      daysKept = j.days || 9;
      still = j.still || null;
      pending = j.pending || [];
      plan = { next: j.next || null, pools: j.pools || [], checkSec: j.checkSec || null };
      // The shares' sizes were measured over 5 minutes ago: the server is measuring them again
      // now, in the background; ask once more when that should be done.
      if (!j.measured || j.measured < Date.now() / 1000 - 300) {
        if (!remeasure) remeasure = setTimeout(() => { remeasure = null; load(); }, 12000);
      }
      if (!runs.some((r) => r.id === sel)) sel = runs.length ? runs[0].id : null;
      if (changed) { cache = {}; renderLast(); renderWeek(); renderRuns(); }
      renderWhy();
      setMode(changed);
    } catch (e) { /* the history is extra: the live dashboard carries on without it */ }
  }
  let askedPid = null, wasRunning = false;
  document.addEventListener('mm:status', (e) => {
    status = e.detail;
    setMode(false);
    if (status.running) {
      // The mover is running and the page is open: make sure the recorder is on, once per run.
      if (status.pid !== askedPid) {
        askedPid = status.pid;
        const body = new URLSearchParams({ action: 'record', trigger: 'page' });
        body.append('csrf_token', typeof csrf_token !== 'undefined' ? csrf_token : '');
        fetch(URL, { method: 'POST', body }).catch(() => {});
      }
      pollLive(false);
    } else {
      renderWhy();
      if (wasRunning) setTimeout(load, 8000);                     // a run just finished: show it
    }
    wasRunning = status.running;
  });
  document.addEventListener('mm:history', load);
  load();
  setInterval(() => { if (!document.hidden) load(); }, 60000);
})();
