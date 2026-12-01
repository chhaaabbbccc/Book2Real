/* In-video search player for the non-interactive film.
   Plain browser JS, no framework, no build step.

   The page reads one contract: GET /api/film/<book> returns the run's
   timeline.json with ``source_w``/``source_h`` backfilled by the server.
   OCR boxes are in *source page* pixels and ``art_rect`` is where that page's
   art sits inside the frame, so every box travels
   source px -> art uv -> frame px -> element px. */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

const video = $("#film");
const canvas = $("#mark");
const ctx = canvas.getContext("2d");

const state = {
  book: "",
  data: null,
  segs: [],
  cur: 0,
  mark: null,          // { id, rect: [u0,v0,u1,v1], label }
  scrubbing: false,
  listening: false,
  showSpots: true,
  selectedSpot: null,
  spotScope: "frame",  // { id, i }
};

window.addEventListener("error", (e) => {
  const t = document.getElementById("toast");
  if (t) { t.textContent = "脚本错误：" + (e.message || "unknown"); t.hidden = false; }
});

/* ---------------------------------------------------------------- helpers */
async function api(path, opts) {
  const r = await fetch(path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
function toast(msg, ms = 3000) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.hidden = true; }, ms);
}
const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const fmt = (t) => {
  const v = Math.max(0, Number(t) || 0);
  const m = Math.floor(v / 60);
  const s = Math.floor(v % 60);
  return m + ":" + String(s).padStart(2, "0");
};
const isNum = (v) => typeof v === "number" && isFinite(v) && v > 0;

/* ---------------------------------------------------------------- loading */
async function boot() {
  const pick = (new URLSearchParams(location.search).get("book") || "").trim();
  let books = [];
  try {
    books = (await api("/api/books")).books || [];
  } catch (_e) {
    books = [];
  }
  const sel = $("#bookSelect");
  sel.innerHTML = books.map(b => `<option value="${esc(b.id)}">${esc(b.title)}</option>`).join("");
  const known = books.some(b => b.id === pick);
  const book = known ? pick : (books[0] || {}).id || pick;
  if (!book) return dead("没有可以播放的绘本", "先用阅读页导入一本书，再来这里看成片。");
  sel.value = book;
  sel.onchange = () => {
    location.search = "?book=" + encodeURIComponent(sel.value);
  };
  await loadFilm(book);
}

async function loadFilm(book) {
  state.book = book;
  $("#filmMeta").textContent = "正在读取时间轴…";
  let data;
  try {
    data = await api("/api/film/" + encodeURIComponent(book));
  } catch (err) {
    $("#filmMeta").textContent = "没有成片";
    return dead("这本书还没有成片", (err && err.message) || "先回到绘本页生成一段影片。");
  }
  state.data = data;
  state.segs = (data.segments || []).filter(s => s && isNum(s.t1) && s.t1 > (s.t0 || 0));
  if (!state.segs.length) {
    $("#filmMeta").textContent = "时间轴是空的";
    return dead("时间轴是空的", "影片里没有可以跳转的片段。");
  }

  const title = data.title || book;
  $("#filmTitle").textContent = title;
  document.title = title + " · 影片里找一找";
  $("#filmMeta").textContent = [
    state.segs.length + " 段",
    data.duration ? fmt(data.duration) : "",
    data.mapping === "fallback" ? "框位为估算" : "",
  ].filter(Boolean).join(" · ");

  video.src = data.video_url || ("/api/film/" + encodeURIComponent(book) + "/video");
  video.load();

  const total = data.duration || state.segs[state.segs.length - 1].t1;
  $("#seek").max = String(total);
  $("#timeAll").textContent = fmt(total);
  $("#segLabel").textContent = segLabel(state.segs[0]);

  wire();
  renderSpotPanel();
  paint();
  if (data.mapping === "fallback") {
    toast("这一版时间轴没有源页尺寸，框的位置按 art 尺寸估算。", 4200);
  }
}

function dead(title, note) {
  const box = $("#empty");
  $("#emptyTitle").textContent = title;
  $("#emptyNote").textContent = note || "";
  box.hidden = false;
}

/* ---------------------------------------------------------------- geometry */
function sourceOf(seg) {
  return {
    w: isNum(seg.source_w) ? seg.source_w : (isNum(seg.art_w) ? seg.art_w : 0),
    h: isNum(seg.source_h) ? seg.source_h : (isNum(seg.art_h) ? seg.art_h : 0),
  };
}

/** A pixel box on the source page -> [u0,v0,u1,v1] in art space. */
function normBox(seg, x0, y0, x1, y1) {
  const src = sourceOf(seg);
  const w = src.w || 1;
  const h = src.h || 1;
  return [Math.min(x0, x1) / w, Math.min(y0, y1) / h,
          Math.max(x0, x1) / w, Math.max(y0, y1) / h];
}

function spotNorm(seg, spot) {
  // 两种历史数据都兼容：curation 用 0–1 归一化 [x,y,w,h]；
  // 早期时间轴/测试夹具用源页像素 [x,y,w,h]。像素框若直接当 0–1 用，
  // 掩膜会缩成左上角一个点——这是“可点元素不精确”的主要来源之一。
  const b = (spot && spot.box) || [0, 0, 0, 0];
  const v = [0, 1, 2, 3].map(k => Number(b[k]) || 0);
  const src = sourceOf(seg);
  if (Math.max(...v.map(Math.abs)) > 1.5 && src.w > 0 && src.h > 0) {
    return [v[0] / src.w, v[1] / src.h, (v[0] + v[2]) / src.w, (v[1] + v[3]) / src.h];
  }
  const c = (n) => Math.min(1, Math.max(0, Number(n) || 0));
  const x0 = c(v[0]), y0 = c(v[1]);
  return [x0, y0, c(x0 + v[2]), c(y0 + v[3])];
}

function spotArea(nb) {
  return Math.max(0, (nb[2] - nb[0]) * (nb[3] - nb[1]));
}

function ocrNorm(seg, line) {
  const b = (line && line.box) || [0, 0, 0, 0];     // box is [x0,y0,x1,y1]
  return normBox(seg, b[0], b[1], b[2], b[3]);
}

/** art-normalised box -> frame pixels, through the segment's art_rect. */
function frameOf(seg, nb) {
  const r = seg.art_rect;
  if (!r || r.length !== 4) return null;
  const [ax, ay, aw, ah] = r;
  return [ax + nb[0] * aw, ay + nb[1] * ah, ax + nb[2] * aw, ay + nb[3] * ah];
}

/** Where the video picture actually sits inside the element (contain fit). */
function fitBox() {
  const rect = video.getBoundingClientRect();
  const vw = video.videoWidth || (state.data && state.data.width) || 1280;
  const vh = video.videoHeight || (state.data && state.data.height) || 720;
  const s = Math.min(rect.width / vw, rect.height / vh) || 0;
  return { w: rect.width, h: rect.height, s: s, vw: vw, vh: vh,
           ox: (rect.width - vw * s) / 2, oy: (rect.height - vh * s) / 2 };
}

function insideBox(u, v, nb, gap) {
  const g = gap || 0;
  return u >= nb[0] - g && u <= nb[2] + g && v >= nb[1] - g && v <= nb[3] + g;
}

function roundRectPath(x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, rr);
  else {
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }
}

/** Draw every clickable spot on the current frame, so they are visible before
 *  the user guesses where to click. Selected spot gets the stronger outline. */
function drawSpotOverlays(seg, fit) {
  if (!state.showSpots || !seg || !seg.art_rect) return;
  const spots = seg.spots || [];
  if (!spots.length) return;
  const s = fit.s;
  ctx.save();
  spots.forEach((spot, i) => {
    const box = frameOf(seg, spotNorm(seg, spot));
    if (!box) return;
    const x = fit.ox + box[0] * s;
    const y = fit.oy + box[1] * s;
    const w = Math.max(10, (box[2] - box[0]) * s);
    const h = Math.max(10, (box[3] - box[1]) * s);
    const selected = state.selectedSpot && state.selectedSpot.id === seg.id && state.selectedSpot.i === i;
    roundRectPath(x, y, w, h, Math.min(14, w / 4, h / 4));
    ctx.fillStyle = selected ? "rgba(255,205,96,0.20)" : "rgba(255,205,96,0.08)";
    ctx.fill();
    ctx.setLineDash(selected ? [] : [6, 5]);
    ctx.strokeStyle = selected ? "#fff3cf" : "rgba(255,205,96,0.78)";
    ctx.lineWidth = selected ? 3 : 1.6;
    ctx.stroke();
    ctx.setLineDash([]);

    const label = String(spot.name || "").trim();
    if (!label) return;
    ctx.font = '600 12px "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif';
    const tw = Math.min(180, ctx.measureText(label).width + 14);
    const lx = Math.max(2, Math.min(x, fit.w - tw - 2));
    const ly = y >= 24 ? y - 21 : y + h + 5;
    roundRectPath(lx, ly, tw, 18, 7);
    ctx.fillStyle = selected ? "rgba(47,42,36,0.94)" : "rgba(20,17,15,0.78)";
    ctx.fill();
    ctx.fillStyle = selected ? "#ffcd60" : "#fff6e4";
    ctx.textBaseline = "middle";
    ctx.fillText(label, lx + 7, ly + 9.5, tw - 12);
  });
  ctx.restore();
}

/* ---------------------------------------------------------------- canvas */
function paint() {
  const fit = fitBox();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.max(1, Math.round(fit.w));
  const H = Math.max(1, Math.round(fit.h));
  canvas.style.width = W + "px";
  canvas.style.height = H + "px";
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  drawSpotOverlays(currentSeg(), fit);

  const mark = state.mark;
  if (!mark || !mark.rect) return;
  const seg = state.segs.find(s => s.id === mark.id);
  if (!seg) return;
  const box = frameOf(seg, mark.rect);
  if (!box) return;
  const s = fit.s;
  const x = fit.ox + box[0] * s;
  const y = fit.oy + box[1] * s;
  const w = Math.max(8, (box[2] - box[0]) * s);
  const h = Math.max(8, (box[3] - box[1]) * s);

  ctx.save();
  ctx.fillStyle = "rgba(255, 205, 96, 0.16)";
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = "#ffcd60";
  ctx.lineWidth = 3;
  ctx.strokeRect(x + 1.5, y + 1.5, Math.max(2, w - 3), Math.max(2, h - 3));

  const k = Math.min(20, w / 3, h / 3);
  ctx.strokeStyle = "#fff3cf";
  ctx.lineWidth = 4;
  [[x, y, 1, 1], [x + w, y, -1, 1], [x, y + h, 1, -1], [x + w, y + h, -1, -1]]
    .forEach(([cx, cy, dx, dy]) => {
      ctx.beginPath();
      ctx.moveTo(cx + dx * k, cy);
      ctx.lineTo(cx, cy);
      ctx.lineTo(cx, cy + dy * k);
      ctx.stroke();
    });
  ctx.restore();
}

function setMark(seg, nb, label) {
  state.mark = nb && seg ? { id: seg.id, rect: nb, label: label || "" } : null;
  canvas.classList.remove("fade");
  paint();
}

function clearMark() {
  if (!state.mark) {
    state.selectedSpot = null;
    paint();
    return;
  }
  state.mark = null;
  state.selectedSpot = null;
  paint();
}

/* ---------------------------------------------------------------- spots */
function spotAt(seg, u, v) {
  if (!seg) return null;
  const hits = (seg.spots || []).map((spot, i) => ({ spot: spot, i: i, nb: spotNorm(seg, spot) }))
    .filter(h => insideBox(u, v, h.nb, 0.005))
    .sort((a, b) => spotArea(a.nb) - spotArea(b.nb));
  return hits[0] || null;
}

function selectSpot(seg, spot, i) {
  const idx = state.segs.indexOf(seg);
  if (idx >= 0) jump(idx, 0.5, true, true);
  state.selectedSpot = { id: seg.id, i: i };
  setMark(seg, spotNorm(seg, spot), spot.name || "");
  showInfo("画面里的东西", spot.name || "这里有一处细节", spot.desc || "",
           "来自 " + pageName(seg));
  renderSpotPanel();
}

function spotRowHtml(spot, i, segIndex) {
  const segAttr = segIndex == null ? "" : ` data-seg="${segIndex}"`;
  return `
    <button class="spot-row" data-i="${i}"${segAttr} type="button">
      <em class="spot-row-meta">可点 ${i + 1}</em>
      <b>${esc(spot.name || "画面里的东西")}</b>
      <span>${esc(spot.desc || "点一下看看这里有什么。")}</span>
    </button>`;
}

function renderSpotPanel() {
  const seg = currentSeg();
  const spots = (seg && seg.spots) || [];
  const btn = $("#btnSpots");
  if (btn) btn.textContent = spots.length ? `可点元素 ${spots.length}` : "可点元素";
  const panel = $("#spotPanel");
  if (!panel || panel.hidden) return;
  const title = $("#spotPanelTitle");
  const note = $("#spotPanelNote");
  const total = state.segs.reduce((n, s) => n + ((s.spots || []).length), 0);
  const scope = state.spotScope === "book" ? "book" : "frame";
  $("#spotScopeFrame").classList.toggle("on", scope === "frame");
  $("#spotScopeBook").classList.toggle("on", scope === "book");
  const list = $("#spotList");
  if (!list) return;

  if (scope === "book") {
    if (title) title.textContent = `全书 · ${total} 个可点元素`;
    if (note) note.textContent = "按页列出全书可点元素；点一行会跳到那一页并高亮对应元素。";
    let html = "";
    state.segs.forEach((s, si) => {
      const ss = s.spots || [];
      if (!ss.length) return;
      html += `<div class="spot-group">${pageName(s)} · ${ss.length} 个</div>`;
      html += ss.map((spot, i) => spotRowHtml(spot, i, si)).join("");
    });
    list.innerHTML = html || `<div class="spot-empty">全书还没有预标注的可点元素。</div>`;
  } else {
    if (title) title.textContent = `${pageName(seg)} · ${spots.length} 个（全书 ${total}）`;
    if (note) note.textContent = spots.length
      ? `全书共 ${total} 个可点元素；这一帧 ${spots.length} 个。带虚线/描边的框就是可点元素，点一行或直接点画面。`
      : `全书共 ${total} 个可点元素，这一帧没有预标注。点画面任意位置，仍然可以问“这里是什么”。`;
    list.innerHTML = spots.length ? spots.map((spot, i) => spotRowHtml(spot, i)).join("")
      : `<div class="spot-empty">这一帧没有预标注的可点元素。点画面任意位置，仍然可以问“这里是什么”。</div>`;
  }
  $$(".spot-row", list).forEach(row => {
    const i = +row.dataset.i;
    if (row.dataset.seg != null) {
      const si = +row.dataset.seg;
      const target = state.segs[si];
      row.onclick = () => selectSpot(target, (target.spots || [])[i], i);
    } else {
      row.onclick = () => selectSpot(seg, spots[i], i);
    }
  });
}

function toggleSpotPanel(force) {
  const panel = $("#spotPanel");
  if (!panel) return;
  const open = force == null ? panel.hidden : force;
  panel.hidden = !open;
  if (open) {
    state.showSpots = true;
    renderSpotPanel();
  }
  paint();
}

/* ---------------------------------------------------------------- panels */
function hideInfo() { $("#info").hidden = true; }
function hideDesc() { $("#desc").hidden = true; }

function showInfo(kicker, name, desc, page) {
  hideDesc();
  $("#infoKicker").textContent = kicker || "画面里的东西";
  $("#infoName").textContent = name || "画面里的这一块";
  $("#infoDesc").textContent = desc || "";
  $("#infoPage").textContent = page || "";
  $("#info").hidden = false;
}

function showDesc(kicker, body) {
  hideInfo();
  $("#descKicker").textContent = kicker || "这一帧";
  $("#descBody").textContent = body || "";
  $("#desc").hidden = false;
}

function pageName(seg) {
  if (!seg) return "";
  if (seg.kind === "cover") return "封面";
  if (seg.kind === "end") return "片尾";
  const n = seg.source_page;
  return n ? "第 " + n + " 页" : "第 " + (seg.id || "?") + " 页";
}

function segLabel(seg) {
  if (!seg) return "—";
  const len = Math.max(1, Math.round((seg.t1 || 0) - (seg.t0 || 0)));
  return pageName(seg) + " · " + len + "s";
}

function sceneText(seg) {
  const scene = (seg.scene || "").trim();
  const text = (seg.text || "").trim();
  if (scene && text) return "画面：" + scene + "\n正文：" + text;
  return scene || text || "这一帧没有存下说明。";
}

/* ---------------------------------------------------------------- playing */
function segAt(t) {
  const segs = state.segs;
  if (!segs.length) return 0;
  for (let i = 0; i < segs.length; i++) {
    if (t < segs[i].t1) return i;
  }
  return segs.length - 1;
}

function currentSeg() {
  return state.segs[state.cur] || state.segs[0] || null;
}

function seekTo(t) {
  const go = () => {
    const dur = isFinite(video.duration) && video.duration > 0
      ? video.duration
      : ((state.data && state.data.duration) || t);
    video.currentTime = Math.min(Math.max(0, t), Math.max(0, dur - 0.04));
  };
  if (video.readyState >= 1) go();
  else video.addEventListener("loadedmetadata", go, { once: true });
}

function jump(i, offset, pause, fraction) {
  const seg = state.segs[i];
  if (!seg) return;
  state.cur = i;
  if (state.selectedSpot && state.selectedSpot.id !== seg.id) state.selectedSpot = null;
  if (pause !== false) video.pause();
  const dur = Math.max(0, (seg.t1 || 0) - (seg.t0 || 0));
  const delta = fraction ? dur * (offset == null ? 0.5 : offset) : (offset == null ? 0.5 : offset);
  const t = Math.min((seg.t0 || 0) + delta,
                     Math.max((seg.t0 || 0), (seg.t1 || 0) - 0.05));
  seekTo(t);
  $("#segLabel").textContent = segLabel(seg);
  renderSpotPanel();
  paint();
}

function step(dir) {
  const j = Math.min(state.segs.length - 1, Math.max(0, state.cur + dir));
  const wasPlaying = !video.paused;
  jump(j, 0.05, false);
  if (wasPlaying) video.play().catch(() => {});
  else video.pause();
}

/* ---------------------------------------------------------------- search */
/* "找到搭了九块积木的画面" must be reduced to 搭了九块积木 before scoring. */
const HEADS = ["帮我找找", "帮我找一下", "帮我找", "给我找", "能不能找到", "我想看看",
               "我想看", "让我看看", "找一下", "搜一下", "搜索", "定位到", "定位",
               "跳到", "翻到", "播放到", "找到", "看看", "看一下", "找",
               "showmethe", "showme", "findthe", "find", "whereis", "wheres",
               "lookfor", "locate"];
const TAILS = ["的画面", "的镜头", "的地方", "的时候", "那一幕", "这个画面",
               "那个画面", "画面", "镜头", "在哪里", "在哪儿", "在哪",
               "scene", "moment", "part"];

function cleanQuery(raw) {
  const original = String(raw || "").toLowerCase().trim();
  let q = original.replace(/[\s\p{P}\p{S}]+/gu, "");
  let changed = true;
  while (changed && q) {
    changed = false;
    HEADS.forEach(h => {
      if (q.startsWith(h) && q.length > h.length) { q = q.slice(h.length); changed = true; }
    });
    TAILS.forEach(t => {
      if (q.endsWith(t) && q.length > t.length) { q = q.slice(0, -t.length); changed = true; }
    });
  }
  return q || original;
}

/** Chinese 2-grams plus latin words; case-insensitive, punctuation-blind. */
function tokensOf(q) {
  const out = [];
  (q.match(/[a-z][a-z0-9']+/g) || []).forEach(w => out.push(w));
  q.replace(/[^\u3400-\u9fff]+/g, " ").trim().split(/\s+/).filter(Boolean).forEach(run => {
    const chars = Array.from(run);
    if (chars.length === 1) out.push(chars[0]);
    for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i] + chars[i + 1]);
  });
  return Array.from(new Set(out));
}

function coverage(tokens, text) {
  if (!tokens.length) return 0;
  const t = String(text || "").toLowerCase();
  if (!t) return 0;
  const flat = t.replace(/[\s\p{P}\p{S}]+/gu, "");
  let hit = 0;
  tokens.forEach(tok => { if (t.includes(tok) || flat.includes(tok)) hit++; });
  return hit / tokens.length;
}

const WEIGHTS = { text: 1.0, scene: 0.92, spot: 1.25, ocr: 0.78 };

function scoreSeg(seg, tokens) {
  let best = { score: 0, kind: "", obj: null };
  const consider = (kind, text, obj) => {
    const cov = coverage(tokens, text);
    if (!cov) return;
    const score = cov * WEIGHTS[kind];
    if (score > best.score) best = { score: score, kind: kind, obj: obj };
  };
  consider("text", seg.text, null);
  consider("scene", seg.scene, null);
  (seg.spots || []).forEach(s => consider("spot", (s.name || "") + " " + (s.desc || ""), s));
  (seg.ocr_lines || []).forEach(l => consider("ocr", l.text, l));
  return best;
}

function bestOcrLine(seg, tokens) {
  let best = null;
  (seg.ocr_lines || []).forEach(line => {
    const cov = coverage(tokens, line.text);
    if (cov > 0 && (!best || cov > best.cov)) best = { line: line, cov: cov };
  });
  return best ? best.line : null;
}

/* A tiny picture-book glossary, not a translator: the official samples name the
 * same objects in Chinese (recording script) and English (page art). Without it
 * a Chinese query can never hit an English page. */
const BRIDGE = [
  ["电影海报", ["film", "poster"]], ["海报", ["poster"]],
  ["机器人", ["robot"]], ["游戏机", ["arcade", "machine"]],
  ["爆米花", ["popcorn"]], ["汽车", ["car"]], ["电影", ["cinema", "film"]],
  ["生日卡片", ["birthday", "card"]], ["卡片", ["card"]],
  ["黄米团", ["huangmituan", "dog", "puppy"]],
  ["积木城堡", ["castle"]], ["城堡", ["castle"]], ["小狗", ["dog"]],
];

function bridgeTokens(q) {
  const extra = [];
  const low = String(q || "").toLowerCase();
  BRIDGE.forEach(([zh, words]) => {
    if (low.includes(zh)) extra.push(...words);
    else if (words.some(w => low.includes(w))) extra.push(zh);
  });
  return extra;
}

function scriptScore(q, field) {
  const f = cleanQuery(field);
  if (!f) return 0;
  if (f === q) return 1;
  if (q.length >= 2 && (f.includes(q) || q.includes(f))) return 0.9;
  return coverage(tokensOf(q), f);
}

/** Match the official 50-query script first: page number is more reliable than
 *  scoring every segment's text, and it fixes "找到了但跳错页" cases. */
function findScriptMatch(raw) {
  const q = cleanQuery(raw);
  if (!q || q.length < 2) return null;
  const items = (state.data && state.data.script && state.data.script.items) || [];
  let best = null;
  items.forEach(item => {
    if (!item || item.type === "playback") return;
    [item.scene_query, item.text, item.text_query, item.click && item.click.target]
      .filter(Boolean)
      .forEach(field => {
        const score = scriptScore(q, field);
        if (!best || score > best.score) best = { item: item, score: score };
      });
  });
  return best && best.score >= 0.58 ? best : null;
}

function bestSegmentForPage(page, tokens) {
  let best = null;
  state.segs.forEach((seg, i) => {
    if (!seg.art_rect || Number(seg.source_page) !== Number(page)) return;
    const hit = scoreSeg(seg, tokens);
    if (!best || hit.score > best.score) best = { i: i, seg: seg, score: hit.score };
  });
  return best;
}

function bestSpotInSegment(seg, tokens) {
  let best = null;
  (seg.spots || []).forEach((spot, i) => {
    const cov = coverage(tokens, (spot.name || "") + " " + (spot.desc || ""));
    if (cov > 0 && (!best || cov > best.cov)) best = { spot: spot, i: i, cov: cov };
  });
  return best;
}

function chineseNumber(text) {
  const digits = { "零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
                   "五": 5, "六": 6, "七": 7, "八": 8, "九": 9 };
  const units = { "十": 10, "百": 100, "千": 1000 };
  let total = 0, digit = 0;
  for (const ch of String(text || "")) {
    if (ch in digits) digit = digits[ch];
    else if (ch in units) { total += (digit || 1) * units[ch]; digit = 0; }
  }
  return total + digit;
}

function pageFromQuery(raw) {
  const q = String(raw || "");
  let m = q.match(/第\s*([0-9]+|[零〇一二两三四五六七八九十百千]+)\s*[页頁]/);
  if (m) return m[1].match(/\d+/) ? Number(m[1]) : chineseNumber(m[1]);
  m = q.match(/page\s+(\d+)/i);
  return m ? Number(m[1]) : null;
}

function runFind(raw) {
  const q = String(raw || "").trim();
  if (!q) { toast("先说一句要找什么，比如「找到搭了九块积木的画面」"); return; }
  const tokens = Array.from(new Set(tokensOf(cleanQuery(q)).concat(bridgeTokens(q))));
  if (!tokens.length) { toast("这句话里没听出要找的词，再试一次？"); return; }

  // 0) 明确说了页码（第 5 页 / page 5）就按页码锁段，不再做全书模糊检索。
  const explicitPage = pageFromQuery(q);
  if (explicitPage) {
    const pageSeg = bestSegmentForPage(explicitPage, tokens);
    if (pageSeg) {
      jump(pageSeg.i, 0.5, true, true);
      const direct = (pageSeg.seg.spots || []).find(s => s.name && String(raw).includes(s.name));
      const hit = direct
        ? { spot: direct, i: (pageSeg.seg.spots || []).indexOf(direct) }
        : bestSpotInSegment(pageSeg.seg, tokens);
      if (hit) { selectSpot(pageSeg.seg, hit.spot, hit.i); return; }
      state.selectedSpot = null;
      clearMark();
      showDesc("找到了第 " + explicitPage + " 页", sceneText(pageSeg.seg) + "\n（" + pageName(pageSeg.seg) + "）");
      return;
    }
  }

  // 1) 官方 query 脚本：先按 page 锁段，再选段内最匹配的一镜。
  const script = findScriptMatch(q);
  if (script) {
    const pageSeg = bestSegmentForPage(script.item.page, tokens);
    if (pageSeg) {
      jump(pageSeg.i, 0.5, true, true);
      const direct = (pageSeg.seg.spots || []).find(s => s.name && String(raw).includes(s.name));
      const hit = direct
        ? { spot: direct, i: (pageSeg.seg.spots || []).indexOf(direct) }
        : bestSpotInSegment(pageSeg.seg, tokens);
      if (hit) {
        selectSpot(pageSeg.seg, hit.spot, hit.i);
        return;
      }
      state.selectedSpot = null;
      clearMark();
      showDesc("找到了这一页", sceneText(pageSeg.seg) + "\n（" + pageName(pageSeg.seg) + "）");
      return;
    }
  }

  // 2) 没有脚本命中：退回页/段文本 + spot + OCR 的加权检索。
  let best = null;
  const curPage = currentSeg() && currentSeg().source_page;
  state.segs.forEach((seg, i) => {
    if (!seg.art_rect) return;
    const hit = scoreSeg(seg, tokens);
    const score = hit.score * (curPage && Number(seg.source_page) === Number(curPage) ? 1.08 : 1);
    if (score > 0 && (!best || score > best.score)) best = { i: i, seg: seg, hit: hit, score: score };
  });
  if (!best) { toast("没找到「" + q + "」，换个说法再试试"); return; }

  jump(best.i, 0.5, true, true);

  if (best.hit.kind === "spot" && best.hit.obj) {
    const spot = best.hit.obj;
    const at = (best.seg.spots || []).indexOf(spot);
    selectSpot(best.seg, spot, at);
    return;
  }
  const line = bestOcrLine(best.seg, tokens);
  if (line) {
    setMark(best.seg, ocrNorm(best.seg, line), line.text);
    showInfo("找到了这一行", line.text, "在影片的这一页上出现。", "来自 " + pageName(best.seg));
    return;
  }
  state.selectedSpot = null;
  clearMark();
  showDesc("找到了这一帧", sceneText(best.seg) + "\n（" + pageName(best.seg) + "）");
}

function findWord(raw) {
  const q = String(raw || "").trim();
  if (!q) { toast("要查哪个字、哪个词？"); return; }
  const needle = q.toLowerCase();
  let best = null;
  state.segs.forEach((seg, i) => {
    if (!seg.art_rect) return;
    (seg.ocr_lines || []).forEach(line => {
      const text = String(line.text || "").toLowerCase();
      const at = text.indexOf(needle);
      if (at < 0) return;
      const score = (Number(line.score) || 0)
        + (at === 0 ? 0.3 : 0)
        + (text.length === needle.length ? 0.6 : 0);
      if (!best || score > best.score) best = { i: i, seg: seg, line: line, score: score };
    });
  });
  if (!best) { toast("这本书的画面文字里没有「" + q + "」"); return; }

  jump(best.i, 0.5, true, true);
  setMark(best.seg, ocrNorm(best.seg, best.line), best.line.text);
  const conf = Number(best.line.score);
  showInfo("查到「" + q + "」", best.line.text,
           isFinite(conf) ? "识别置信度 " + conf.toFixed(2) : "",
           "来自 " + pageName(best.seg));
}

/* ---------------------------------------------------------------- describe */
function describeFrame() {
  const seg = currentSeg();
  if (!seg) return;
  showDesc("这一帧 · " + pageName(seg), sceneText(seg));
}

/* ---------------------------------------------------------------- clicks */
video.addEventListener("click", (ev) => {
  const seg = currentSeg();
  if (!seg || !seg.art_rect) { toast("这一帧没有可以点的画面"); return; }
  const fit = fitBox();
  const rect = video.getBoundingClientRect();
  const fx = (ev.clientX - rect.left - fit.ox) / (fit.s || 1);
  const fy = (ev.clientY - rect.top - fit.oy) / (fit.s || 1);
  const [ax, ay, aw, ah] = seg.art_rect;
  const u = (fx - ax) / (aw || 1);
  const v = (fy - ay) / (ah || 1);

  const hit = spotAt(seg, u, v);
  if (hit) {
    video.pause();
    selectSpot(seg, hit.spot, hit.i);
    return;
  }
  state.selectedSpot = null;
  clearMark();
  showDesc("这一页在讲", sceneText(seg));
});

/* ---------------------------------------------------------------- controls */
function wire() {
  const btn = $("#btnPlay");
  btn.onclick = () => {
    if (video.paused) video.play().catch(() => toast("浏览器不允许自动播放，点一下画面再试"));
    else video.pause();
  };
  $("#btnPrev").onclick = () => step(-1);
  $("#btnNext").onclick = () => step(1);
  $("#btnDescribe").onclick = describeFrame;
  $("#btnSpots").onclick = () => toggleSpotPanel();
  $("#spotPanelClose").onclick = () => toggleSpotPanel(false);
  $("#spotScopeFrame").onclick = () => { state.spotScope = "frame"; renderSpotPanel(); };
  $("#spotScopeBook").onclick = () => { state.spotScope = "book"; renderSpotPanel(); };
  $("#infoClose").onclick = hideInfo;
  $("#descClose").onclick = hideDesc;

  $("#findForm").addEventListener("submit", (ev) => {
    ev.preventDefault();
    runFind($("#findInput").value);
  });
  $("#wordForm").addEventListener("submit", (ev) => {
    ev.preventDefault();
    findWord($("#wordInput").value);
  });

  const seek = $("#seek");
  seek.addEventListener("input", () => {
    state.scrubbing = true;
    $("#timeNow").textContent = fmt(seek.value);
    if (video.readyState >= 1) video.currentTime = Number(seek.value);
  });
  seek.addEventListener("change", () => { state.scrubbing = false; });

  video.addEventListener("loadedmetadata", () => {
    if (isFinite(video.duration) && video.duration > 0) {
      seek.max = String(video.duration);
      $("#timeAll").textContent = fmt(video.duration);
    }
    state.cur = segAt(video.currentTime || 0);
    $("#segLabel").textContent = segLabel(currentSeg());
    paint();
  });
  video.addEventListener("timeupdate", () => {
    const t = video.currentTime || 0;
    const i = segAt(t);
    if (i !== state.cur) {
      state.cur = i;
      const seg = currentSeg();
      $("#segLabel").textContent = segLabel(seg);
      if (state.mark && seg && state.mark.id !== seg.id) clearMark();
      if (state.selectedSpot && seg && state.selectedSpot.id !== seg.id) state.selectedSpot = null;
      renderSpotPanel();
      paint();
    }
    $("#timeNow").textContent = fmt(t);
    if (!state.scrubbing) seek.value = String(t);
  });
  video.addEventListener("play", () => {
    canvas.classList.add("fade");          // 播放时淡出，暂停时留着
    btn.textContent = "❚❚";
    btn.setAttribute("aria-label", "暂停");
  });
  video.addEventListener("pause", () => {
    canvas.classList.remove("fade");
    btn.textContent = "▶";
    btn.setAttribute("aria-label", "播放");
    paint();
  });
  video.addEventListener("seeked", paint);
  video.addEventListener("error", () => {
    if (video.src) toast("影片打不开：" + (video.error ? "code " + video.error.code : "未知错误"));
  });

  window.addEventListener("resize", paint);
  if (window.ResizeObserver) new ResizeObserver(paint).observe(video);

  setupMic();
}

/* ---------------------------------------------------------------- voice */
function setupMic() {
  const btn = $("#btnMic");
  const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Rec) {
    btn.disabled = true;
    btn.title = "这个浏览器不支持语音识别（Chrome / Edge 可用），可以直接打字搜索";
    btn.setAttribute("aria-disabled", "true");
    return;
  }
  let rec = null;
  btn.onclick = () => {
    if (state.listening && rec) { rec.stop(); return; }
    try {
      rec = new Rec();
    } catch (_e) {
      btn.disabled = true;
      btn.title = "语音识别启动失败，改成打字搜索吧";
      return;
    }
    rec.lang = "zh-CN";
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.onstart = () => { state.listening = true; btn.textContent = "🎤 在听…"; };
    rec.onresult = (ev) => {
      const alt = ev.results && ev.results[0] && ev.results[0][0];
      const text = alt ? String(alt.transcript || "").trim() : "";
      if (!text) return;
      $("#findInput").value = text;
      runFind(text);
    };
    rec.onerror = (ev) => {
      toast(ev && ev.error === "not-allowed"
        ? "麦克风没被允许，请允许后再试，或者直接打字。"
        : "没听清，再说一次？");
    };
    rec.onend = () => {
      state.listening = false;
      btn.textContent = "🎤 语音提问";
    };
    try {
      rec.start();
    } catch (_e) {
      toast("语音识别没能启动，改成打字搜索吧。");
    }
  };
}

boot();
