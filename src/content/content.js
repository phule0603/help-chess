// Chess Helper - Content Script
// Đọc bàn cờ từ chess.com và hiển thị gợi ý nước đi.
// Brilliant mode: tìm nước "!!" (hy sinh quân đúng) - chỉ hoạt động khi chơi với máy / phân tích.
// Review mode: không gợi ý nước đi, chỉ đánh giá nước vừa đi (Best / Mistake / Blunder...) + thanh thế trận.
// Game report: ghi lại diễn biến ván, phân tích cả ván (độ chính xác, thống kê nước, Elo ước tính) + preview.

(function () {
  'use strict';

  const C = window.ChessCore;
  const BD = window.BrilliantDetector;
  const MR = window.MoveReview;
  const GR = window.GameReport;
  const RUI = window.ReportUI;

  // ============ STATE ============

  let isEnabled = true;
  let brilliantMode = false;
  let brilliantDepth = 18;
  let reviewMode = false;
  let reviewDepth = 14;
  let currentFen = '';
  let analysisDepth = getRandomDepth();
  let playerColor = 'white';
  let panel = null;
  let panelCollapsed = false;
  let engineReady = false;
  let analysisSeq = 0;
  let currentAnalysis = null; // { id, fen, depth, brilliant, lines: {multipv: info} }
  let turnCache = { placement: null, turn: null };

  // Review mode state
  const REVIEW_CACHE_MAX = 400;
  const reviewCache = new Map();       // fen -> { lines, depth }
  const reviewTransitions = new Map(); // placement -> { beforeFen, afterFen, uci } (nước dẫn tới thế cờ)
  let reviewLast = null;               // { fen, placement, trusted } thế cờ vừa xử lý (trusted: suy ra từ nước đi)
  let reviewAnchor = null;             // thế tin cậy ngay trước 1 lần đọc lạ - lần đọc sau thử nối lại từ đây
  let reviewTarget = null;             // { fen, turn, transition } thế cờ đang hiển thị
  let reviewBadges = 0;                // số huy hiệu review đang vẽ trên bàn cờ

  // Game record / report state
  const GAMES_MAX = 30;
  const RESUME_WINDOW_MS = 12 * 60 * 60 * 1000;
  let gameDepth = 14;
  let gamesHistory = [];               // ván đã lưu (mới nhất trước), đồng bộ với storage 'chGames'
  let gameJob = null;                  // { id, game, moves, fens, evals, index, depth, open }
  let gameJobSeq = 0;
  let reportGameId = null;             // ván đang mở trong cửa sổ report
  let reportCache = { key: null, report: null };
  let resumeTried = false;
  const pendingSaves = new Map();
  let saveTimer = null;
  const recorder = new GR.Recorder({ onChange: onRecordChange });

  function getRandomDepth() {
    return Math.floor(Math.random() * 6) + 10; // 10-15
  }

  const PIECE_MAP = {
    'wp': 'P', 'wn': 'N', 'wb': 'B', 'wr': 'R', 'wq': 'Q', 'wk': 'K',
    'bp': 'p', 'bn': 'n', 'bb': 'b', 'br': 'r', 'bq': 'q', 'bk': 'k'
  };

  // ============ PAGE TYPE ============

  // 'analysis' | 'computer' | 'other'
  function getPageMode() {
    const p = location.pathname.replace(/^\/[a-z]{2}(-[a-z]{2})?(?=\/)/i, '');
    if (/^\/(analysis|game-review)(\/|$)/.test(p)) return 'analysis';
    if (/^\/play\/computer(\/|$)/.test(p) || /^\/game\/computer\//.test(p)) return 'computer';
    return 'other';
  }

  const brilliantAllowed = () => getPageMode() !== 'other';
  const brilliantActive = () => brilliantMode && brilliantAllowed();

  // ============ ENGINE ============

  function send(msg) {
    try {
      const p = chrome.runtime.sendMessage(msg);
      if (p && p.catch) p.catch(() => {});
      return true;
    } catch (err) {
      updatePanel({ status: 'Extension reloaded - refresh page' });
      return false;
    }
  }

  function initStockfish() {
    if (send({ type: 'SF_INIT' })) updatePanel({ status: 'Loading engine...' });
  }

  chrome.runtime.onMessage.addListener((message) => {
    switch (message.type) {
      case 'SF_READY':
        engineReady = true;
        if (!currentAnalysis) updatePanel({ status: 'Engine ready' });
        else if (!currentAnalysis.lastOutput) currentAnalysis.sentAt = Date.now(); // tính stall từ lúc engine sẵn sàng
        break;
      case 'SF_OUTPUT':
        if (currentAnalysis && message.id === currentAnalysis.id) handleUCIOutput(message.line);
        break;
      case 'SF_ERROR':
        console.error('Chess Helper engine error:', message.error);
        if (gameJob) {
          // Giữ phần đã phân tích, không gửi thêm lệnh cho engine đang lỗi
          const j = gameJob;
          gameJob = null;
          applyJobResult(j);
          updateGameSection();
          if (reportGameId && RUI.isOpen()) renderReport();
        }
        currentAnalysis = null;
        currentFen = '';
        updatePanel({ status: 'Engine error: ' + message.error });
        break;
      case 'TOGGLE':
        setEnabled(message.enabled);
        break;
      case 'SET_DEPTH':
        analysisDepth = Math.max(10, Math.min(20, message.depth));
        syncDepthSlider();
        if (isEnabled) { currentFen = ''; analyzePosition(); }
        break;
    }
  });

  function handleUCIOutput(line) {
    const a = currentAnalysis;
    if (!a) return;
    a.lastOutput = Date.now();
    if (a.review) { handleReviewOutput(a, line); return; }
    if (a.game) { handleGameOutput(a, line); return; }

    const info = BD.parseInfo(line);
    if (info) {
      engineReady = true;
      if (!info.bound) a.lines[info.multipv] = info;
      if (info.multipv === 1) {
        updatePanel({ status: `${a.brilliant ? 'Brilliant search' : 'Depth'} ${info.depth}/${a.depth}...` });
      }
      return;
    }

    if (!line.startsWith('bestmove')) return;
    const bestMove = line.split(' ')[1];
    currentAnalysis = null;

    if (!a.brilliant) {
      analysisDepth = getRandomDepth();
      syncDepthSlider();
    }

    clearArrows();
    if (!bestMove || bestMove === '(none)') {
      updatePanel({ bestMove: '-', eval: '-', moves: [], status: 'No legal moves', brilliant: null });
      return;
    }

    const lines = Object.values(a.lines).sort((x, y) => x.multipv - y.multipv);
    const top = lines[0] || { move: bestMove, score: { type: 'cp', value: 0 } };

    let result = null;
    if (a.brilliant) {
      try {
        result = BD.classify(a.fen, lines);
      } catch (err) {
        console.error('Brilliant classify failed:', err);
      }
    }

    const special = result && (result.brilliant || result.great);
    const svg = createArrowLayer();
    if (svg) {
      lines.slice(1, 3).forEach((l) => {
        if (!special || l.move !== special.move) drawArrow(svg, l.move, 'alt');
      });
      if (!special || special.move !== bestMove) drawArrow(svg, bestMove, 'best');
      if (special) {
        drawArrow(svg, special.move, special.type);
        drawBadge(svg, special.move.slice(2, 4), special.type === 'brilliant' ? '!!' : '!',
          special.type === 'brilliant' ? '#1baca6' : '#5c8bb0');
      }
    }

    updatePanel({
      bestMove: formatMove(bestMove),
      eval: formatScore(top.score),
      moves: lines.slice(0, 3).map((l) => ({ move: formatMove(l.move), eval: formatScore(l.score) })),
      status: a.brilliant ? `Done (d${a.depth})` : `Ready (next: d${analysisDepth})`,
      brilliant: a.brilliant ? (result || { brilliant: null, great: null }) : null
    });
  }

  // Gửi 1 lần phân tích cho engine. a: { fen, depth, ...cờ loại (review/game/brilliant) }
  function startEngine(a, multipv) {
    a.id = ++analysisSeq;
    a.lines = {};
    a.multipv = multipv;
    a.sentAt = Date.now();
    a.lastOutput = 0;
    currentAnalysis = a;
    if (!engineReady) updatePanel({ status: 'Loading engine...' });
    send({ type: 'SF_ANALYZE', id: a.id, fen: a.fen, depth: a.depth, multipv });
  }

  function doAnalyze(fen, depth, brilliant) {
    startEngine({ fen, depth, brilliant }, brilliant ? 5 : 3);
  }

  function stopAnalysis() {
    if (gameJob) return; // engine đang phân tích cả ván - không để thao tác khác cắt ngang
    if (currentAnalysis) send({ type: 'SF_STOP', id: currentAnalysis.id });
    currentAnalysis = null;
  }

  // Lệnh tới engine bị thất lạc (service worker bị tắt giữa chừng...) -> không bao giờ có kết quả,
  // review kẹt ở "Reviewing..." và nước đi không có đánh giá. Gửi lại nếu engine im lặng quá lâu.
  const STALL_NO_OUTPUT_MS = 4000;   // chưa nhận được dòng nào
  const STALL_SILENT_MS = 30000;     // đã có output nhưng im lặng quá lâu
  function checkEngineStall() {
    const a = currentAnalysis;
    if (!a || !engineReady) return;
    const now = Date.now();
    const stalled = a.lastOutput ? now - a.lastOutput > STALL_SILENT_MS : now - a.sentAt > STALL_NO_OUTPUT_MS;
    if (!stalled) return;
    send({ type: 'SF_STOP', id: a.id });
    startEngine(a, a.multipv);
  }

  // ============ BOARD READING ============

  function findBoard() {
    return document.querySelector('wc-chess-board, chess-board, .board');
  }

  // "square-14" -> index (a4 = 24)
  function squareFromEl(el) {
    for (const cls of el.classList) {
      const m = cls.match(/^square-(\d)(\d)$/);
      if (m) {
        const file = parseInt(m[1], 10) - 1;
        const rank = parseInt(m[2], 10) - 1;
        if (file >= 0 && file < 8 && rank >= 0 && rank < 8) return rank * 8 + file;
      }
    }
    return -1;
  }

  function readBoardArray(board) {
    const arr = new Array(64).fill(null);
    board.querySelectorAll('.piece').forEach((el) => {
      if (el.classList.contains('dragging')) return;
      let piece = null;
      for (const cls of el.classList) if (PIECE_MAP[cls]) piece = PIECE_MAP[cls];
      const sq = squareFromEl(el);
      if (piece && sq >= 0) arr[sq] = piece;
    });
    return arr;
  }

  // Đang kéo quân: DOM thiếu quân đang kéo, đọc lúc này ra thế cờ sai. Thả quân sẽ tạo mutation mới.
  function pieceDragging(board) {
    board = board || findBoard();
    return !!(board && board.querySelector('.piece.dragging'));
  }

  function getHighlightSquares(board) {
    const set = new Set();
    board.querySelectorAll('.highlight').forEach((el) => {
      const sq = squareFromEl(el);
      if (sq >= 0) set.add(sq);
    });
    return [...set];
  }

  // Đọc DOM -> FEN đầy đủ (lượt đi, quyền nhập thành, bắt tốt qua đường)
  function getBoardFen() {
    const board = findBoard();
    if (!board) return null;
    const arr = readBoardArray(board);
    const highlights = getHighlightSquares(board);
    const turn = detectTurn(arr, highlights);
    const pos = {
      board: arr,
      turn,
      castling: C.inferCastling(arr),
      ep: detectEnPassant(arr, highlights, turn),
      halfmove: 0,
      fullmove: 1
    };
    const error = C.validatePosition(pos);
    if (error) return { error };
    return { fen: C.toFen(pos), turn, highlights };
  }

  function colorFromLastMove(arr, highlights) {
    if (!highlights.length || highlights.length > 4) return null;
    const colors = new Set(highlights.map((sq) => C.colorOf(arr[sq])).filter(Boolean));
    return colors.size === 1 ? [...colors][0] : null;
  }

  function detectTurn(arr, highlights) {
    const placement = C.placementOf(arr);
    let turn = null;

    // 1. Đồng hồ đang chạy (ván có giờ)
    const active = document.querySelector('.clock-component.clock-player-turn, .clock-player-turn');
    if (active) {
      if (active.classList.contains('clock-white')) turn = 'w';
      else if (active.classList.contains('clock-black')) turn = 'b';
      else if (active.classList.contains('clock-bottom')) turn = playerColor === 'white' ? 'w' : 'b';
      else if (active.classList.contains('clock-top')) turn = playerColor === 'white' ? 'b' : 'w';
    }

    // 2. Ô highlight nước vừa đi: quân đứng ở đó là bên vừa đi
    if (!turn) {
      const mover = colorFromLastMove(arr, highlights);
      if (mover) turn = C.opposite(mover);
    }

    // 3. Nước đang chọn trong move list
    if (!turn) {
      const sel = document.querySelector('.node .selected, .node.selected, [data-ply].selected');
      const node = sel && sel.closest('[data-ply], .node');
      if (node) {
        if (node.classList.contains('white-move')) turn = 'b';
        else if (node.classList.contains('black-move')) turn = 'w';
        else if (node.dataset.ply) turn = parseInt(node.dataset.ply, 10) % 2 === 1 ? 'b' : 'w';
      }
    }

    // 4. Không chắc chắn: giữ kết quả cũ nếu thế cờ chưa đổi (vd. đang chọn quân), không thì trắng đi
    if (!turn) turn = turnCache.placement === placement && turnCache.turn ? turnCache.turn : 'w';

    turnCache = { placement, turn };
    return turn;
  }

  function detectEnPassant(arr, highlights, turn) {
    const mover = C.opposite(turn);
    const pawn = mover === 'w' ? 'P' : 'p';
    for (const to of highlights) {
      if (arr[to] !== pawn) continue;
      const from = to + (mover === 'w' ? -16 : 16);
      const mid = (from + to) / 2;
      if (from >= 0 && from < 64 && highlights.includes(from) && !arr[from] && !arr[mid] &&
          C.rankOf(to) === (mover === 'w' ? 3 : 4)) {
        return mid;
      }
    }
    return null;
  }

  function detectPlayerColor() {
    const board = findBoard();
    if (!board) return 'white';
    if (board.classList.contains('flipped')) return 'black';
    if (board.hasAttribute('is-flipped') || board.getAttribute('data-flipped') === 'true') return 'black';

    // Đối chiếu vị trí hiển thị của các quân với ô của chúng (thay cho heuristic vị trí vua cũ,
    // vốn sai khi vua trắng lên nửa trên bàn cờ trong tàn cuộc)
    const br = board.getBoundingClientRect();
    if (br.height < 10) return playerColor;
    let normal = 0, flipped = 0;
    board.querySelectorAll('.piece').forEach((el) => {
      const sq = squareFromEl(el);
      if (sq < 0) return;
      const r = el.getBoundingClientRect();
      const row = Math.floor(((r.top + r.height / 2) - br.top) / br.height * 8);
      if (row === 7 - C.rankOf(sq)) normal++;
      else if (row === C.rankOf(sq)) flipped++;
    });
    if (normal === flipped) return playerColor;
    return flipped > normal ? 'black' : 'white';
  }

  // ============ UI PANEL ============

  function createPanel() {
    if (panel) return;

    panel = document.createElement('div');
    panel.id = 'chess-helper-panel';
    panel.innerHTML = `
      <div class="ch-header">
        <span class="ch-title">Chess Helper</span>
        <div class="ch-header-actions">
          <label class="ch-toggle">
            <input type="checkbox" id="ch-enabled" checked>
            <span class="ch-slider"></span>
          </label>
          <button type="button" class="ch-collapse-btn" id="ch-collapse" title="Ẩn/hiện menu (Alt+H)">&#9662;</button>
        </div>
      </div>
      <div class="ch-content">
        <div class="ch-section ch-review-section">
          <div class="ch-row">
            <span class="ch-label ch-label-inline">Move review</span>
            <label class="ch-toggle ch-toggle-review">
              <input type="checkbox" id="ch-review">
              <span class="ch-slider"></span>
            </label>
          </div>
          <div id="ch-review-body" class="ch-review-body" hidden>
            <div id="ch-review-result" class="ch-review-result"></div>
            <div class="ch-label">Review depth: <span id="ch-rdepth-value">${reviewDepth}</span></div>
            <input type="range" id="ch-rdepth" min="10" max="22" value="${reviewDepth}">
          </div>
        </div>
        <div class="ch-section" id="ch-best-section">
          <div class="ch-label">Best Move</div>
          <div class="ch-best-move" id="ch-best-move">-</div>
        </div>
        <div class="ch-section">
          <div class="ch-label">Evaluation</div>
          <div class="ch-eval" id="ch-eval">0.0</div>
        </div>
        <div class="ch-section" id="ch-top-section">
          <div class="ch-label">Top Moves</div>
          <div class="ch-moves-list" id="ch-moves-list">
            <div class="ch-move-item">-</div>
          </div>
        </div>
        <div class="ch-section ch-brilliant-section" id="ch-brilliant-section">
          <div class="ch-row">
            <span class="ch-label ch-label-inline">Brilliant mode <span class="ch-bang">!!</span></span>
            <label class="ch-toggle ch-toggle-brilliant">
              <input type="checkbox" id="ch-brilliant">
              <span class="ch-slider"></span>
            </label>
          </div>
          <div id="ch-brilliant-body" class="ch-brilliant-body" hidden>
            <div class="ch-label">Search depth: <span id="ch-bdepth-value">${brilliantDepth}</span></div>
            <input type="range" id="ch-bdepth" min="12" max="24" value="${brilliantDepth}">
            <div id="ch-brilliant-result" class="ch-brilliant-result"></div>
          </div>
        </div>
        <div class="ch-section" id="ch-depth-section">
          <div class="ch-label">Depth: <span id="ch-depth-value">${analysisDepth}</span></div>
          <input type="range" id="ch-depth" min="10" max="20" value="${analysisDepth}">
        </div>
        <div class="ch-section ch-game-section">
          <div class="ch-label">Game report</div>
          <div class="ch-game-info" id="ch-game-info">Waiting for moves...</div>
          <div class="ch-game-progress" id="ch-game-progress" hidden><div class="ch-gp-fill"></div></div>
          <div class="ch-game-actions">
            <button type="button" class="ch-btn ch-btn-primary" id="ch-game-analyze">Analyze game</button>
            <button type="button" class="ch-btn" id="ch-game-open">Report</button>
          </div>
          <div class="ch-label">Report depth: <span id="ch-gdepth-value">${gameDepth}</span></div>
          <input type="range" id="ch-gdepth" min="8" max="22" value="${gameDepth}">
        </div>
        <div class="ch-status" id="ch-status">Loading engine...</div>
      </div>
    `;
    document.body.appendChild(panel);

    document.getElementById('ch-collapse').addEventListener('click', () => {
      setPanelCollapsed(!panelCollapsed);
      store({ panelCollapsed });
    });
    // Alt+H: ẩn/hiện menu nhanh
    document.addEventListener('keydown', (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.code !== 'KeyH') return;
      e.preventDefault();
      setPanelCollapsed(!panelCollapsed);
      store({ panelCollapsed });
    });

    document.getElementById('ch-enabled').addEventListener('change', (e) => {
      setEnabled(e.target.checked);
      store({ enabled: isEnabled });
    });

    document.getElementById('ch-depth').addEventListener('input', (e) => {
      analysisDepth = parseInt(e.target.value, 10);
      document.getElementById('ch-depth-value').textContent = analysisDepth;
    });
    document.getElementById('ch-depth').addEventListener('change', () => {
      if (isEnabled && !brilliantActive()) { currentFen = ''; analyzePosition(); }
    });

    document.getElementById('ch-brilliant').addEventListener('change', (e) => {
      setBrilliantMode(e.target.checked);
      store({ brilliantMode });
    });

    document.getElementById('ch-bdepth').addEventListener('input', (e) => {
      brilliantDepth = parseInt(e.target.value, 10);
      document.getElementById('ch-bdepth-value').textContent = brilliantDepth;
    });
    document.getElementById('ch-bdepth').addEventListener('change', () => {
      store({ brilliantDepth });
      if (isEnabled && brilliantActive()) { currentFen = ''; analyzePosition(); }
    });

    document.getElementById('ch-review').addEventListener('change', (e) => {
      setReviewMode(e.target.checked);
      store({ reviewMode });
    });

    document.getElementById('ch-rdepth').addEventListener('input', (e) => {
      reviewDepth = parseInt(e.target.value, 10);
      document.getElementById('ch-rdepth-value').textContent = reviewDepth;
    });
    document.getElementById('ch-rdepth').addEventListener('change', () => {
      store({ reviewDepth });
      if (isEnabled && reviewMode) { currentFen = ''; analyzePosition(); }
    });

    document.getElementById('ch-game-analyze').addEventListener('click', () => {
      if (gameJob) cancelGameJob();
      else if (recorder.game) startGameAnalysis(recorder.game.id, true);
    });
    document.getElementById('ch-game-open').addEventListener('click', () => openReport());
    document.getElementById('ch-gdepth').addEventListener('input', (e) => {
      gameDepth = parseInt(e.target.value, 10);
      document.getElementById('ch-gdepth-value').textContent = gameDepth;
    });
    document.getElementById('ch-gdepth').addEventListener('change', () => {
      store({ gameDepth });
      if (reportGameId) renderReport();
    });

    renderBrilliantSection(null);
    applyModeLayout();
    updateGameSection();
  }

  function store(obj) {
    try { chrome.storage.local.set(obj); } catch (err) { /* extension reloaded */ }
  }

  function setPanelCollapsed(value) {
    panelCollapsed = !!value;
    if (!panel) return;
    panel.classList.toggle('ch-collapsed', panelCollapsed);
    const btn = document.getElementById('ch-collapse');
    if (btn) {
      btn.innerHTML = panelCollapsed ? '&#9656;' : '&#9662;';
      btn.setAttribute('aria-expanded', String(!panelCollapsed));
    }
  }

  function setEnabled(value) {
    isEnabled = value;
    const cb = document.getElementById('ch-enabled');
    if (cb) cb.checked = value;
    if (isEnabled) {
      currentFen = '';
      analyzePosition();
    } else {
      stopAnalysis();
      clearArrows();
      updatePanel({ bestMove: '-', eval: '-', moves: [], status: 'Disabled', brilliant: null });
    }
    positionEvalBar();
  }

  function setReviewMode(value) {
    reviewMode = !!value;
    const cb = document.getElementById('ch-review');
    if (cb) cb.checked = reviewMode;
    stopAnalysis();
    clearArrows();
    reviewTarget = null;
    applyModeLayout();
    if (reviewMode) {
      renderReviewCard({ state: 'waiting' });
    } else {
      updatePanel({ eval: '-' });
      renderBrilliantSection(null);
    }
    positionEvalBar();
    currentFen = '';
    if (isEnabled) analyzePosition();
  }

  // Review mode ẩn các phần gợi ý nước đi (best move, top moves, brilliant, depth)
  function applyModeLayout() {
    const hide = (id, hidden) => { const el = document.getElementById(id); if (el) el.hidden = hidden; };
    hide('ch-review-body', !reviewMode);
    hide('ch-best-section', reviewMode);
    hide('ch-top-section', reviewMode);
    hide('ch-brilliant-section', reviewMode);
    renderBrilliantSection(undefined);
  }

  function setBrilliantMode(value) {
    brilliantMode = value;
    const cb = document.getElementById('ch-brilliant');
    if (cb) cb.checked = value;
    renderBrilliantSection(null);
    currentFen = '';
    if (isEnabled) analyzePosition();
  }

  function syncDepthSlider() {
    const slider = document.getElementById('ch-depth');
    const value = document.getElementById('ch-depth-value');
    if (slider) slider.value = analysisDepth;
    if (value) value.textContent = analysisDepth;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // result: undefined = giữ nguyên, null = trạng thái chờ, object = kết quả classify
  function renderBrilliantSection(result) {
    const body = document.getElementById('ch-brilliant-body');
    const box = document.getElementById('ch-brilliant-result');
    const depthSection = document.getElementById('ch-depth-section');
    if (!body || !box) return;

    body.hidden = !brilliantMode;
    if (depthSection) depthSection.hidden = brilliantActive() || reviewMode;
    if (!brilliantMode || result === undefined) return;

    if (!brilliantAllowed()) {
      box.className = 'ch-brilliant-result ch-b-muted';
      box.textContent = 'Only works vs Computer (Play → Computer) or on Analysis / Game Review pages.';
      return;
    }

    if (!result) {
      box.className = 'ch-brilliant-result ch-b-muted';
      box.textContent = 'Searching for sacrifices...';
      return;
    }

    const hit = result.brilliant || result.great;
    if (!hit) {
      box.className = 'ch-brilliant-result ch-b-muted';
      box.textContent = 'No brilliant move in this position.';
      return;
    }

    const isBrilliant = hit.type === 'brilliant';
    const sac = hit.sacrificed
      ? `Sacrifices the ${hit.sacrificed.name}${hit.sacrificed.square ? ' on ' + hit.sacrificed.square : ''}`
      : 'Only move that keeps the advantage';
    box.className = 'ch-brilliant-result ' + (isBrilliant ? 'ch-b-brilliant' : 'ch-b-great');
    box.innerHTML = `
      <div class="ch-b-head"><span class="ch-b-tag">${isBrilliant ? '!!' : '!'}</span>
        <span class="ch-b-move">${escapeHtml(hit.san)}</span>
        <span class="ch-b-eval">${escapeHtml(formatScore(hit.score))}</span></div>
      <div class="ch-b-detail">${isBrilliant ? 'Brilliant' : 'Great move'} · ${escapeHtml(sac)}</div>
      <div class="ch-b-pv">${escapeHtml(hit.pvSan)}</div>`;
  }

  function updatePanel({ bestMove, eval: evaluation, moves, status, brilliant }) {
    const bestMoveEl = document.getElementById('ch-best-move');
    const evalEl = document.getElementById('ch-eval');
    const movesListEl = document.getElementById('ch-moves-list');
    const statusEl = document.getElementById('ch-status');

    if (bestMoveEl && bestMove !== undefined) bestMoveEl.textContent = bestMove;

    if (evalEl && evaluation !== undefined) {
      evalEl.textContent = evaluation;
      evalEl.className = 'ch-eval';
      const s = String(evaluation);
      if (s.startsWith('#')) {
        evalEl.classList.add(s.startsWith('#-') ? 'ch-eval-bad' : 'ch-eval-good');
      } else {
        const n = parseFloat(s);
        if (!isNaN(n)) {
          if (n > 0.5) evalEl.classList.add('ch-eval-good');
          else if (n < -0.5) evalEl.classList.add('ch-eval-bad');
        }
      }
    }

    if (movesListEl && moves) {
      movesListEl.innerHTML = moves.slice(0, 3).map((m, i) =>
        `<div class="ch-move-item">${i + 1}. ${escapeHtml(m.move)} (${escapeHtml(m.eval)})</div>`
      ).join('') || '<div class="ch-move-item">-</div>';
    }

    if (statusEl && status !== undefined) statusEl.textContent = status;
    if (brilliant !== undefined) renderBrilliantSection(brilliant);
  }

  // ============ ANALYSIS ============

  function analyzePosition() {
    if (!isEnabled || pieceDragging()) return;

    const read = getBoardFen();
    if (!read) {
      updatePanel({ status: 'Board not found' });
      return;
    }
    if (read.error) {
      // Thường do đọc DOM giữa lúc quân đang di chuyển - đợi mutation tiếp theo
      updatePanel({ status: 'Waiting for board (' + read.error + ')' });
      return;
    }

    // Đang phân tích cả ván: tạm dừng gợi ý / review nước đi (tiếp tục khi phân tích xong)
    if (gameJob) return;

    if (reviewMode) { reviewPosition(read); return; }

    const brilliant = brilliantActive();
    const mode = getPageMode();
    const myTurn = read.turn === (playerColor === 'white' ? 'w' : 'b');

    // Trang phân tích: phân tích cả hai bên. Đang chơi: chỉ phân tích lượt của mình.
    if (mode !== 'analysis' && !myTurn) {
      currentFen = '';
      stopAnalysis();
      clearArrows();
      updatePanel({ bestMove: '-', eval: '-', moves: [], status: "Opponent's turn",
        brilliant: brilliantMode ? null : undefined });
      if (brilliantMode && brilliantAllowed()) {
        const box = document.getElementById('ch-brilliant-result');
        if (box) box.textContent = "Waiting for your turn...";
      }
      return;
    }

    const key = read.fen + (brilliant ? '|b' + brilliantDepth : '');
    if (key === currentFen) return;
    currentFen = key;

    clearArrows();
    updatePanel({ bestMove: '...', status: 'Analyzing...', brilliant: brilliantMode ? null : undefined });
    doAnalyze(read.fen, brilliant ? brilliantDepth : analysisDepth, brilliant);
  }

  function formatMove(uciMove) {
    if (!uciMove || uciMove.length < 4) return uciMove || '-';
    const from = uciMove.substring(0, 2);
    const to = uciMove.substring(2, 4);
    const promotion = uciMove[4] || '';
    return `${from.toUpperCase()} → ${to.toUpperCase()}${promotion ? '=' + promotion.toUpperCase() : ''}`;
  }

  function formatScore(score) {
    if (!score) return '0.0';
    if (score.type === 'mate') return '#' + score.value;
    const pawns = score.value / 100;
    return (pawns >= 0 ? '+' : '') + pawns.toFixed(1);
  }

  // ============ MOVE REVIEW ============
  // Mỗi thế cờ được phân tích 1 lần (MultiPV 3) và cache theo FEN: kết quả vừa là "thế sau" của nước
  // vừa đi, vừa là "thế trước" của nước tiếp theo.

  function lruSet(map, key, value) {
    map.delete(key);
    map.set(key, value);
    if (map.size > REVIEW_CACHE_MAX) map.delete(map.keys().next().value);
  }

  function cached(fen) {
    const e = reviewCache.get(fen);
    return e && e.depth >= reviewDepth ? e : null;
  }

  // Thế cờ mới trên bàn: tìm nước vừa đi (so với thế trước), rồi phân tích thế trước + thế sau
  function reviewPosition(read) {
    const pos = C.parseFen(read.fen);
    const placement = C.placementOf(pos.board);
    const force = currentFen === '';
    if (!force && reviewLast && reviewLast.placement === placement) { refreshReviewOverlay(); return; }

    // Tìm nước nối từ thế vừa xử lý (có thể 2-3 nước lọt vào cùng 1 lần đọc: máy đáp ngay sau nước của mình).
    // Không được thì thử từ thế tin cậy trước lần đọc lạ gần nhất (bàn cờ đọc dở giữa chừng).
    let found = null;
    let base = null;
    for (const b of [reviewLast, reviewAnchor]) {
      if (!b || b.placement === placement) continue;
      found = MR.findMoves(b.fen, pos.board, read.highlights);
      if (found) { base = b; break; }
    }
    // Nước đầu do bên KHÔNG tới lượt đi (theo chuỗi nước đã biết): lùi nước, takeback hoặc premove
    const flipped = !!found && base.trusted && found[0].before.turn !== C.parseFen(base.fen).turn;
    const known = reviewTransitions.get(placement) || null;

    let transition = null;
    if (known && !(found && found.length === 1 && !flipped)) {
      // Quay lại thế cờ đã biết (lùi/tiến nước trên trang phân tích, takeback...)
      transition = known;
    } else if (found) {
      // Premove: chess.com hiện sẵn quân ở ô đích khi đối phương chưa đi -> chưa phải nước thật, giữ review cũ
      if (flipped && found.length === 1 && getPageMode() !== 'analysis') { refreshReviewOverlay(); return; }
      for (const step of found) {
        transition = { beforeFen: C.toFen(step.before), afterFen: C.toFen(step.after), uci: step.uci, mover: step.before.turn };
        lruSet(reviewTransitions, C.placementOf(step.after.board), transition);
      }
    }
    const fen = transition ? transition.afterFen : read.fen;
    const turn = C.parseFen(fen).turn;
    // Lượt đi suy ra từ nước vừa đi đáng tin hơn đọc DOM
    turnCache = { placement, turn };

    // Nước vừa đi là của đối phương -> vẫn review (và giữ badge) nước gần nhất của mình ngay trước đó,
    // nếu không nước của mình sẽ bị bỏ dở khi máy đáp trả trước lúc engine phân tích xong
    let own = null;
    const myColor = playerColor === 'black' ? 'b' : 'w';
    if (transition && transition.mover !== myColor) {
      const prev = reviewTransitions.get(C.placementOf(C.parseFen(transition.beforeFen).board));
      if (prev && prev.mover === myColor && prev.afterFen === transition.beforeFen) own = prev;
    }

    // Thế lạ (không nối được nước nào, vd. đọc DOM dở dang): nhớ thế tin cậy trước đó cho lần đọc sau
    reviewAnchor = !transition && reviewLast && reviewLast.trusted ? reviewLast : null;
    reviewLast = { fen, placement, trusted: !!transition };
    currentFen = 'review:' + placement;
    reviewTarget = { fen, turn, transition, own };

    renderReview(reviewTarget);

    // Search đang chạy vẫn cần cho thế mới (thường là thế trước nước vừa đi) -> để nó chạy tiếp
    const a = currentAnalysis;
    if (a && a.review && a.depth >= reviewDepth && reviewNeeded(reviewTarget).includes(a.fen)) return;
    stopAnalysis();
    runReviewQueue();
  }

  // Các thế cần phân tích: thế hiện tại trước (thanh thế trận cập nhật nhanh), rồi nước cuối, rồi nước của mình
  function reviewNeeded(t) {
    const needed = [t.fen];
    if (t.transition) needed.push(t.transition.beforeFen);
    if (t.own) needed.push(t.own.beforeFen);
    return needed;
  }

  function runReviewQueue() {
    const t = reviewTarget;
    if (!t || !isEnabled || !reviewMode) return;
    renderReview(t);
    const missing = reviewNeeded(t).find((f) => !cached(f));
    if (!missing) { updatePanel({ status: `Reviewed (d${reviewDepth})` }); return; }

    startEngine({ fen: missing, depth: reviewDepth, review: true }, 3);
  }

  function handleReviewOutput(a, line) {
    const t = reviewTarget;
    const info = BD.parseInfo(line);
    if (info) {
      engineReady = true;
      if (!info.bound) a.lines[info.multipv] = info;
      if (info.multipv === 1) {
        if (t && a.fen === t.fen) updateEval(info.score, t.turn);
        updatePanel({ status: `Review depth ${info.depth}/${a.depth}...` });
      }
      return;
    }
    if (!line.startsWith('bestmove')) return;
    currentAnalysis = null;
    const lines = Object.values(a.lines).sort((x, y) => x.multipv - y.multipv);
    lruSet(reviewCache, a.fen, { lines, depth: a.depth });
    runReviewQueue();
  }

  // Đánh giá 1 nước nếu cả thế trước và sau đã có trong cache
  function classifyTransition(tr) {
    if (!tr) return null;
    const before = cached(tr.beforeFen);
    const after = cached(tr.afterFen);
    if (!before || !after) return null;
    try {
      return MR.classifyMove(
        { fen: tr.beforeFen, lines: before.lines },
        { fen: tr.afterFen, lines: after.lines },
        tr.uci);
    } catch (err) {
      console.error('Move review failed:', err);
      return null;
    }
  }

  // Vẽ những gì đã có: thanh thế trận, badge nước cuối, badge nước gần nhất của mình
  function renderReview(t) {
    const after = cached(t.fen);
    const afterScore = after ? MR.positionScore(t.fen, after.lines) : null;
    if (after) updateEval(afterScore, t.turn);

    const result = classifyTransition(t.transition);
    const own = classifyTransition(t.own);

    clearArrows();
    reviewBadges = 0;
    const badges = [result, own && (!result || own.uci.slice(2, 4) !== result.uci.slice(2, 4)) ? own : null]
      .filter(Boolean);
    if (badges.length) {
      const svg = createArrowLayer();
      if (svg) {
        badges.forEach((r) => drawBadge(svg, r.uci.slice(2, 4), r.symbol, r.color));
        reviewBadges = badges.length;
      }
    }

    if (result) renderReviewCard({ state: 'done', result, afterScore, turn: t.turn, own });
    else renderReviewCard({ state: t.transition ? 'analyzing' : after ? 'nomove' : 'waiting' });
  }

  // chess.com có thể dựng lại phần tử bàn cờ (resize, đổi layout, kết thúc ván...) và xóa lớp SVG của
  // extension trong khi thế cờ không đổi -> huy hiệu biến mất. Vẽ lại nếu lớp SVG không còn trên trang.
  function refreshReviewOverlay() {
    if (!isEnabled || !reviewMode || gameJob || !reviewTarget || !reviewBadges) return;
    if (arrowSvg && arrowSvg.isConnected) return;
    renderReview(reviewTarget);
  }

  // Điểm theo góc nhìn quân trắng: "+1.2", "-0.4", "#3", "#-2", "1-0"
  function formatWhiteScore(score, turn) {
    if (score && score.type === 'mate' && score.value === 0) return turn === 'w' ? '0-1' : '1-0';
    return formatScore(MR.whiteScore(score, turn));
  }

  function updateEval(score, turn) {
    updatePanel({ eval: formatWhiteScore(score, turn) });
    renderEvalBar(score, turn);
  }

  function renderReviewCard({ state, result, afterScore, turn, own }) {
    const box = document.getElementById('ch-review-result');
    if (!box) return;
    if (state !== 'done') {
      box.className = 'ch-review-result ch-b-muted';
      box.textContent = state === 'analyzing' ? 'Reviewing last move...'
        : state === 'nomove' ? 'Position evaluated. Play a move to review it.'
          : 'Waiting for a move...';
      return;
    }
    const mover = result.mover === 'w' ? 'White' : 'Black';
    box.className = 'ch-review-result ch-r-done';
    box.style.setProperty('--ch-r-color', result.color);
    box.innerHTML = `
      <div class="ch-r-head">
        <span class="ch-r-tag">${escapeHtml(result.symbol)}</span>
        <span class="ch-r-move">${escapeHtml(result.san)}</span>
        <span class="ch-r-label">${escapeHtml(result.label)}</span>
      </div>
      <div class="ch-r-detail">${mover} · ${escapeHtml(formatWhiteScore(result.bestScore, result.mover))} → ${escapeHtml(formatWhiteScore(afterScore, turn))}</div>
      ${result.bestSan ? `<div class="ch-r-best">Best was <b>${escapeHtml(result.bestSan)}</b></div>` : ''}
      ${own ? `<div class="ch-r-best">Your move: <b style="color:${own.color}">${escapeHtml(own.symbol)} ${escapeHtml(own.san)}</b>
        ${escapeHtml(own.label)}${own.bestSan ? ` · best ${escapeHtml(own.bestSan)}` : ''}</div>` : ''}`;
  }

  // ============ GAME RECORD ============
  // Mỗi thế cờ đọc được đưa vào Recorder (suy ra nước đi). Ván được lưu vào storage 'chGames'
  // để xem lại / phân tích sau, kể cả khi đã rời trang.

  function recordPosition() {
    const board = findBoard();
    if (!board || pieceDragging(board)) return;
    const read = getBoardFen();
    if (!read || read.error) return;
    if (!recorder.game && !resumeTried) {
      resumeTried = true;
      const recent = gamesHistory.filter((g) => Date.now() - (g.updatedAt || 0) < RESUME_WINDOW_MS).slice(0, 5);
      if (recorder.tryResume(recent, read.fen)) { updateGameSection(); return; }
    }
    const res = recorder.observe(read.fen);
    if (res === 'nav') updateGameSection();
  }

  function onRecordChange(game) {
    if (!game.url) game.url = location.origin + location.pathname;
    saveGame(game);
    updateGameSection();
    if (reportGameId === game.id && RUI.isOpen()) renderReport();
  }

  // Tên + rating người chơi (best-effort, DOM chess.com có thể thay đổi)
  function readPlayers() {
    const read = (sel) => {
      const box = document.querySelector(sel);
      if (!box) return null;
      const nameEl = box.querySelector('.user-username-component, .cc-user-username-component, ' +
        '[data-test-element="user-tagline-username"], .user-tagline-username');
      const ratingEl = box.querySelector('.user-tagline-rating, .cc-user-rating-white, [data-cy="user-tagline-rating"]');
      const name = nameEl && nameEl.textContent.trim();
      const rating = ratingEl && (ratingEl.textContent.match(/\d{3,4}/) || [])[0];
      return name ? { name, rating: rating || null } : null;
    };
    const top = read('#board-layout-player-top, .board-layout-top, .player-top');
    const bottom = read('#board-layout-player-bottom, .board-layout-bottom, .player-bottom');
    const bottomWhite = playerColor !== 'black';
    return { w: bottomWhite ? bottom : top, b: bottomWhite ? top : bottom };
  }

  // Kết quả ván hiển thị trên trang (thắng do hết giờ / xin thua... không suy ra được từ bàn cờ)
  function readResult() {
    for (const el of document.querySelectorAll('.game-result, .game-over-header-component, .game-result-component')) {
      const m = el.textContent.match(/1-0|0-1|½-½|1\/2-1\/2/);
      if (m) return m[0] === '½-½' ? '1/2-1/2' : m[0];
    }
    return null;
  }

  // Danh sách nước trong move list của chess.com (dòng chính) -> mảng SAN. Best-effort.
  function readMoveListSans() {
    const nodes = document.querySelectorAll('wc-simple-move-list .node, .move-list .node, ' +
      '.main-line-row .node, vertical-move-list .node');
    const seen = new Set();
    const sans = [];
    nodes.forEach((node) => {
      if (seen.has(node)) return;
      seen.add(node);
      if (node.closest('.subline, .variation, [class*="subline"]')) return;
      const content = node.querySelector('.node-highlight-content') || node;
      let s = '';
      content.childNodes.forEach((ch) => {
        if (ch.nodeType === 3) s += ch.textContent;
        else if (ch.nodeType === 1) {
          const fig = ch.getAttribute('data-figurine');
          if (fig) s += fig;
          else if (/^[a-hKQRBNO1-8x=+#-]+$/.test(ch.textContent.trim())) s += ch.textContent.trim();
        }
      });
      s = s.trim();
      if (s) sans.push(s);
    });
    return sans;
  }

  // Bổ sung ván đang ghi bằng move list của trang (vd. mở trang phân tích giữa chừng / bị lỡ nhiều nước).
  // Chỉ dùng khi move list chứa đúng các nước đã ghi.
  function syncFromMoveList(game) {
    let dom;
    try { dom = GR.fromSanList(GR.START_FEN, readMoveListSans()); } catch (e) { return game; }
    if (!dom.length) return game;
    const r = GR.replay(GR.START_FEN, dom);
    const startPlacement = game.startFen.split(' ')[0];
    const k = r.fens.findIndex((f) => f.split(' ')[0] === startPlacement);
    if (k < 0) return game;
    const tail = dom.slice(k, k + game.moves.length);
    if (tail.length !== game.moves.length || tail.some((m, i) => m !== game.moves[i])) return game;
    if (k === 0 && dom.length === game.moves.length) return game;
    recorder.load(Object.assign({}, game, { startFen: GR.START_FEN, moves: dom, analysis: null }), dom.length);
    saveGame(recorder.game, true);
    return recorder.game;
  }

  function saveGame(game, immediate) {
    if (!game || game.moves.length < 2) return;
    if (recorder.game && game.id === recorder.game.id) {
      const p = readPlayers();
      game.players = { w: p.w || (game.players && game.players.w) || null, b: p.b || (game.players && game.players.b) || null };
      if (!game.result || game.result === '*') game.result = readResult() || '*';
    }
    pendingSaves.set(game.id, game);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSaves, immediate ? 0 : 1000);
  }

  function flushSaves() {
    clearTimeout(saveTimer);
    if (!pendingSaves.size) return;
    for (const g of pendingSaves.values()) {
      const copy = JSON.parse(JSON.stringify(g));
      gamesHistory = [copy].concat(gamesHistory.filter((x) => x.id !== g.id));
    }
    pendingSaves.clear();
    gamesHistory = gamesHistory.slice(0, GAMES_MAX);
    store({ chGames: gamesHistory });
  }

  function getGame(id) {
    if (recorder.game && recorder.game.id === id) return recorder.game;
    return gamesHistory.find((g) => g.id === id) || null;
  }

  function listGames() {
    const all = gamesHistory.slice();
    const cur = recorder.game;
    if (cur && cur.moves.length && !all.some((g) => g.id === cur.id)) all.unshift(cur);
    return all.map((g) => {
      const d = new Date(g.createdAt || g.updatedAt || Date.now());
      const time = d.toLocaleDateString(undefined, { day: '2-digit', month: '2-digit' }) + ' ' +
        d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
      const p = g.players || {};
      const names = `${(p.w && p.w.name) || 'White'} vs ${(p.b && p.b.name) || 'Black'}`;
      const flags = (cur && g.id === cur.id ? ' · current' : '') + (g.analysis ? ' · ✓' : '');
      return { id: g.id, label: `${time} · ${names} · ${Math.ceil(g.moves.length / 2)} moves${flags}` };
    });
  }

  function reportFor(game) {
    if (!game || !game.analysis || !game.analysis.evals) return null;
    const key = `${game.id}:${game.moves.length}:${game.analysis.at}`;
    if (reportCache.key !== key) {
      let report = null;
      try { report = GR.buildReport(game, game.analysis.evals); } catch (err) { console.error('Game report failed:', err); }
      reportCache = { key, report };
    }
    return reportCache.report;
  }

  // ============ GAME ANALYSIS ============
  // Phân tích lần lượt mọi thế cờ của ván (MultiPV 3) bằng engine chung; trong lúc đó gợi ý / review tạm dừng.

  const compactLines = (lines) => (lines || []).map((l) => ({
    multipv: l.multipv, move: l.move, score: l.score, depth: l.depth, pv: (l.pv || []).slice(0, 8)
  }));

  function startGameAnalysis(gameId, open) {
    if (gameJob) return;
    let game = getGame(gameId);
    if (!game) return;
    if (recorder.game && game.id === recorder.game.id) game = syncFromMoveList(game);
    if (!game.moves.length) return;

    const fens = GR.replay(game.startFen, game.moves).fens;
    const prev = game.analysis && game.analysis.depth >= gameDepth ? game.analysis.evals || [] : [];
    const evals = fens.map((fen, i) => {
      if (prev[i]) return prev[i];
      const c = reviewCache.get(fen);
      return c && c.depth >= gameDepth ? compactLines(c.lines) : null;
    });

    stopAnalysis();
    clearArrows();
    gameJob = { id: ++gameJobSeq, game, moves: game.moves.slice(), fens, evals, index: 0, depth: gameDepth, open };
    if (open) { reportGameId = game.id; }
    stepGameJob();
  }

  function stepGameJob() {
    const j = gameJob;
    if (!j) return;
    while (j.index < j.fens.length) {
      if (j.evals[j.index]) { j.index++; continue; }
      if (!C.legalMoves(C.parseFen(j.fens[j.index])).length) { j.evals[j.index] = []; j.index++; continue; }
      break;
    }
    if (j.index >= j.fens.length) { finishGameJob(); return; }

    renderGameProgress();
    const fen = j.fens[j.index];
    startEngine({ fen, depth: j.depth, game: true, jobId: j.id }, 3);
  }

  function handleGameOutput(a, line) {
    const info = BD.parseInfo(line);
    if (info) {
      engineReady = true;
      if (!info.bound) a.lines[info.multipv] = info;
      return;
    }
    if (!line.startsWith('bestmove')) return;
    currentAnalysis = null;
    const lines = Object.values(a.lines).sort((x, y) => x.multipv - y.multipv);
    lruSet(reviewCache, a.fen, { lines, depth: a.depth });
    const j = gameJob;
    if (!j || j.id !== a.jobId) return;
    j.evals[j.index] = compactLines(lines);
    j.index++;
    stepGameJob();
  }

  // Lưu kết quả vào ván, nếu ván không bị sửa (rẽ nhánh) trong lúc phân tích
  function applyJobResult(j) {
    const game = getGame(j.game.id) || j.game;
    const samePrefix = j.moves.every((m, i) => game.moves[i] === m);
    if (!samePrefix || !j.evals.some((e) => e)) return null;
    game.analysis = { depth: j.depth, evals: j.evals, at: Date.now() };
    saveGame(game, true);
    return game;
  }

  function finishGameJob() {
    const j = gameJob;
    gameJob = null;
    applyJobResult(j);
    updatePanel({ status: `Game analyzed (d${j.depth})` });
    afterGameJob(j);
  }

  function cancelGameJob() {
    const j = gameJob;
    if (!j) return;
    gameJob = null;
    if (currentAnalysis && currentAnalysis.game) {
      send({ type: 'SF_STOP', id: currentAnalysis.id });
      currentAnalysis = null;
    }
    applyJobResult(j); // giữ phần đã phân tích (report hiển thị dạng "partial")
    updatePanel({ status: 'Game analysis cancelled' });
    afterGameJob(j);
  }

  function afterGameJob(j) {
    updateGameSection();
    if (j.open || reportGameId === j.game.id) openReport(j.game.id);
    currentFen = '';
    if (isEnabled) analyzePosition();
  }

  function renderGameProgress() {
    const j = gameJob;
    const done = j ? j.evals.filter((e) => e).length : 0;
    if (j) updatePanel({ status: `Analyzing game ${done}/${j.fens.length} (d${j.depth})...` });
    updateGameSection();
    if (j && reportGameId === j.game.id && RUI.isOpen()) renderReport();
  }

  // ============ REPORT WINDOW ============

  function openReport(gameId) {
    const id = gameId || (recorder.game && recorder.game.moves.length ? recorder.game.id : null) ||
      (gamesHistory[0] && gamesHistory[0].id);
    if (!id || !getGame(id)) {
      updatePanel({ status: 'No recorded game yet' });
      return;
    }
    reportGameId = id;
    renderReport();
  }

  function renderReport() {
    const game = reportGameId && getGame(reportGameId);
    if (!game) return;
    const j = gameJob;
    RUI.render({
      game,
      report: reportFor(game),
      games: listGames(),
      orientation: playerColor,
      depth: gameDepth,
      busy: j && j.game.id === game.id
        ? { done: j.evals.filter((e) => e).length, total: j.fens.length, depth: j.depth } : null,
      handlers: {
        analyze: (gid) => startGameAnalysis(gid, true),
        cancel: cancelGameJob,
        select: (gid) => { reportGameId = gid; renderReport(); },
        close: () => { reportGameId = null; }
      }
    });
  }

  function updateGameSection() {
    const info = document.getElementById('ch-game-info');
    const btn = document.getElementById('ch-game-analyze');
    const bar = document.getElementById('ch-game-progress');
    if (!info || !btn || !bar) return;
    const g = recorder.game;
    const n = g ? g.moves.length : 0;
    const j = gameJob;

    let text = n ? `${Math.ceil(n / 2)} moves recorded` : 'Waiting for moves...';
    if (g && g.result && g.result !== '*') text += ` · ${g.result}`;
    const rep = !j && g ? reportFor(g) : null;
    if (rep && rep.players.w.accuracy !== null && rep.players.b.accuracy !== null) {
      text += ` · W ${rep.players.w.accuracy.toFixed(1)}% / B ${rep.players.b.accuracy.toFixed(1)}%`;
    }
    info.textContent = text;

    btn.textContent = j ? 'Cancel' : 'Analyze game';
    btn.disabled = !j && n === 0;
    bar.hidden = !j;
    if (j) {
      const done = j.evals.filter((e) => e).length;
      bar.querySelector('.ch-gp-fill').style.width = Math.round(done / j.fens.length * 100) + '%';
    }
  }

  // ============ EVAL BAR ============

  let evalBar = null;

  function ensureEvalBar() {
    if (evalBar && evalBar.isConnected) return evalBar;
    evalBar = document.createElement('div');
    evalBar.id = 'ch-eval-bar';
    evalBar.innerHTML = '<div class="ch-eb-fill"></div><span class="ch-eb-text">0.0</span>';
    evalBar.hidden = true;
    document.body.appendChild(evalBar);
    return evalBar;
  }

  function renderEvalBar(score, turn) {
    const bar = ensureEvalBar();
    const white = MR.whiteWinPct(score, turn);
    const ws = MR.whiteScore(score, turn);
    let text;
    if (score && score.type === 'mate' && score.value === 0) text = turn === 'w' ? '0-1' : '1-0';
    else if (ws.type === 'mate') text = 'M' + Math.abs(ws.value);
    else text = Math.abs(ws.value / 100).toFixed(1);
    const whiteAhead = white >= 50;

    bar.querySelector('.ch-eb-fill').style.height = white.toFixed(1) + '%';
    const label = bar.querySelector('.ch-eb-text');
    label.textContent = text;
    label.classList.toggle('ch-eb-on-white', whiteAhead);
    // Nhãn nằm ở đầu thanh phía bên đang hơn (giống chess.com)
    label.classList.toggle('ch-eb-bottom', whiteAhead === (playerColor !== 'black'));
    positionEvalBar();
  }

  // Thanh thế trận đặt sát cạnh trái bàn cờ (position: fixed, bám theo vị trí bàn cờ)
  function positionEvalBar() {
    if (!evalBar) return;
    const board = findBoard();
    const r = board && isEnabled && reviewMode ? board.getBoundingClientRect() : null;
    if (!r || r.height < 10) { evalBar.hidden = true; return; }
    const width = Math.max(14, Math.min(26, Math.round(r.width / 32)));
    evalBar.hidden = false;
    evalBar.classList.toggle('ch-eb-flipped', playerColor === 'black');
    evalBar.style.top = r.top + 'px';
    evalBar.style.height = r.height + 'px';
    evalBar.style.width = width + 'px';
    evalBar.style.left = Math.max(0, r.left - width - 6) + 'px';
  }

  // ============ ARROW DRAWING ============

  let arrowSvg = null;

  const ARROW_STYLES = {
    best: { color: 'rgba(0, 180, 80, 0.85)', width: 18 },
    alt: { color: 'rgba(0, 120, 215, 0.7)', width: 12 },
    brilliant: { color: 'rgba(27, 172, 166, 0.95)', width: 20 },
    great: { color: 'rgba(92, 139, 176, 0.95)', width: 18 }
  };

  // Tạo 1 lớp SVG cho cả lượt vẽ (trước đây mỗi mũi tên xóa SVG cũ -> chỉ còn mũi tên cuối)
  function createArrowLayer() {
    const board = findBoard();
    if (!board) return null;
    clearArrows();

    arrowSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    arrowSvg.id = 'ch-arrow-svg';
    arrowSvg.setAttribute('viewBox', '0 0 800 800');
    arrowSvg.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:100;';

    const markers = Object.entries(ARROW_STYLES).map(([name, s]) =>
      `<marker id="ch-head-${name}" markerWidth="12" markerHeight="8" refX="10" refY="4" orient="auto">
         <polygon points="0 0, 12 4, 0 8" fill="${s.color}" /></marker>`).join('');
    arrowSvg.innerHTML = `<defs>${markers}</defs>`;

    if (window.getComputedStyle(board).position === 'static') board.style.position = 'relative';
    board.appendChild(arrowSvg);
    return arrowSvg;
  }

  function squareToCoords(sq) {
    const file = sq.charCodeAt(0) - 97;
    const rank = parseInt(sq[1], 10) - 1;
    if (playerColor === 'black') return { x: (7 - file) * 100 + 50, y: rank * 100 + 50 };
    return { x: file * 100 + 50, y: (7 - rank) * 100 + 50 };
  }

  function drawArrow(svg, uci, kind) {
    if (!uci || uci.length < 4) return;
    const style = ARROW_STYLES[kind] || ARROW_STYLES.alt;
    const from = squareToCoords(uci.slice(0, 2));
    const to = squareToCoords(uci.slice(2, 4));
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const len = Math.sqrt(dx * dx + dy * dy) || 1;

    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line.setAttribute('x1', from.x);
    line.setAttribute('y1', from.y);
    line.setAttribute('x2', to.x - (dx / len) * 15);
    line.setAttribute('y2', to.y - (dy / len) * 15);
    line.setAttribute('stroke', style.color);
    line.setAttribute('stroke-width', style.width);
    line.setAttribute('stroke-linecap', 'round');
    line.setAttribute('marker-end', `url(#ch-head-${kind in ARROW_STYLES ? kind : 'alt'})`);
    svg.appendChild(line);

    if (kind !== 'alt') {
      const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      circle.setAttribute('cx', from.x);
      circle.setAttribute('cy', from.y);
      circle.setAttribute('r', '20');
      circle.setAttribute('fill', style.color.replace(/[\d.]+\)$/, '0.3)'));
      svg.appendChild(circle);
    }
  }

  // Huy hiệu ("!!", "??", ...) ở góc trên phải ô đích
  function drawBadge(svg, sq, text, color) {
    const c = squareToCoords(sq);
    const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.innerHTML = `
      <circle cx="${c.x + 32}" cy="${c.y - 32}" r="22" fill="${color}" stroke="#fff" stroke-width="4"/>
      <text x="${c.x + 32}" y="${c.y - 23}" text-anchor="middle" font-size="26" font-weight="800"
            font-family="Arial, sans-serif" fill="#fff">${escapeHtml(text)}</text>`;
    svg.appendChild(g);
  }

  function clearArrows() {
    if (arrowSvg && arrowSvg.parentNode) arrowSvg.parentNode.removeChild(arrowSvg);
    arrowSvg = null;
  }

  // ============ OBSERVERS ============

  let observedBoard = null;
  let observedClocks = [];
  let boardObserver = null;
  let clockObserver = null;
  let lastPath = location.pathname;

  // Bỏ qua mutation do chính extension gây ra (vẽ/xóa mũi tên)
  function isOwnMutation(r) {
    if (r.target && r.target.closest && r.target.closest('#ch-arrow-svg')) return true;
    if (r.type === 'childList') {
      const nodes = [...r.addedNodes, ...r.removedNodes];
      return nodes.length > 0 && nodes.every((n) => n.id === 'ch-arrow-svg');
    }
    return false;
  }

  function triggerAnalysis() {
    clearTimeout(window.chessHelperDebounce);
    window.chessHelperDebounce = setTimeout(() => {
      const newColor = detectPlayerColor();
      if (newColor !== playerColor) {
        playerColor = newColor;
        currentFen = '';
        clearArrows();
      }
      positionEvalBar();
      recordPosition();
      if (isEnabled) analyzePosition();
    }, 300);
  }

  // Gắn lại observer khi chess.com thay bàn cờ / đồng hồ (điều hướng SPA, ván mới)
  function attachObservers() {
    positionEvalBar();
    const board = findBoard();
    const clocks = [...document.querySelectorAll('.clock-bottom, .clock-top')];
    const sameClocks = clocks.length === observedClocks.length && clocks.every((c, i) => c === observedClocks[i]);

    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      currentFen = '';
      renderBrilliantSection(null);
      triggerAnalysis();
    }
    if (board === observedBoard && sameClocks) return;

    if (boardObserver) boardObserver.disconnect();
    if (clockObserver) clockObserver.disconnect();
    observedBoard = board;
    observedClocks = clocks;
    if (!board) return;

    arrowSvg = null;
    currentFen = '';
    playerColor = detectPlayerColor();

    boardObserver = new MutationObserver((records) => {
      if (records.every(isOwnMutation)) return;
      triggerAnalysis();
    });
    boardObserver.observe(board, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'is-flipped', 'data-flipped']
    });

    clockObserver = new MutationObserver(triggerAnalysis);
    clocks.forEach((clock) => clockObserver.observe(clock, { attributes: true, attributeFilter: ['class'] }));

    triggerAnalysis();
  }

  // ============ INIT ============

  function init() {
    try {
      chrome.storage.local.get(['enabled', 'brilliantMode', 'brilliantDepth', 'reviewMode', 'reviewDepth',
        'gameDepth', 'chGames', 'panelCollapsed'], (result) => {
        if (result.enabled !== undefined) isEnabled = result.enabled;
        if (result.brilliantMode !== undefined) brilliantMode = !!result.brilliantMode;
        if (result.brilliantDepth) brilliantDepth = result.brilliantDepth;
        if (result.reviewMode !== undefined) reviewMode = !!result.reviewMode;
        if (result.reviewDepth) reviewDepth = result.reviewDepth;
        if (result.gameDepth) gameDepth = result.gameDepth;
        if (Array.isArray(result.chGames)) gamesHistory = result.chGames;

        createPanel();
        document.getElementById('ch-enabled').checked = isEnabled;
        document.getElementById('ch-brilliant').checked = brilliantMode;
        document.getElementById('ch-review').checked = reviewMode;
        setPanelCollapsed(!!result.panelCollapsed);
        renderBrilliantSection(null);
        applyModeLayout();
        if (reviewMode) renderReviewCard({ state: 'waiting' });
        window.addEventListener('resize', positionEvalBar);
        window.addEventListener('pagehide', flushSaves);
        window.addEventListener('scroll', positionEvalBar, { capture: true, passive: true });
        initStockfish();
        attachObservers();
        setInterval(() => { attachObservers(); checkEngineStall(); refreshReviewOverlay(); }, 1000);
      });

      // Đồng bộ khi bật/tắt từ popup
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes.brilliantMode && changes.brilliantMode.newValue !== brilliantMode) {
          setBrilliantMode(!!changes.brilliantMode.newValue);
        }
        if (changes.reviewMode && !!changes.reviewMode.newValue !== reviewMode) {
          setReviewMode(!!changes.reviewMode.newValue);
        }
        if (changes.panelCollapsed && !!changes.panelCollapsed.newValue !== panelCollapsed) {
          setPanelCollapsed(!!changes.panelCollapsed.newValue);
        }
      });
    } catch (err) {
      createPanel();
      updatePanel({ status: 'Extension reloaded - refresh page' });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
