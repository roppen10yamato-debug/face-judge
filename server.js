// 顔面ジャッジ — ルッキズムを題材にしたリアルタイム採点ゲーム
// 出演者1人 → 観客から審査員3〜5人を抽選 → 60秒で0〜100点＋一言 → 結果発表 → ランキング
const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Server } = require('socket.io');

const PORT = +process.env.PORT || 3000;
const ROUND_SEC = +process.env.ROUND_SEC || 60;   // 審査時間
const RESULT_SEC = +process.env.RESULT_SEC || 15; // 結果表示時間
const MIN_JUDGES = +process.env.MIN_JUDGES || 3;  // 開始に必要な審査員数
const MAX_JUDGES = +process.env.MAX_JUDGES || 5;
const RANKING_FILE = path.join(__dirname, 'data', 'ranking.json');

// ---------- NGワードフィルタ（必要に応じて追加してください） ----------
const NG_WORDS = [
  'ブス', 'ぶす', 'ブサイク', 'ぶさいく', '不細工', 'ブサ', 'キモ', 'きも', '気持ち悪', 'きしょ', 'キショ',
  '死ね', 'しね', '氏ね', '殺', '消えろ', 'きえろ', 'デブ', 'でぶ', 'ハゲ', 'はげ', 'チビ', 'ちび',
  '整形', 'ゴミ', 'ごみ', 'クズ', 'くず', 'カス', 'かす', '豚', 'ブタ', 'ガイジ', '池沼', 'gomi', 'busu',
];
function filterComment(text) {
  let s = String(text || '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 40);
  for (const w of NG_WORDS) s = s.split(w).join('＊'.repeat(w.length));
  return s;
}
function cleanName(name) {
  const s = filterComment(name).slice(0, 12);
  return s || '名無し';
}

// ---------- ランキング（JSONファイルに保存） ----------
let ranking = [];
try { ranking = JSON.parse(fs.readFileSync(RANKING_FILE, 'utf8')); } catch { ranking = []; }
function saveRanking() {
  fs.mkdirSync(path.dirname(RANKING_FILE), { recursive: true });
  fs.writeFileSync(RANKING_FILE, JSON.stringify(ranking, null, 2));
}
function topRanking() {
  return [...ranking].sort((a, b) => b.avg - a.avg || b.judges - a.judges || a.at - b.at).slice(0, 50);
}

// ---------- 部屋の状態 ----------
const rooms = new Map();
function getRoom(name) {
  if (!rooms.has(name)) {
    rooms.set(name, {
      name, users: new Map(), queue: [], performer: null, judges: new Set(),
      votes: new Map(), phase: 'idle', endsAt: 0, timer: null, lastResult: null,
    });
  }
  return rooms.get(name);
}

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, 'public')));
app.get('/api/ranking', (_req, res) => res.json(topRanking()));

function publicState(room) {
  return {
    phase: room.phase,
    performer: room.performer ? { id: room.performer.id, name: room.performer.name } : null,
    judgeIds: [...room.judges],
    votedCount: room.votes.size,
    remainingMs: room.phase === 'idle' ? 0 : Math.max(0, room.endsAt - Date.now()),
    queue: room.queue.map(q => ({ id: q.id, name: q.name })),
    viewers: room.users.size,
    minJudges: MIN_JUDGES,
    roundSec: ROUND_SEC,
  };
}
function broadcast(room) { io.to(room.name).emit('state', publicState(room)); }

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

function tryStart(room) {
  if (room.phase !== 'idle' || room.queue.length === 0) return broadcast(room);
  const next = room.queue[0];
  const candidates = [...room.users.keys()].filter(id => id !== next.id);
  if (candidates.length < MIN_JUDGES) return broadcast(room);

  room.queue.shift();
  room.performer = next;
  room.judges = new Set(shuffle(candidates).slice(0, MAX_JUDGES));
  room.votes = new Map();
  room.phase = 'live';
  room.endsAt = Date.now() + ROUND_SEC * 1000;
  room.timer = setTimeout(() => finishRound(room), ROUND_SEC * 1000);

  // 出演者に「映像を送る相手」を伝える（観客全員）
  io.to(next.id).emit('peers', [...room.users.keys()].filter(id => id !== next.id));
  io.to(room.name).emit('round:start', { performer: next.name });
  broadcast(room);
}

function finishRound(room) {
  clearTimeout(room.timer);
  const perf = room.performer;
  const votes = [...room.votes.values()];
  const scores = votes.map(v => v.score);
  const avg = scores.length ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10 : null;
  const result = {
    name: perf.name,
    avg,
    scores: shuffle([...scores]), // 誰が何点かは分からないようにシャッフル
    comments: shuffle(votes.map(v => v.comment).filter(Boolean)),
    spread: scores.length ? Math.max(...scores) - Math.min(...scores) : 0,
    judges: scores.length,
    ranked: false,
  };
  if (perf.rankOptIn && scores.length >= 1) {
    ranking.push({ name: perf.name, avg, judges: scores.length, at: Date.now() });
    saveRanking();
    result.ranked = true;
    const sorted = topRanking();
    const idx = sorted.findIndex(r => r.name === perf.name && r.avg === avg);
    result.rank = idx >= 0 ? idx + 1 : null;
    io.emit('ranking', sorted);
  }
  room.lastResult = result;
  room.phase = 'result';
  room.endsAt = Date.now() + RESULT_SEC * 1000;
  io.to(room.name).emit('round:result', result);
  io.to(room.name).emit('round:end');
  broadcast(room);
  room.timer = setTimeout(() => resetToIdle(room), RESULT_SEC * 1000);
}

function cancelRound(room, reason) {
  clearTimeout(room.timer);
  io.to(room.name).emit('round:end');
  io.to(room.name).emit('round:cancel', { reason });
  resetToIdle(room);
}

function resetToIdle(room) {
  clearTimeout(room.timer);
  room.phase = 'idle';
  room.performer = null;
  room.judges = new Set();
  room.votes = new Map();
  tryStart(room);
}

io.on('connection', socket => {
  let room = null;
  let me = null;

  socket.on('join', ({ room: roomName, name }) => {
    if (room) return;
    room = getRoom(String(roomName || 'main').slice(0, 30));
    me = { id: socket.id, name: cleanName(name) };
    room.users.set(socket.id, me);
    socket.join(room.name);
    socket.emit('joined', { id: socket.id, name: me.name });
    socket.emit('ranking', topRanking());
    if (room.phase === 'live' && room.performer) io.to(room.performer.id).emit('peer:new', socket.id);
    if (room.phase === 'result' && room.lastResult) socket.emit('round:result', room.lastResult);
    tryStart(room);
  });

  socket.on('queue:join', ({ rankOptIn } = {}) => {
    if (!room || room.queue.some(q => q.id === socket.id) || room.performer?.id === socket.id) return;
    room.queue.push({ id: socket.id, name: me.name, rankOptIn: !!rankOptIn });
    tryStart(room);
  });

  socket.on('queue:leave', () => {
    if (!room) return;
    room.queue = room.queue.filter(q => q.id !== socket.id);
    broadcast(room);
  });

  // 出演者はいつでも途中でやめられる（ランキングには載らない）
  socket.on('perf:quit', () => {
    if (room && room.phase === 'live' && room.performer?.id === socket.id) cancelRound(room, '出演者が途中で退出しました');
  });

  socket.on('vote', ({ score, comment } = {}) => {
    if (!room || room.phase !== 'live' || !room.judges.has(socket.id)) return;
    const s = Math.max(0, Math.min(100, Math.round(Number(score))));
    if (!Number.isFinite(s)) return;
    room.votes.set(socket.id, { score: s, comment: filterComment(comment) });
    socket.emit('vote:ok', { score: s });
    broadcast(room);
    if (room.votes.size === room.judges.size) finishRound(room); // 全員投票したら早めに終了
  });

  // WebRTC シグナリング中継（出演者 ⇔ 観客のみ）
  socket.on('signal', ({ to, data } = {}) => {
    if (!room || !room.users.has(to) || !room.performer) return;
    if (socket.id !== room.performer.id && to !== room.performer.id) return;
    io.to(to).emit('signal', { from: socket.id, data });
  });

  socket.on('disconnect', () => {
    if (!room) return;
    room.users.delete(socket.id);
    room.queue = room.queue.filter(q => q.id !== socket.id);
    if (room.phase === 'live' && room.performer?.id === socket.id) {
      cancelRound(room, '出演者の接続が切れました');
    } else {
      if (room.judges.delete(socket.id)) room.votes.delete(socket.id);
      if (room.phase === 'live' && room.judges.size === 0) cancelRound(room, '審査員がいなくなりました');
      else if (room.phase === 'live' && room.votes.size > 0 && room.votes.size === room.judges.size) finishRound(room);
      else broadcast(room);
    }
    if (room.users.size === 0) { clearTimeout(room.timer); rooms.delete(room.name); }
  });
});

server.listen(PORT, () => console.log(`顔面ジャッジ起動: http://localhost:${PORT}`));
