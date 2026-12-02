// Chess Helper - Game report UI
// Cửa sổ xem lại ván đấu: bàn cờ preview từng nước (huy hiệu phân loại, mũi tên nước tốt nhất, thanh thế trận),
// độ chính xác + Elo ước tính mỗi bên, thống kê theo loại nước, đồ thị thế trận và danh sách nước.
// Content script gọi ReportUI.render(state) mỗi khi dữ liệu đổi (tiến độ phân tích, chọn ván khác...).

(function (root) {
  'use strict';

  const C = root.ChessCore;
  const MR = root.MoveReview;
  const GR = root.GameReport;

  const GLYPHS = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };
  const MARKED = new Set(['brilliant', 'great', 'miss', 'mistake', 'blunder']);

  let overlay = null;
  let state = null;
  let view = { gameId: null, ply: 0 };
  let replayCache = { key: null, data: null };

  const esc = (s) => String(s === null || s === undefined ? '' : s)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $ = (sel) => overlay && overlay.querySelector(sel);

  function replayOf(game) {
    const key = game.id + ':' + game.moves.length + ':' + game.startFen;
    if (replayCache.key !== key) replayCache = { key, data: GR.replay(game.startFen, game.moves) };
    return replayCache.data;
  }

  function formatWhite(score, fen) {
    if (!score) return '';
    const turn = fen.split(' ')[1];
    if (score.type === 'mate' && score.value === 0) return turn === 'w' ? '0-1' : '1-0';
    const s = MR.whiteScore(score, turn);
    if (s.type === 'mate') return (s.value > 0 ? '' : '-') + 'M' + Math.abs(s.value);
    const p = s.value / 100;
    return (p >= 0 ? '+' : '') + p.toFixed(1);
  }

  // ============ SKELETON ============

  function build() {
    overlay = document.createElement('div');
    overlay.id = 'ch-report-overlay';
    overlay.innerHTML = `
      <div class="ch-rp" role="dialog" aria-label="Game report">
        <div class="ch-rp-head">
          <span class="ch-rp-title">Game Report</span>
          <select class="ch-rp-games" title="Recorded games"></select>
          <button class="ch-rp-btn ch-rp-pgn" title="Copy PGN">PGN</button>
          <button class="ch-rp-btn ch-rp-close" title="Close (Esc)">✕</button>
        </div>
        <div class="ch-rp-body">
          <div class="ch-rp-left">
            <div class="ch-rp-player ch-rp-top"></div>
            <div class="ch-rp-boardwrap">
              <div class="ch-rp-evalbar"><div class="ch-rp-evalfill"></div><span class="ch-rp-evaltext"></span></div>
              <div class="ch-rp-board"></div>
            </div>
            <div class="ch-rp-player ch-rp-bottom"></div>
            <div class="ch-rp-nav">
              <button data-nav="first" title="Start (Home)">⏮</button>
              <button data-nav="prev" title="Previous (←)">◀</button>
              <button data-nav="next" title="Next (→)">▶</button>
              <button data-nav="last" title="End (End)">⏭</button>
              <button data-nav="flip" title="Flip board">⇅</button>
            </div>
            <div class="ch-rp-caption"></div>
          </div>
          <div class="ch-rp-right">
            <div class="ch-rp-summary"></div>
            <div class="ch-rp-graph" title="Click to jump"></div>
            <div class="ch-rp-moves"></div>
          </div>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
    $('.ch-rp-close').addEventListener('click', close);
    $('.ch-rp-pgn').addEventListener('click', copyPgn);
    $('.ch-rp-games').addEventListener('change', (e) => {
      if (state && state.handlers.select) state.handlers.select(e.target.value);
    });
    $('.ch-rp-nav').addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const nav = b.dataset.nav;
      if (nav === 'flip') { view.flipped = !view.flipped; renderBoard(); renderPlayers(); return; }
      go(nav);
    });
    $('.ch-rp-moves').addEventListener('click', (e) => {
      const m = e.target.closest('[data-ply]');
      if (m) setPly(parseInt(m.dataset.ply, 10));
    });
    $('.ch-rp-summary').addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (!b || !state) return;
      if (b.dataset.act === 'analyze' && state.handlers.analyze) state.handlers.analyze(state.game.id);
      if (b.dataset.act === 'cancel' && state.handlers.cancel) state.handlers.cancel();
    });
    $('.ch-rp-graph').addEventListener('click', (e) => {
      const n = state ? state.game.moves.length : 0;
      if (!n) return;
      const r = e.currentTarget.getBoundingClientRect();
      setPly(Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * n));
    });
    document.addEventListener('keydown', onKey, true);
  }

  function onKey(e) {
    if (!overlay) return;
    if (e.target && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
    const map = { ArrowLeft: 'prev', ArrowRight: 'next', Home: 'first', End: 'last' };
    if (e.key === 'Escape') close();
    else if (map[e.key]) go(map[e.key]);
    else return;
    e.preventDefault();
    e.stopPropagation(); // không để chess.com đổi nước trên bàn cờ thật
  }

  function close() {
    if (!overlay) return;
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    overlay = null;
    const h = state && state.handlers.close;
    state = null;
    if (h) h();
  }

  function copyPgn() {
    if (!state) return;
    const pgn = GR.toPgn(state.game);
    const btn = $('.ch-rp-pgn');
    const done = (ok) => { btn.textContent = ok ? 'Copied' : 'Failed'; setTimeout(() => { if (btn) btn.textContent = 'PGN'; }, 1500); };
    try {
      navigator.clipboard.writeText(pgn).then(() => done(true), () => done(false));
    } catch (e) { done(false); }
  }

  // ============ NAVIGATION ============

  function go(nav) {
    if (!state) return;
    const n = state.game.moves.length;
    const target = { first: 0, prev: view.ply - 1, next: view.ply + 1, last: n }[nav];
    setPly(target);
  }

  function setPly(ply) {
    if (!state) return;
    view.ply = Math.max(0, Math.min(state.game.moves.length, ply));
    renderBoard();
    renderCaption();
    renderGraph();
    highlightMove();
  }

  // ============ RENDER ============

  function render(newState) {
    const sameGame = state && newState.game.id === view.gameId;
    state = newState;
    if (!overlay) build();
    if (!sameGame) {
      view = { gameId: state.game.id, ply: state.game.moves.length, flipped: false };
    } else {
      view.ply = Math.min(view.ply, state.game.moves.length);
    }

    const sel = $('.ch-rp-games');
    sel.innerHTML = (state.games || []).map((g) =>
      `<option value="${esc(g.id)}"${g.id === state.game.id ? ' selected' : ''}>${esc(g.label)}</option>`).join('');

    renderPlayers();
    renderSummary();
    renderMoves();
    renderBoard();
    renderCaption();
    renderGraph();
    highlightMove();
  }

  function orientationBlack() {
    return (state.orientation === 'black') !== !!view.flipped;
  }

  function renderPlayers() {
    const p = state.game.players || {};
    const rep = state.report;
    const card = (side) => {
      const info = p[side] || {};
      const name = info.name || (side === 'w' ? 'White' : 'Black');
      const rating = info.rating ? ` <span class="ch-rp-rating">(${esc(info.rating)})</span>` : '';
      const acc = rep && rep.players[side].accuracy !== null ? `<span class="ch-rp-pacc">${rep.players[side].accuracy.toFixed(1)}%</span>` : '';
      return `<span class="ch-rp-dot ch-rp-dot-${side}"></span><span class="ch-rp-pname">${esc(name)}</span>${rating}${acc}`;
    };
    const black = orientationBlack();
    $('.ch-rp-top').innerHTML = card(black ? 'w' : 'b');
    $('.ch-rp-bottom').innerHTML = card(black ? 'b' : 'w');
  }

  function renderSummary() {
    const box = $('.ch-rp-summary');
    const rep = state.report;
    const busy = state.busy;
    const n = state.game.moves.length;

    let action;
    if (busy) {
      const pct = busy.total ? Math.round(busy.done / busy.total * 100) : 0;
      action = `<div class="ch-rp-progress"><div style="width:${pct}%"></div></div>
        <div class="ch-rp-busy">Analyzing ${busy.done}/${busy.total} positions (depth ${busy.depth})…
        <button class="ch-rp-btn" data-act="cancel">Cancel</button></div>`;
    } else if (!n) {
      action = '<div class="ch-rp-empty">No moves recorded in this game yet.</div>';
    } else {
      const label = rep ? (rep.complete ? 'Re-analyze' : 'Finish analysis') : 'Analyze game';
      const done = rep && state.game.analysis ? ` · analyzed at d${esc(state.game.analysis.depth)}` : '';
      action = `<div class="ch-rp-actions"><button class="ch-rp-btn ch-rp-primary" data-act="analyze">${label}</button>
        <span class="ch-rp-meta">${n} plies · depth ${esc(state.depth)}${done}</span></div>`;
    }

    if (!rep) {
      box.innerHTML = action + (n && !busy ? '<div class="ch-rp-empty">Run the analysis to get accuracy, move classification and estimated Elo. You can already step through the moves on the board.</div>' : '');
      return;
    }

    const w = rep.players.w;
    const b = rep.players.b;
    const fmtAcc = (x) => (x === null ? '–' : x.toFixed(1));
    const fmt = (x) => (x === null || x === undefined ? '–' : x);
    const rows = GR.TYPE_ORDER.map((t) => {
      const T = MR.TYPES[t];
      return `<tr><td class="ch-rp-cw ch-rp-c-${t}">${w.counts[t] || 0}</td>
        <td class="ch-rp-type"><span class="ch-rp-sym" style="background:${T.color}">${esc(T.symbol)}</span>${esc(T.label)}</td>
        <td class="ch-rp-cb ch-rp-c-${t}">${b.counts[t] || 0}</td></tr>`;
    }).join('');

    box.innerHTML = `
      ${action}
      <div class="ch-rp-cards">
        <div class="ch-rp-card ch-rp-card-w">
          <div class="ch-rp-clabel">White accuracy</div>
          <div class="ch-rp-acc">${fmtAcc(w.accuracy)}</div>
          <div class="ch-rp-elo">Game rating ≈ <b>${fmt(w.elo)}</b></div>
          <div class="ch-rp-acpl">ACPL ${fmt(w.acpl)}</div>
        </div>
        <div class="ch-rp-card ch-rp-card-mid">
          <div class="ch-rp-clabel">Game level</div>
          <div class="ch-rp-acc">${fmt(rep.gameElo)}</div>
          <div class="ch-rp-elo">${esc(state.game.result || '*')}</div>
          <div class="ch-rp-acpl">${rep.complete ? 'estimated Elo' : 'partial analysis'}</div>
        </div>
        <div class="ch-rp-card ch-rp-card-b">
          <div class="ch-rp-clabel">Black accuracy</div>
          <div class="ch-rp-acc">${fmtAcc(b.accuracy)}</div>
          <div class="ch-rp-elo">Game rating ≈ <b>${fmt(b.elo)}</b></div>
          <div class="ch-rp-acpl">ACPL ${fmt(b.acpl)}</div>
        </div>
      </div>
      <table class="ch-rp-table">
        <thead><tr><th>White</th><th></th><th>Black</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div class="ch-rp-note">Elo is a rough estimate from accuracy and ACPL of this single game.</div>`;
  }

  function renderMoves() {
    const box = $('.ch-rp-moves');
    const r = replayOf(state.game);
    const plies = state.report ? state.report.plies : null;
    if (!r.sans.length) { box.innerHTML = ''; return; }
    const start = C.parseFen(r.fens[0]);
    let no = start.fullmove;
    let html = '';
    let i = 0;
    const cell = (k) => {
      const p = plies && plies[k];
      const sym = p && p.type && p.type !== 'best' && p.type !== 'excellent' && p.type !== 'good'
        ? `<span class="ch-rp-msym" style="color:${p.color}">${esc(p.symbol)}</span>` : '';
      const color = p && p.type && MARKED.has(p.type) ? ` style="color:${p.color}"` : '';
      return `<span class="ch-rp-mv" data-ply="${k + 1}"${color}>${esc(r.sans[k])}${sym}</span>`;
    };
    if (start.turn === 'b') {
      html += `<div class="ch-rp-mrow"><span class="ch-rp-mno">${no}.</span><span class="ch-rp-mv ch-rp-mv-empty">…</span>${cell(0)}</div>`;
      i = 1; no++;
    }
    for (; i < r.sans.length; i += 2) {
      html += `<div class="ch-rp-mrow"><span class="ch-rp-mno">${no}.</span>${cell(i)}${i + 1 < r.sans.length ? cell(i + 1) : ''}</div>`;
      no++;
    }
    box.innerHTML = html;
  }

  function highlightMove() {
    const box = $('.ch-rp-moves');
    if (!box) return;
    box.querySelectorAll('.ch-rp-mv-active').forEach((el) => el.classList.remove('ch-rp-mv-active'));
    const el = box.querySelector(`[data-ply="${view.ply}"]`);
    if (el) {
      el.classList.add('ch-rp-mv-active');
      const br = box.getBoundingClientRect();
      const er = el.getBoundingClientRect();
      if (er.top < br.top || er.bottom > br.bottom) box.scrollTop += er.top - br.top - br.height / 2;
    }
  }

  function squareXY(sq, black) {
    const f = C.fileOf(sq);
    const r = C.rankOf(sq);
    return black ? { x: 7 - f, y: r } : { x: f, y: 7 - r };
  }

  function renderBoard() {
    const r = replayOf(state.game);
    const fen = r.fens[view.ply];
    const pos = C.parseFen(fen);
    const black = orientationBlack();
    const ply = view.ply > 0 && state.report ? state.report.plies[view.ply - 1] : null;
    const lastUci = view.ply > 0 ? r.moves[view.ply - 1] : null;
    const from = lastUci ? C.sqIndex(lastUci.slice(0, 2)) : -1;
    const to = lastUci ? C.sqIndex(lastUci.slice(2, 4)) : -1;

    let cells = '';
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const file = black ? 7 - col : col;
        const rank = black ? row : 7 - row;
        const sq = rank * 8 + file;
        const light = (file + rank) % 2 === 1;
        const p = pos.board[sq];
        let cls = 'ch-rp-sq ' + (light ? 'ch-rp-light' : 'ch-rp-dark');
        if (sq === from || sq === to) cls += ' ch-rp-last';
        const piece = p ? `<span class="ch-rp-pc ch-rp-pc-${C.colorOf(p)}">${GLYPHS[C.typeOf(p)]}︎</span>` : '';
        const coordF = row === 7 ? `<span class="ch-rp-cf">${'abcdefgh'[file]}</span>` : '';
        const coordR = col === 0 ? `<span class="ch-rp-cr">${rank + 1}</span>` : '';
        cells += `<div class="${cls}">${coordR}${coordF}${piece}</div>`;
      }
    }

    // Mũi tên nước tốt nhất (khi nước đã đi không phải nước tốt nhất) + huy hiệu phân loại
    let overlaySvg = '';
    if (ply && ply.type) {
      const parts = [];
      if (ply.bestMove && ply.bestSan && ply.bestMove !== ply.uci) {
        const a = squareXY(C.sqIndex(ply.bestMove.slice(0, 2)), black);
        const b = squareXY(C.sqIndex(ply.bestMove.slice(2, 4)), black);
        const x1 = a.x * 100 + 50, y1 = a.y * 100 + 50, x2 = b.x * 100 + 50, y2 = b.y * 100 + 50;
        const len = Math.hypot(x2 - x1, y2 - y1) || 1;
        parts.push(`<line x1="${x1}" y1="${y1}" x2="${x2 - (x2 - x1) / len * 18}" y2="${y2 - (y2 - y1) / len * 18}"
          stroke="rgba(129,182,76,0.85)" stroke-width="16" stroke-linecap="round" marker-end="url(#ch-rp-head)"/>`);
      }
      const t = squareXY(to, black);
      const cx = t.x * 100 + 82, cy = t.y * 100 + 18;
      parts.push(`<circle cx="${cx}" cy="${cy}" r="20" fill="${ply.color}" stroke="#fff" stroke-width="3"/>
        <text x="${cx}" y="${cy + 8}" text-anchor="middle" font-size="22" font-weight="800" font-family="Arial,sans-serif" fill="#fff">${esc(ply.symbol)}</text>`);
      overlaySvg = `<svg class="ch-rp-svg" viewBox="0 0 800 800"><defs><marker id="ch-rp-head" markerWidth="4" markerHeight="4" refX="2" refY="2" orient="auto">
        <polygon points="0 0, 4 2, 0 4" fill="rgba(129,182,76,0.85)"/></marker></defs>${parts.join('')}</svg>`;
    }

    $('.ch-rp-board').innerHTML = cells + overlaySvg;
    renderEvalBar(black);
  }

  function renderEvalBar(black) {
    const bar = $('.ch-rp-evalbar');
    const rep = state.report;
    bar.classList.toggle('ch-rp-eb-flip', black);
    if (!rep) { bar.classList.add('ch-rp-eb-off'); return; }
    bar.classList.remove('ch-rp-eb-off');
    const win = rep.whiteWins[view.ply];
    const score = view.ply === 0 ? rep.startScore : rep.plies[view.ply - 1].scoreAfter;
    $('.ch-rp-evalfill').style.height = (win === null ? 50 : win).toFixed(1) + '%';
    const txt = $('.ch-rp-evaltext');
    txt.textContent = score ? formatWhite(score, rep.fens[view.ply]).replace('+', '') : '';
    const whiteAhead = (win === null ? 50 : win) >= 50;
    txt.classList.toggle('ch-rp-et-dark', whiteAhead);
    txt.classList.toggle('ch-rp-et-bottom', whiteAhead !== black);
  }

  function renderCaption() {
    const box = $('.ch-rp-caption');
    const r = replayOf(state.game);
    if (view.ply === 0) {
      box.innerHTML = `<span class="ch-rp-cap-muted">Start position · ${r.sans.length} plies</span>`;
      return;
    }
    const k = view.ply - 1;
    const pos = C.parseFen(r.fens[k]);
    const moveLabel = `${pos.fullmove}${pos.turn === 'w' ? '.' : '…'} ${r.sans[k]}`;
    const p = state.report ? state.report.plies[k] : null;
    if (!p || !p.type) {
      box.innerHTML = `<b>${esc(moveLabel)}</b>`;
      return;
    }
    const evalTxt = formatWhite(p.scoreAfter, p.fenAfter);
    box.innerHTML = `
      <span class="ch-rp-sym" style="background:${p.color}">${esc(p.symbol)}</span>
      <b>${esc(moveLabel)}</b>
      <span class="ch-rp-cap-type" style="color:${p.color}">${esc(p.label)}</span>
      <span class="ch-rp-cap-eval">${esc(evalTxt)}</span>
      ${p.bestSan ? `<div class="ch-rp-cap-best">Best was <b>${esc(p.bestSan)}</b> · accuracy ${p.accuracy === null ? '–' : p.accuracy.toFixed(0) + '%'}</div>` : ''}`;
  }

  // Đồ thị win% của trắng theo từng nước; vạch màu đánh dấu nước nổi bật, vạch trắng = nước đang xem
  function renderGraph() {
    const box = $('.ch-rp-graph');
    const rep = state.report;
    const n = state.game.moves.length;
    if (!rep || !n) { box.innerHTML = ''; box.hidden = true; return; }
    box.hidden = false;
    const W = 600, H = 100;
    const x = (i) => (i / n) * W;
    const y = (v) => H - (v / 100) * H;
    let d = `M0,${H} `;
    rep.whiteWins.forEach((v, i) => { d += `L${x(i).toFixed(1)},${y(v).toFixed(1)} `; });
    d += `L${W},${H} Z`;
    const marks = rep.plies.filter((p) => p.type && MARKED.has(p.type)).map((p) =>
      `<line x1="${x(p.ply)}" y1="0" x2="${x(p.ply)}" y2="${H}" stroke="${p.color}" stroke-width="2" vector-effect="non-scaling-stroke" opacity="0.9"/>`).join('');
    box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
      <rect width="${W}" height="${H}" fill="#403d39"/>
      <path d="${d}" fill="#f0f0f0"/>
      <line x1="0" y1="${H / 2}" x2="${W}" y2="${H / 2}" stroke="#888" stroke-width="1" vector-effect="non-scaling-stroke" stroke-dasharray="4 4"/>
      ${marks}
      <line x1="${x(view.ply)}" y1="0" x2="${x(view.ply)}" y2="${H}" stroke="#4CAF50" stroke-width="2" vector-effect="non-scaling-stroke"/>
    </svg>`;
  }

  root.ReportUI = {
    render,
    close,
    isOpen: () => !!overlay,
    currentGameId: () => (state ? state.game.id : null)
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
