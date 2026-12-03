// Chess Helper - Move review
// Đánh giá nước vừa đi (kiểu Game Review của chess.com) từ kết quả Stockfish của thế cờ trước và sau nước đi.
//
// Thang phân loại theo mức sụt win% của bên vừa đi (so với nước tốt nhất của engine):
//   best (nước engine chọn) / excellent <= 2 / good <= 5 / inaccuracy <= 10 / mistake <= 20 / blunder > 20
// Ngoài ra: brilliant / great (dùng BrilliantDetector), forced (chỉ có 1 nước hợp lệ),
//   miss (đang có cơ hội thắng rõ nhưng bỏ lỡ, dù không thua).
// Mất quân không bù đắp: thang win% bị nén khi thế cờ đã nghiêng hẳn (vd. đang -7.4, bỏ mặc hậu bị ăn
//   xuống -18 chỉ sụt ~6% win -> Inaccuracy). Nước để mất quân thật (SEE tĩnh, so với nước an toàn nhất)
//   mà engine xác nhận điểm sụt tương ứng thì nâng mức: mất quân nhẹ -> ít nhất Mistake, mất xe/hậu -> Blunder.

(function (root) {
  'use strict';

  const C = root.ChessCore || (typeof require === 'function' ? require('./chess-core.js') : null);
  const BD = root.BrilliantDetector || (typeof require === 'function' ? require('./brilliant.js') : null);

  const THRESHOLDS = { excellent: 2, good: 5, inaccuracy: 10, mistake: 20 };
  const MISS_BEST_WIN = 80;   // nước tốt nhất cho >= 80% win (~ +3.7)
  const MISS_PLAYED_WIN = 60; // nhưng nước đã đi chỉ còn < 60% win

  // Mất quân không bù đắp (xem đầu file). material: vật chất mất (tốt) theo SEE tĩnh so với nước an toàn
  // nhất; cp: điểm sụt engine xác nhận (centipawn, giới hạn ±capCp để thế đã ngã ngũ / chiếu hết không thổi phồng).
  const HANG = {
    capCp: 2000,     // trùng giới hạn của BD.winPct
    winningCp: 300,  // sau nước đi vẫn hơn >= 3 tốt: vẫn thắng rõ, để thang win% quyết định
    mistake: { material: 3, cp: 200 },
    blunder: { material: 5, cp: 400 }
  };
  const SEVERITY = { inaccuracy: 1, mistake: 2, miss: 2, blunder: 3 };

  const TYPES = {
    brilliant:  { label: 'Brilliant',  symbol: '!!', color: '#1baca6' },
    great:      { label: 'Great move', symbol: '!',  color: '#5c8bb0' },
    best:       { label: 'Best move',  symbol: '★',  color: '#81b64c' },
    excellent:  { label: 'Excellent',  symbol: '👍', color: '#81b64c' },
    good:       { label: 'Good',       symbol: '✓',  color: '#95b776' },
    forced:     { label: 'Forced',     symbol: '□',  color: '#97af8b' },
    inaccuracy: { label: 'Inaccuracy', symbol: '?!', color: '#f7c631' },
    miss:       { label: 'Miss',       symbol: '✗',  color: '#ff7769' },
    mistake:    { label: 'Mistake',    symbol: '?',  color: '#ffa459' },
    blunder:    { label: 'Blunder',    symbol: '??', color: '#fa412d' }
  };

  // Khóa so sánh thế cờ: chỉ vị trí quân + lượt đi (quyền nhập thành/ep đọc từ DOM không đáng tin)
  const posKey = (board, turn) => C.placementOf(board) + ' ' + turn;

  // Tìm nước hợp lệ đưa thế cờ `prevFen` tới bàn cờ `board`.
  // Thử cả lượt đi ngược lại phòng khi lượt của thế trước bị đọc sai.
  // -> { uci, before: pos (lượt đã sửa), after: pos } | null
  function findMove(prevFen, board) {
    let prev;
    try { prev = C.parseFen(prevFen); } catch (e) { return null; }
    const target = C.placementOf(board);
    if (C.placementOf(prev.board) === target) return null;

    for (const turn of [prev.turn, C.opposite(prev.turn)]) {
      const pos = Object.assign({}, prev, { turn });
      if (turn !== prev.turn) pos.ep = null;
      if (C.inCheck(pos.board, C.opposite(turn))) continue;
      for (const uci of C.legalMoves(pos)) {
        const after = C.makeMove(pos, uci);
        if (C.placementOf(after.board) === target) return { uci, before: pos, after };
      }
    }
    return null;
  }

  // Số ô khác nhau giữa 2 bàn cờ. 1 nước đổi tối đa 4 ô (nhập thành) -> dùng để cắt nhánh.
  function diffSquares(a, b) {
    let n = 0;
    for (let i = 0; i < 64; i++) if (a[i] !== b[i]) n++;
    return n;
  }

  const MAX_PLIES = 3;

  // Như findMove nhưng cho phép tới 3 nước lọt vào cùng 1 lần đọc DOM
  // (vd. mình đi, máy đáp ngay, rồi premove của mình chạy luôn). Ưu tiên lời giải ít nước nhất.
  // lastSquares (tùy chọn): các ô đang highlight nước cuối trên bàn cờ - dùng để chọn đúng thứ tự
  // khi nhiều thứ tự đi cho cùng thế cờ (vd. Nf3 + e4 hoán vị), để badge gắn đúng quân.
  // -> [{ uci, before, after }, ...] theo thứ tự đi | null
  function findMoves(prevFen, board, lastSquares) {
    const hint = lastSquares && lastSquares.length ? new Set(lastSquares) : null;
    if (hint) {
      const r = searchMoves(prevFen, board, (uci) => hint.has(sqIndex(uci, 0)) && hint.has(sqIndex(uci, 2)));
      if (r) return r;
    }
    return searchMoves(prevFen, board, null);
  }

  const sqIndex = (uci, i) => (uci.charCodeAt(i + 1) - 49) * 8 + (uci.charCodeAt(i) - 97);

  function searchMoves(prevFen, board, lastOk) {
    const one = findMove(prevFen, board);
    if (one) return !lastOk || lastOk(one.uci) ? [one] : null;
    let prev;
    try { prev = C.parseFen(prevFen); } catch (e) { return null; }
    const target = C.placementOf(board);
    if (C.placementOf(prev.board) === target) return null;

    const search = (pos, left, path) => {
      if (diffSquares(pos.board, board) > 4 * left) return null;
      for (const uci of C.legalMoves(pos)) {
        const after = C.makeMove(pos, uci);
        const step = { uci, before: pos, after };
        if (left === 1) {
          if (C.placementOf(after.board) === target && (!lastOk || lastOk(uci))) return path.concat(step);
        } else {
          const found = search(after, left - 1, path.concat(step));
          if (found) return found;
        }
      }
      return null;
    };

    for (let plies = 2; plies <= MAX_PLIES; plies++) {
      for (const turn of [prev.turn, C.opposite(prev.turn)]) {
        const pos = Object.assign({}, prev, { turn });
        if (turn !== prev.turn) pos.ep = null;
        if (C.inCheck(pos.board, C.opposite(turn))) continue;
        const found = search(pos, plies, []);
        if (found) return found;
      }
    }
    return null;
  }

  // Điểm của thế cờ theo góc nhìn bên đang đi. lines rỗng = hết nước (chiếu hết / hòa pat).
  function positionScore(fen, lines) {
    if (lines && lines.length) return lines[0].score;
    try {
      const pos = C.parseFen(fen);
      if (C.inCheck(pos.board, pos.turn)) return { type: 'mate', value: 0 };
    } catch (e) { /* ignore */ }
    return { type: 'cp', value: 0 };
  }

  // Đổi điểm (góc nhìn bên đang đi) sang góc nhìn quân trắng
  function whiteScore(score, turn) {
    if (!score) return { type: 'cp', value: 0 };
    if (turn === 'w') return score;
    return { type: score.type, value: -score.value };
  }

  // Win% của quân trắng (0..100) cho thanh thế trận
  function whiteWinPct(score, turn) {
    if (score && score.type === 'mate' && score.value === 0) {
      // bên đang đi bị chiếu hết
      return turn === 'w' ? 0 : 100;
    }
    const s = whiteScore(score, turn);
    return BD.winPct(BD.scoreToCp(s));
  }

  // Mức phạt theo vật chất mất không bù đắp: 'blunder' | 'mistake' | null
  function hangSeverity(pos, legal, uci, bestCp, playedCp) {
    if (playedCp >= HANG.winningCp) return null;
    const cap = (cp) => Math.max(-HANG.capCp, Math.min(HANG.capCp, cp));
    const cpLoss = cap(bestCp) - cap(playedCp);
    if (cpLoss < HANG.mistake.cp) return null;
    // Bỏ mặc quân đang bị đuổi cũng tính: so với nước giữ vật chất tốt nhất, không chỉ quân vừa đi
    const lost = BD.bestStaticNet(pos, legal) - BD.materialAfter(pos, uci).net;
    if (lost >= HANG.blunder.material && cpLoss >= HANG.blunder.cp) return 'blunder';
    if (lost >= HANG.mistake.material) return 'mistake';
    return null;
  }

  // before: { fen, lines }  (lines MultiPV của thế cờ trước nước đi, đã sắp theo multipv)
  // after:  { fen, lines }  (thế cờ sau nước đi)
  // uci: nước đã đi
  function classifyMove(before, after, uci) {
    const pos = C.parseFen(before.fen);
    const legal = C.legalMoves(pos);
    if (!legal.includes(uci)) return null;

    const lines = (before.lines || []).filter((l) => l && l.move && legal.includes(l.move));
    const top = lines[0] || null;
    const bestScore = top ? top.score : positionScore(before.fen, before.lines);
    const bestCp = BD.scoreToCp(bestScore);

    // Điểm sau nước đi theo góc nhìn bên vừa đi = -(điểm của đối phương)
    const afterScore = positionScore(after.fen, after.lines);
    let playedCp = -BD.scoreToCp(afterScore);
    const ownLine = lines.find((l) => l.move === uci);
    // Engine ở thế trước đã thấy nước này: lấy điểm tốt hơn (giảm nhiễu do lệch độ sâu)
    if (ownLine) playedCp = Math.max(playedCp, BD.scoreToCp(ownLine.score));

    const bestWin = BD.winPct(bestCp);
    const playedWin = BD.winPct(playedCp);
    const loss = Math.max(0, bestWin - playedWin);
    const isBest = !!top && (top.move === uci || (ownLine && BD.scoreToCp(ownLine.score) >= bestCp));

    let type;
    if (legal.length === 1) {
      type = 'forced';
    } else {
      let special = null;
      if (lines.length) {
        try {
          const r = BD.classify(before.fen, lines);
          if (r.brilliant && r.brilliant.move === uci) special = 'brilliant';
          else if (r.great && r.great.move === uci) special = 'great';
        } catch (e) { /* ignore */ }
      }
      if (special && loss <= THRESHOLDS.good) type = special;
      else if (isBest) type = 'best';
      else if (loss <= THRESHOLDS.excellent) type = 'excellent';
      else if (loss <= THRESHOLDS.good) type = 'good';
      else if (bestWin >= MISS_BEST_WIN && playedWin < MISS_PLAYED_WIN && playedWin >= 45 && loss <= THRESHOLDS.mistake) type = 'miss';
      else if (loss <= THRESHOLDS.inaccuracy) type = 'inaccuracy';
      else if (loss <= THRESHOLDS.mistake) type = 'mistake';
      else type = 'blunder';

      if (type !== special && !isBest && type !== 'blunder') {
        const hang = hangSeverity(pos, legal, uci, bestCp, playedCp);
        if (hang && SEVERITY[hang] > (SEVERITY[type] || 0)) type = hang;
      }
    }

    const san = C.toSan(pos, uci, legal);
    const bestSan = top && top.move !== uci ? C.toSan(pos, top.move, legal) : null;
    return Object.assign({ type }, TYPES[type], {
      uci,
      san,
      mover: pos.turn,
      loss: Math.round(loss * 10) / 10,
      bestMove: top ? top.move : null,
      bestSan: type === 'best' || type === 'brilliant' || type === 'great' || type === 'forced' ? null : bestSan,
      bestScore,
      playedCp,
      bestCp
    });
  }

  const api = { TYPES, THRESHOLDS, posKey, findMove, findMoves, positionScore, whiteScore, whiteWinPct, classifyMove };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.MoveReview = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
