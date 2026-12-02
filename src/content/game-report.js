// Chess Helper - Game record & game report
// 1. Recorder: ghi lại diễn biến ván đấu từ các thế cờ đọc được trên bàn (DOM chỉ cho biết vị trí quân,
//    nên nước đi được suy ra bằng cách tìm nước hợp lệ nối thế trước với thế sau, tối đa 2 nước/lần).
// 2. buildReport: từ kết quả Stockfish của từng thế cờ -> phân loại từng nước (MoveReview.classifyMove),
//    độ chính xác (công thức lichess), ACPL, thống kê theo loại nước và Elo ước tính của ván.

(function (root) {
  'use strict';

  const C = root.ChessCore || (typeof require === 'function' ? require('./chess-core.js') : null);
  const BD = root.BrilliantDetector || (typeof require === 'function' ? require('./brilliant.js') : null);
  const MR = root.MoveReview || (typeof require === 'function' ? require('./move-review.js') : null);

  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const START_PLACEMENT = START_FEN.split(' ')[0];
  const TYPE_ORDER = ['brilliant', 'great', 'best', 'excellent', 'good', 'forced',
    'inaccuracy', 'mistake', 'miss', 'blunder'];

  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

  // ============ REPLAY ============

  // Phát lại ván: -> { fens: [thế đầu, sau nước 1, ...], sans, moves (phần hợp lệ) }
  function replay(startFen, moves) {
    let pos = C.parseFen(startFen);
    const fens = [C.toFen(pos)];
    const sans = [];
    const ok = [];
    for (const uci of moves || []) {
      const legal = C.legalMoves(pos);
      if (!legal.includes(uci)) break;
      sans.push(C.toSan(pos, uci, legal));
      pos = C.makeMove(pos, uci);
      fens.push(C.toFen(pos));
      ok.push(uci);
    }
    return { fens, sans, moves: ok };
  }

  // Danh sách SAN (đọc từ move list) -> nước UCI; dừng ở nước đầu tiên không hiểu được
  function fromSanList(startFen, sanList) {
    let pos = C.parseFen(startFen);
    const moves = [];
    for (const raw of sanList || []) {
      const san = String(raw).trim().replace(/^\d+\.+\s*/, '').replace(/[!?]+$/, '');
      if (!san) continue;
      const uci = C.sanToUci(pos, san);
      if (!uci) break;
      moves.push(uci);
      pos = C.makeMove(pos, uci);
    }
    return moves;
  }

  // Tìm chuỗi 1-2 nước hợp lệ dẫn từ `fen` tới thế có vị trí quân `target`.
  // allowFlip: thử cả lượt đi ngược lại (lượt của thế đầu đọc từ DOM có thể sai).
  // -> { path: [uci], start: fen đã sửa lượt } | null
  function findPath(fen, target, maxPlies, allowFlip) {
    let base;
    try { base = C.parseFen(fen); } catch (e) { return null; }
    const turns = allowFlip ? [base.turn, C.opposite(base.turn)] : [base.turn];
    for (let depth = 1; depth <= (maxPlies || 1); depth++) {
      for (const turn of turns) {
        const pos = Object.assign({}, base, { turn });
        if (turn !== base.turn) pos.ep = null;
        if (C.inCheck(pos.board, C.opposite(turn))) continue;
        const path = search(pos, target, depth);
        if (path) return { path, start: C.toFen(pos) };
      }
    }
    return null;
  }

  function search(pos, target, depth) {
    for (const m of C.legalMoves(pos)) {
      const next = C.makeMove(pos, m);
      if (depth === 1) {
        if (C.placementOf(next.board) === target) return [m];
      } else {
        const rest = search(next, target, depth - 1);
        if (rest) return [m].concat(rest);
      }
    }
    return null;
  }

  // ============ RECORDER ============

  // game: { id, startFen, moves: [uci], sans: [san], createdAt, updatedAt, url, players, result, analysis }
  class Recorder {
    constructor(options) {
      this.onChange = (options && options.onChange) || (() => {});
      this.game = null;
      this.cursor = 0;       // số nước tính tới thế đang hiển thị (0 = thế đầu)
      this.fens = [];
      this.placements = [];
      this.pending = null;   // thế lạ chưa nối được, chờ xác nhận trước khi mở ván mới
    }

    load(game, cursor) {
      const r = replay(game.startFen, game.moves);
      this.game = Object.assign({}, game, { moves: r.moves, sans: r.sans });
      this.fens = r.fens;
      this.placements = r.fens.map((f) => f.split(' ')[0]);
      this.cursor = clamp(cursor === undefined ? r.moves.length : cursor, 0, r.moves.length);
      this.pending = null;
    }

    newGame(fen, extra) {
      const now = Date.now();
      this.load(Object.assign({
        id: newId(),
        startFen: fen,
        moves: [],
        createdAt: now,
        updatedAt: now,
        result: '*'
      }, extra || {}), 0);
      this.onChange(this.game, 'new');
    }

    // Thử nối tiếp ván đã lưu (vd. sau khi tải lại trang): thế cờ hiện tại có trong ván nào gần đây không
    tryResume(games, fen) {
      const target = fen.split(' ')[0];
      for (const g of games || []) {
        let r;
        try { r = replay(g.startFen, g.moves); } catch (e) { continue; }
        const idx = r.fens.map((f) => f.split(' ')[0]).lastIndexOf(target);
        if (idx >= 0) { this.load(g, idx); return true; }
      }
      return false;
    }

    positionFen() { return this.fens[this.cursor]; }

    // Nhận thế cờ mới đọc từ bàn -> 'same' | 'nav' | 'move' | 'new' | 'pending'
    observe(fen) {
      const P = fen.split(' ')[0];
      if (!this.game) { this.newGame(fen); return 'new'; }
      if (P === this.placements[this.cursor]) { this.pending = null; return 'same'; }

      // Thế đã có trong ván (lùi/tiến nước trên trang phân tích): chọn vị trí gần con trỏ nhất
      let idx = -1;
      this.placements.forEach((p, i) => {
        if (p === P && (idx < 0 || Math.abs(i - this.cursor) < Math.abs(idx - this.cursor))) idx = i;
      });
      if (idx >= 0) { this.cursor = idx; this.pending = null; return 'nav'; }

      const end = this.game.moves.length;
      const flip = end === 0;
      let found = findPath(this.fens[this.cursor], P, 2, flip);
      if (!found && this.cursor !== end) {
        found = findPath(this.fens[end], P, 2, false);
        if (found) this.cursor = end;
      }
      if (found) {
        if (flip && found.start !== this.fens[0]) {
          this.load(Object.assign({}, this.game, { startFen: found.start }), 0);
        }
        this.extend(found.path);
        return 'move';
      }

      if (P === START_PLACEMENT) { this.newGame(START_FEN); return 'new'; }

      // Thế lạ: chỉ mở ván mới khi được xác nhận (thấy lại lần nữa hoặc nối được nước tiếp theo),
      // tránh mất ván vì một lần đọc DOM lỗi
      const pend = this.pending;
      if (pend) {
        if (pend.placement === P) { this.newGame(pend.fen); return 'new'; }
        const next = findPath(pend.fen, P, 2, true);
        if (next) {
          this.newGame(next.start);
          this.extend(next.path);
          return 'new';
        }
      }
      this.pending = { fen, placement: P };
      return 'pending';
    }

    extend(path) {
      let pos = C.parseFen(this.fens[this.cursor]);
      for (const uci of path) {
        const g = this.game;
        if (this.cursor < g.moves.length) {
          if (g.moves[this.cursor] === uci) {
            this.cursor++;
            pos = C.parseFen(this.fens[this.cursor]);
            continue;
          }
          // Rẽ nhánh khỏi ván đã ghi: nhánh cũ dài thì tách thành ván mới (giữ ván cũ trong lịch sử)
          if (g.moves.length - this.cursor >= 4) {
            const now = Date.now();
            this.game = Object.assign({}, g, {
              id: newId(), createdAt: now, analysis: null, result: '*', forkOf: g.id
            });
          } else {
            this.game.analysis = null;
          }
          this.game.moves = g.moves.slice(0, this.cursor);
          this.game.sans = g.sans.slice(0, this.cursor);
          this.fens.length = this.cursor + 1;
          this.placements.length = this.cursor + 1;
        }
        const legal = C.legalMoves(pos);
        this.game.sans.push(C.toSan(pos, uci, legal));
        this.game.moves.push(uci);
        pos = C.makeMove(pos, uci);
        const fen = C.toFen(pos);
        this.fens.push(fen);
        this.placements.push(fen.split(' ')[0]);
        this.cursor++;
      }
      this.game.updatedAt = Date.now();
      this.pending = null;
      const last = C.parseFen(this.fens[this.fens.length - 1]);
      if (!C.legalMoves(last).length) {
        this.game.result = C.inCheck(last.board, last.turn) ? (last.turn === 'w' ? '0-1' : '1-0') : '1/2-1/2';
      }
      this.onChange(this.game, 'move');
    }
  }

  // ============ ACCURACY / ELO ============

  // Độ chính xác của một nước theo mức sụt win% (lichess)
  function moveAccuracy(winLoss) {
    const a = 103.1668100711649 * Math.exp(-0.04354415386753951 * Math.max(0, winLoss)) - 3.166924740191411;
    return clamp(a + 1, 0, 100); // +1: bù sai số engine như lichess
  }

  function stdDev(xs) {
    const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
    return Math.sqrt(xs.reduce((s, x) => s + (x - mean) * (x - mean), 0) / xs.length);
  }

  // Độ chính xác của cả ván cho mỗi bên (lichess): trung bình có trọng số theo độ biến động của thế trận
  // + trung bình điều hòa, lấy trung bình hai giá trị.
  // whiteWins: win% của trắng ở mỗi thế (n+1 giá trị), accs: độ chính xác từng nước (n giá trị)
  function gameAccuracy(whiteWins, accs, firstMover) {
    const n = accs.length;
    if (!n) return { w: null, b: null };
    const size = clamp(Math.floor(whiteWins.length / 10), 2, 8);
    const windows = [];
    const head = whiteWins.slice(0, size);
    for (let i = 0; i < Math.min(size, whiteWins.length) - 2; i++) windows.push(head);
    for (let i = 0; i + size <= whiteWins.length; i++) windows.push(whiteWins.slice(i, i + size));
    const weights = windows.map((w) => clamp(stdDev(w), 0.5, 12));

    const out = {};
    for (const side of ['w', 'b']) {
      let ws = 0, wsum = 0, inv = 0, cnt = 0;
      for (let i = 0; i < n; i++) {
        const mover = (i % 2 === 0) === (firstMover === 'w') ? 'w' : 'b';
        if (mover !== side || accs[i] === null) continue;
        const w = weights[i] !== undefined ? weights[i] : 1;
        ws += accs[i] * w;
        wsum += w;
        inv += 1 / Math.max(accs[i], 0.5);
        cnt++;
      }
      out[side] = cnt ? ((ws / wsum) + (cnt / inv)) / 2 : null;
    }
    return out;
  }

  // Bảng tham chiếu độ chính xác -> Elo (ước lượng thô)
  const ACC_ELO = [[0, 100], [40, 400], [50, 700], [60, 1000], [70, 1350], [75, 1550],
    [80, 1800], [85, 2050], [90, 2350], [94, 2650], [97, 2900], [100, 3100]];

  function interp(table, x) {
    if (x <= table[0][0]) return table[0][1];
    for (let i = 1; i < table.length; i++) {
      const [x1, y1] = table[i];
      const [x0, y0] = table[i - 1];
      if (x <= x1) return y0 + (y1 - y0) * (x - x0) / (x1 - x0);
    }
    return table[table.length - 1][1];
  }

  // Elo ước tính của một bên trong ván: trung bình hai mô hình (theo độ chính xác và theo ACPL),
  // càng ít nước càng kéo về mức trung bình. Chỉ mang tính tham khảo.
  function estimateElo(accuracy, acpl, moveCount) {
    if (accuracy === null || accuracy === undefined) return null;
    const byAcc = interp(ACC_ELO, accuracy);
    const byAcpl = 3100 * Math.exp(-0.01 * Math.max(0, acpl || 0));
    let elo = (byAcc + byAcpl) / 2;
    const conf = clamp((moveCount || 0) / 20, 0.3, 1);
    elo = 1500 + (elo - 1500) * conf;
    return Math.round(clamp(elo, 100, 3200) / 25) * 25;
  }

  // ============ REPORT ============

  // evals[i]: lines MultiPV của thế thứ i (mảng rỗng = hết nước; null/undefined = chưa phân tích)
  function buildReport(game, evals) {
    const r = replay(game.startFen, game.moves);
    const fens = r.fens;
    const firstMover = C.parseFen(fens[0]).turn;
    const turnOf = (fen) => fen.split(' ')[1];

    const scores = fens.map((fen, i) => (evals[i] ? MR.positionScore(fen, evals[i]) : null));
    const whiteWins = fens.map((fen, i) => (scores[i] ? MR.whiteWinPct(scores[i], turnOf(fen)) : null));
    // Lấp chỗ trống (thế chưa phân tích) bằng giá trị trước đó cho đồ thị / trọng số
    for (let i = 0; i < whiteWins.length; i++) {
      if (whiteWins[i] === null) whiteWins[i] = i ? whiteWins[i - 1] : 50;
    }

    const plies = [];
    const accs = [];
    const sides = {};
    for (const s of ['w', 'b']) {
      sides[s] = { moves: 0, cpLoss: 0, counts: Object.fromEntries(TYPE_ORDER.map((t) => [t, 0])) };
    }

    for (let i = 0; i < r.moves.length; i++) {
      const uci = r.moves[i];
      const mover = turnOf(fens[i]);
      let res = null;
      if (evals[i] && evals[i + 1]) {
        try {
          res = MR.classifyMove({ fen: fens[i], lines: evals[i] }, { fen: fens[i + 1], lines: evals[i + 1] }, uci);
        } catch (e) { res = null; }
      }
      let acc = null;
      if (res) {
        const loss = Math.max(0, BD.winPct(res.bestCp) - BD.winPct(res.playedCp));
        acc = res.type === 'forced' ? 100 : moveAccuracy(loss);
        const cl = (cp) => clamp(cp, -1000, 1000);
        const st = sides[mover];
        st.moves++;
        st.cpLoss += Math.max(0, cl(res.bestCp) - cl(res.playedCp));
        st.counts[res.type]++;
      }
      accs.push(acc);
      plies.push({
        ply: i + 1,
        moveNumber: C.parseFen(fens[i]).fullmove,
        mover,
        uci,
        san: r.sans[i],
        fenBefore: fens[i],
        fenAfter: fens[i + 1],
        type: res ? res.type : null,
        label: res ? res.label : null,
        symbol: res ? res.symbol : null,
        color: res ? res.color : null,
        bestMove: res ? res.bestMove : null,
        bestSan: res ? res.bestSan : null,
        accuracy: acc === null ? null : Math.round(acc * 10) / 10,
        scoreAfter: scores[i + 1],
        whiteWin: whiteWins[i + 1]
      });
    }

    const accuracy = gameAccuracy(whiteWins, accs, firstMover);
    const players = {};
    for (const s of ['w', 'b']) {
      const st = sides[s];
      const acpl = st.moves ? st.cpLoss / st.moves : null;
      const a = accuracy[s];
      players[s] = {
        accuracy: a === null ? null : Math.round(a * 10) / 10,
        acpl: acpl === null ? null : Math.round(acpl),
        elo: estimateElo(a, acpl, st.moves),
        moves: st.moves,
        counts: st.counts
      };
    }

    const analyzed = evals.filter((e) => e).length;
    return {
      gameId: game.id,
      startFen: fens[0],
      fens,
      plies,
      whiteWins,
      startScore: scores[0],
      players,
      gameElo: players.w.elo && players.b.elo ? Math.round((players.w.elo + players.b.elo) / 50) * 25 : null,
      complete: analyzed === fens.length,
      result: game.result || '*'
    };
  }

  // ============ PGN ============

  function toPgn(game) {
    const r = replay(game.startFen, game.moves);
    const d = new Date(game.createdAt || Date.now());
    const pad = (x) => String(x).padStart(2, '0');
    const p = game.players || {};
    const headers = [
      ['Event', 'Chess Helper record'],
      ['Site', game.url || 'chess.com'],
      ['Date', `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}`],
      ['White', (p.w && p.w.name) || '?'],
      ['Black', (p.b && p.b.name) || '?'],
      ['Result', game.result || '*']
    ];
    if (r.fens[0] !== START_FEN) headers.push(['SetUp', '1'], ['FEN', r.fens[0]]);
    const pos = C.parseFen(r.fens[0]);
    const body = [];
    let no = pos.fullmove;
    let turn = pos.turn;
    r.sans.forEach((san, i) => {
      if (turn === 'w') body.push(no + '. ' + san);
      else body.push(i === 0 ? no + '... ' + san : san);
      if (turn === 'b') no++;
      turn = C.opposite(turn);
    });
    body.push(game.result || '*');
    return headers.map(([k, v]) => `[${k} "${String(v).replace(/"/g, "'")}"]`).join('\n') + '\n\n' + body.join(' ') + '\n';
  }

  const api = {
    START_FEN, START_PLACEMENT, TYPE_ORDER,
    replay, fromSanList, findPath, Recorder,
    moveAccuracy, gameAccuracy, estimateElo, buildReport, toPgn
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.GameReport = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
