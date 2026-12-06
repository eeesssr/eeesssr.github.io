/*!
 * sky-render.js -- muscriptor2sky 网页版图片导出
 * ================================================
 *
 * 把 SkyStudio 琴谱渲染成图片：键位谱（5x3 键盘）或数字谱（简谱）。
 *
 * 这是 muscriptor2sky/render.py 的 JavaScript 移植。和 sky-core.js 不同，
 * 这里不做逐字节对齐 —— PNG 没法逐字节比。但**布局算法**是照搬的：
 * 同样的输入应该得到同样尺寸、同样排布的图。
 *
 * 为什么要单独一个文件：
 *   sky-core.js 是 core.py 的 1:1 移植，被 109 个夹具逐字节校验，
 *   不该混进任何跟「画图」有关的东西。这里只负责呈现。
 *
 * 设计约束：
 *   1. 零依赖，经典脚本，file:// 双击也能用。
 *   2. 不发网络请求 —— 图片完全在本地画。
 *   3. 纯计算部分（buildGrid / plan）不碰 canvas，可以在 Node 里单测。
 *
 * 许可证：MIT
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SkyRender = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var KEY_COLS = 5;
  var KEY_ROWS = 3;
  var KEY_COUNT = KEY_COLS * KEY_ROWS;

  // 最多把一拍切成 16 份（64 分音符），防病态输入
  var MAX_SUBDIVISION = 16;

  var DEGREE_NAMES = ['1', '2', '3', '4', '5', '6', '7',
                      "1'", "2'", "3'", "4'", "5'", "6'", "7'",
                      "1''"];

  var DARK = {
    bg: '#000000',
    fg: '#ffffff',
    grid: '#787878',
    dim: '#969696',
    line: '#ebebeb'
  };
  var LIGHT = {
    bg: '#ffffff',
    fg: '#000000',
    grid: '#5f5f5f',
    dim: '#6e6e6e',
    line: '#141414'
  };

  var FONT_STACK = '"PingFang SC","Microsoft YaHei","Hiragino Sans GB",' +
                   '"Source Han Sans SC","Noto Sans CJK SC",system-ui,sans-serif';

  // 数字谱的列宽/行距（相对字号）
  var NUM_COL_EM = 3.6;
  var NUM_LINE_EM = 1.35;
  var NUM_MIN_LINES = 2;

  // ============================================================ 工具

  function gcd(a, b) {
    a = Math.abs(a);
    b = Math.abs(b);
    while (b) {
      var t = a % b;
      a = b;
      b = t;
    }
    return a;
  }

  function gcdList(values) {
    var g = 0;
    for (var i = 0; i < values.length; i++) g = gcd(g, values[i]);
    return g;
  }

  // Python 的 round() 是 half-to-even，JS Math.round 是 half-up。
  // 这里布局用的都是「就近取整」，差异只在 .5 的边界上，不影响观感，
  // 但既然要跟 Python 版对齐，还是照做。
  function pyRound(x) {
    var f = Math.floor(x);
    var d = x - f;
    if (d > 0.5) return f + 1;
    if (d < 0.5) return f;
    return (f % 2 === 0) ? f : f + 1;
  }

  function fmtNum(v) {
    if (Math.abs(v - Math.round(v)) < 1e-6) return String(Math.round(v));
    return String(Math.round(v * 100) / 100);
  }

  function fmtDuration(ms) {
    var total = Math.round(Math.max(0, ms) / 1000);
    var m = Math.floor(total / 60);
    var s = total % 60;
    return m + ':' + (s < 10 ? '0' + s : String(s));
  }

  function font(size) {
    return Math.max(1, Math.round(size)) + 'px ' + FONT_STACK;
  }

  // ============================================================ 网格

  /**
   * 把 songNotes 摊到时间网格上。
   *
   * 最小格直接取所有时间戳间隔的整数 gcd，不经过 60000/bpm 的浮点换算 ——
   * 后者对 bpm=319.1489361702128 这类值会引入累积误差，导致网格错位。
   * （60000/bpm 理论上是 188.0877...，但谱面里一拍就是 188ms。）
   */
  function buildGrid(song) {
    var notes = (song && song.notes) || [];
    if (!notes.length) throw new Error('琴谱里没有任何音符，无法渲染');

    var bpm = Number(song.bpm);
    if (!isFinite(bpm) || bpm <= 0) bpm = 300;
    var beatMs = 60000.0 / bpm;

    var times = [];
    var t0 = Infinity, t1 = -Infinity;
    for (var i = 0; i < notes.length; i++) {
      var t = Math.trunc(notes[i][0]);
      times.push(t);
      if (t < t0) t0 = t;
      if (t > t1) t1 = t;
    }

    var uniq = times.slice().sort(function (a, b) { return a - b; })
                    .filter(function (v, idx, arr) { return idx === 0 || v !== arr[idx - 1]; });

    var diffs = [];
    for (var j = 1; j < uniq.length; j++) diffs.push(uniq[j] - uniq[j - 1]);

    var cellMs = diffs.length ? gcdList(diffs) : 0;
    if (!(cellMs > 0)) cellMs = beatMs;

    // 格细到超过 1/16 拍就没有排版意义了
    var floorMs = beatMs / MAX_SUBDIVISION;
    if (cellMs < floorMs) cellMs = floorMs;

    var cellsPerBeat = Math.max(1, pyRound(beatMs / cellMs));

    var columns = {};
    var maxCol = -1;
    for (var k = 0; k < notes.length; k++) {
      var nt = Math.trunc(notes[k][0]);
      var idx = notes[k][2];
      var col = pyRound((nt - t0) / cellMs);
      if (!columns[col]) columns[col] = [];
      if (columns[col].indexOf(idx) < 0) columns[col].push(idx);
      if (col > maxCol) maxCol = col;
    }
    var maxChord = 1;
    for (var key in columns) {
      if (!columns.hasOwnProperty(key)) continue;
      columns[key].sort(function (a, b) { return a - b; });
      if (columns[key].length > maxChord) maxChord = columns[key].length;
    }

    return {
      t0: t0,
      t1: t1,
      cellMs: cellMs,
      cellsPerBeat: cellsPerBeat,
      columns: columns,
      totalCols: maxCol + 1,
      maxChord: maxChord,
      durationMs: Math.max(0, t1 - t0)
    };
  }

  // ============================================================ 选项

  function normalizeOpts(opts) {
    opts = opts || {};
    var o = {
      mode: opts.mode === 'numbers' ? 'numbers' : 'keys',
      scale: Number(opts.scale) > 0 ? Number(opts.scale) : 2,
      light: !!opts.light,
      colsPerRow: Number(opts.colsPerRow) > 0 ? Math.floor(opts.colsPerRow) : 0,
      beatsPerRow: Number(opts.beatsPerRow) > 0 ? Math.floor(opts.beatsPerRow) : 0,
      beatsPerBar: Number(opts.beatsPerBar) > 0 ? Math.floor(opts.beatsPerBar) : 4,
      maxRows: Number(opts.maxRows) >= 0 ? Math.floor(opts.maxRows) : 0,
      legend: opts.legend === undefined ? true : !!opts.legend,
      barNumbers: opts.barNumbers === undefined ? true : !!opts.barNumbers,
      meta: opts.meta === undefined ? true : !!opts.meta,
      title: (opts.title === undefined || opts.title === null) ? null : String(opts.title)
    };
    return o;
  }

  function defaultColsPerRow(mode) {
    return mode === 'keys' ? 16 : 32;
  }

  // ============================================================ 版式

  function numColH(lines, s) {
    var fs = 10.0 * s;
    return Math.max(NUM_MIN_LINES, lines) * fs * NUM_LINE_EM;
  }

  function metrics(scale, mode, maxChord) {
    var s = scale;
    var cell = 0, colW, colH, colGap;
    if (mode === 'keys') {
      cell = 11.0 * s;
      colW = KEY_COLS * cell;
      colH = KEY_ROWS * cell;
      colGap = 4.0 * s;
    } else {
      var fs = 10.0 * s;
      colW = NUM_COL_EM * fs;
      colH = numColH(maxChord, s);
      colGap = 0;
    }
    return {
      s: s,
      cell: cell,
      colW: colW,
      colH: colH,
      colGap: colGap,
      rowGap: 9.0 * s,
      margin: 16.0 * s,
      fsTitle: 15.0 * s,
      fsMeta: 9.0 * s,
      fsDigit: 10.0 * s,
      fsSmall: 7.5 * s,
      legendCell: mode === 'keys' ? 22.0 * s : 0
    };
  }

  function rowMaxChord(grid, firstCol, lastCol) {
    var n = 0;
    for (var c = firstCol; c < lastCol; c++) {
      var keys = grid.columns[c];
      if (keys && keys.length > n) n = keys.length;
    }
    return Math.max(1, n);
  }

  /**
   * 纯计算：算出整张图的所有尺寸和每一页的行范围。
   * 不碰 canvas，可以在 Node 里单测。
   */
  function plan(song, opts) {
    opts = normalizeOpts(opts);
    var s = opts.scale;
    var grid = buildGrid(song);
    var m = metrics(s, opts.mode, grid.maxChord);
    var colStep = m.colW + m.colGap;

    var colsPerRow;
    if (opts.beatsPerRow > 0) {
      colsPerRow = Math.max(1, pyRound(opts.beatsPerRow * grid.cellsPerBeat));
    } else if (opts.colsPerRow > 0) {
      colsPerRow = Math.max(1, opts.colsPerRow);
    } else {
      colsPerRow = defaultColsPerRow(opts.mode);
    }

    var barCols = Math.max(1, pyRound(opts.beatsPerBar * grid.cellsPerBeat));
    var totalCols = Math.max(1, grid.totalCols);
    var totalRows = Math.max(1, Math.ceil(totalCols / colsPerRow));

    var rowsPerPage = opts.maxRows > 0 ? opts.maxRows : totalRows;
    rowsPerPage = Math.max(1, rowsPerPage);
    var pages = Math.max(1, Math.ceil(totalRows / rowsPerPage));

    var margin = m.margin;
    var barNumW = opts.barNumbers ? 34.0 * s : 0;

    var legendW = 0, legendH = 0;
    if (opts.mode === 'keys' && opts.legend) {
      legendW = KEY_COLS * m.legendCell;
      legendH = KEY_ROWS * m.legendCell;
    }

    var headH = 0;
    if (opts.meta) {
      headH = m.fsTitle * 1.7 + m.fsMeta * 2.0 + 12.0 * s;
    }
    if (legendH) headH = Math.max(headH, legendH + 6.0 * s);

    var scoreW = colsPerRow * colStep - m.colGap;
    var innerW = Math.max(scoreW + barNumW, legendW);
    var width = Math.ceil(innerW + margin * 2);

    // 数字谱行高按「本行实际复音」算，否则一处大和弦会让全篇留白
    var rowHeights = [];
    for (var r = 0; r < totalRows; r++) {
      if (opts.mode !== 'numbers') {
        rowHeights.push(m.colH);
      } else {
        var fc = r * colsPerRow;
        var lc = Math.min(fc + colsPerRow, totalCols);
        rowHeights.push(numColH(rowMaxChord(grid, fc, lc), s));
      }
    }

    // 只统计本页的行 —— 曾经把全曲行高都加进去，导致拆页后每张都整首那么高
    var pageBodyH = [];
    for (var pg = 0; pg < pages; pg++) {
      var start = pg * rowsPerPage;
      var stop = Math.min(start + rowsPerPage, totalRows);
      var hs = rowHeights.slice(start, stop);
      var sum = 0;
      for (var q = 0; q < hs.length; q++) sum += hs[q];
      pageBodyH.push(sum + hs.length * m.rowGap);
    }
    var bodyH = pageBodyH.length ? Math.max.apply(null, pageBodyH) : 0;

    var footH = pages > 1 ? 18.0 * s : 0;
    var height = Math.ceil(margin * 2 + headH + bodyH + footH);

    var pageInfo = [];
    for (var p = 0; p < pages; p++) {
      pageInfo.push({
        index: p,
        startRow: p * rowsPerPage,
        stopRow: Math.min((p + 1) * rowsPerPage, totalRows)
      });
    }

    return {
      opts: opts,
      grid: grid,
      m: m,
      colStep: colStep,
      colsPerRow: colsPerRow,
      barCols: barCols,
      totalCols: totalCols,
      totalRows: totalRows,
      rowsPerPage: rowsPerPage,
      pageCount: pages,
      pages: pageInfo,
      rowHeights: rowHeights,
      width: width,
      height: Math.max(1, height),
      margin: margin,
      barNumW: barNumW,
      legendW: legendW,
      legendH: legendH,
      headH: headH
    };
  }

  // ============================================================ 绘制

  function drawKeyGrid(ctx, m, colors, x, y, keys) {
    var cell = m.cell;
    var lw = Math.max(1, pyRound(m.s * 0.75));
    ctx.save();
    var ks = {};
    for (var i = 0; i < keys.length; i++) ks[keys[i]] = 1;
    for (var n = 0; n < KEY_COUNT; n++) {
      var gx = x + (n % KEY_COLS) * cell;
      var gy = y + Math.floor(n / KEY_COLS) * cell;
      if (ks[n]) {
        ctx.fillStyle = colors.fg;
        ctx.fillRect(gx, gy, cell - 1, cell - 1);
      }
      ctx.strokeStyle = colors.grid;
      ctx.lineWidth = lw;
      ctx.strokeRect(gx, gy, cell - 1, cell - 1);
    }
    ctx.restore();
  }

  function drawNumbers(ctx, m, colors, x, y, keys) {
    var fs = m.fsDigit;
    var lh = fs * NUM_LINE_EM;
    ctx.save();
    ctx.font = font(fs);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = colors.fg;
    for (var i = 0; i < keys.length && i < 8; i++) {
      var k = keys[i];
      var deg = (k >= 0 && k < DEGREE_NAMES.length) ? DEGREE_NAMES[k] : '?';
      ctx.fillText(deg, x + m.colW / 2, y + i * lh + lh / 2);
    }
    ctx.restore();
  }

  function drawLegend(ctx, m, colors, x, y) {
    var cell = m.legendCell;
    var lw = Math.max(1, pyRound(m.s * 0.75));
    // canvas 的 font / textAlign / textBaseline 是全局状态，改完必须还原，
    // 否则后面画标题和参数行会跟着变成居中对齐（曾经因此把标题裁掉）。
    ctx.save();
    ctx.font = font(cell * 0.46);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (var n = 0; n < KEY_COUNT; n++) {
      var gx = x + (n % KEY_COLS) * cell;
      var gy = y + Math.floor(n / KEY_COLS) * cell;
      ctx.strokeStyle = colors.grid;
      ctx.lineWidth = lw;
      ctx.strokeRect(gx, gy, cell - 1, cell - 1);
      ctx.fillStyle = colors.dim;
      ctx.fillText(DEGREE_NAMES[n], gx + cell / 2, gy + cell / 2);
    }
    ctx.restore();
  }

  /** 把一页画到给定的 canvas 上。 */
  function drawPage(canvas, song, P, pageIndex) {
    var opts = P.opts;
    var m = P.m;
    var grid = P.grid;
    var s = m.s;
    var colors = opts.light ? LIGHT : DARK;

    canvas.width = P.width;
    canvas.height = P.height;
    var ctx = canvas.getContext('2d');

    ctx.fillStyle = colors.bg;
    ctx.fillRect(0, 0, P.width, P.height);

    var y = P.margin;

    // ---------- 头部
    if (opts.meta) {
      var title = opts.title !== null ? opts.title : (song.name || '');
      ctx.font = font(m.fsTitle);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillStyle = colors.fg;
      ctx.fillText(title, P.margin + P.barNumW, y);

      if (opts.mode === 'keys' && opts.legend) {
        drawLegend(ctx, m, colors, P.width - P.margin - P.legendW, y);
      }
      y += m.fsTitle * 1.7;

      var bpm = Number(song.bpm);
      if (!isFinite(bpm) || bpm <= 0) bpm = 300;
      var bits = [
        'BPM ' + fmtNum(bpm),
        ((song.notes || []).length) + ' 音',
        fmtDuration(grid.durationMs)
      ];
      var pl = Math.trunc(song.pitchLevel || 0);
      bits.push(pl === 0 ? 'C 调' : 'pitchLevel ' + pl);

      ctx.font = font(m.fsMeta);
      ctx.fillStyle = colors.dim;
      ctx.fillText(bits.join(' \u00b7 '), P.margin + P.barNumW, y);
      y += m.fsMeta * 2.0 + 12.0 * s;
    }

    // ---------- 谱面
    // 用 head_h 而不是当前的 y：图例比标题行高时，谱面要整体下移让开
    var bodyTop = P.margin + P.headH;
    var rowY = bodyTop;
    var page = P.pages[pageIndex];
    var lw = Math.max(1, pyRound(s * 0.75));

    for (var rowIdx = page.startRow; rowIdx < page.stopRow; rowIdx++) {
      var rh = P.rowHeights[rowIdx];
      var firstCol = rowIdx * P.colsPerRow;
      var lastCol = Math.min(firstCol + P.colsPerRow, P.totalCols);

      if (opts.barNumbers) {
        var barNo = Math.floor(firstCol / P.barCols) + 1;
        ctx.font = font(m.fsSmall);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = colors.dim;
        ctx.fillText('[' + barNo + ']', P.margin, rowY + rh / 2);
      }

      var baseX = P.margin + P.barNumW;
      for (var cidx = firstCol; cidx < lastCol; cidx++) {
        var cx = baseX + (cidx - firstCol) * P.colStep;
        var keys = grid.columns[cidx] || [];
        if (opts.mode === 'keys') drawKeyGrid(ctx, m, colors, cx, rowY, keys);
        else drawNumbers(ctx, m, colors, cx, rowY, keys);
      }

      // 小节线（含收尾线）
      var lineTop = rowY - 3.0 * s;
      var lineH = rh + 6.0 * s;
      var marks = [];
      for (var c = firstCol; c < lastCol; c++) {
        if (c % P.barCols === 0) marks.push(c);
      }
      if (marks.indexOf(lastCol) < 0) marks.push(lastCol);

      ctx.fillStyle = colors.line;
      for (var mi = 0; mi < marks.length; mi++) {
        var mc = marks[mi];
        var lx = baseX + (mc - firstCol) * P.colStep - m.colGap / 2;
        if (mc > firstCol) lx -= s * 0.5;
        ctx.fillRect(lx, lineTop, lw, lineH);
      }

      rowY += rh + m.rowGap;
    }

    // ---------- 页脚
    if (P.pageCount > 1) {
      ctx.font = font(m.fsSmall);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillStyle = colors.dim;
      ctx.fillText((pageIndex + 1) + ' / ' + P.pageCount,
                   P.width / 2, P.height - P.margin - 5.0 * s);
    }
  }

  /**
   * 渲染一首曲子，返回 canvas 数组（多页时有多张）。
   * 需要浏览器环境（document.createElement('canvas')）。
   */
  function renderSong(song, opts) {
    if (typeof document === 'undefined') {
      throw new Error('renderSong 需要浏览器环境；纯计算请用 plan()');
    }
    var P = plan(song, opts);
    var out = [];
    for (var i = 0; i < P.pageCount; i++) {
      var cv = document.createElement('canvas');
      drawPage(cv, song, P, i);
      out.push(cv);
    }
    return out;
  }

  /** 渲染多首曲子，拼成一个 canvas 数组。 */
  function renderSongs(songs, opts) {
    var all = [];
    for (var i = 0; i < songs.length; i++) {
      all = all.concat(renderSong(songs[i], opts));
    }
    return all;
  }

  /** canvas -> Blob（PNG）。 */
  function toBlob(canvas) {
    return new Promise(function (resolve, reject) {
      if (canvas.toBlob) {
        canvas.toBlob(function (b) {
          if (b) resolve(b);
          else reject(new Error('图片编码失败'));
        }, 'image/png');
      } else {
        // 老浏览器兜底
        try {
          var url = canvas.toDataURL('image/png');
          var bin = atob(url.split(',')[1]);
          var u8 = new Uint8Array(bin.length);
          for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
          resolve(new Blob([u8], { type: 'image/png' }));
        } catch (e) {
          reject(e);
        }
      }
    });
  }

  return {
    VERSION: '1.0.0_web',
    KEY_COLS: KEY_COLS,
    KEY_ROWS: KEY_ROWS,
    KEY_COUNT: KEY_COUNT,
    MAX_SUBDIVISION: MAX_SUBDIVISION,
    DARK: DARK,
    LIGHT: LIGHT,
    buildGrid: buildGrid,
    plan: plan,
    metrics: metrics,
    normalizeOpts: normalizeOpts,
    defaultColsPerRow: defaultColsPerRow,
    renderSong: renderSong,
    renderSongs: renderSongs,
    toBlob: toBlob,
    fmtNum: fmtNum,
    fmtDuration: fmtDuration,
    pyRound: pyRound,
    gcd: gcd,
    gcdList: gcdList
  };
});
