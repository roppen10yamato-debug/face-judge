const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const roomName = params.get('room') || 'main';
const ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
const QUICK = ['雰囲気が好き', '笑顔がいい', '目が印象的', '清潔感ある', 'おしゃれ', '優しそう', 'かっこいい', 'かわいい', '話してみたい'];

let socket = null;
let myId = null;
let state = null;
let localStream = null;   // 出演者のカメラ映像
const pcs = new Map();    // WebRTC接続（相手ID → RTCPeerConnection）
let signalChain = Promise.resolve();
let timerInt = null;
let ranking = [];

// ---------- 入室 ----------
$('nameInput').value = localStorage.getItem('fj-name') || '';
const updateEnter = () => { $('enterBtn').disabled = !($('ageCheck').checked && $('nameInput').value.trim()); };
$('ageCheck').onchange = updateEnter; $('nameInput').oninput = updateEnter; updateEnter();

$('enterBtn').onclick = () => {
  const name = $('nameInput').value.trim();
  localStorage.setItem('fj-name', name);
  $('entry').classList.add('hidden');
  $('main').classList.remove('hidden');
  $('roomLabel').textContent = `ルーム: ${roomName}`;
  connect(name);
};

function connect(name) {
  socket = io();
  socket.on('connect', () => socket.emit('join', { room: roomName, name }));
  socket.on('joined', d => { myId = d.id; });
  socket.on('state', s => { state = s; render(); });
  socket.on('ranking', r => { ranking = r; renderRanking(); });
  socket.on('peers', ids => ids.forEach(callPeer));
  socket.on('peer:new', id => callPeer(id));
  socket.on('signal', msg => { signalChain = signalChain.then(() => handleSignal(msg)).catch(console.warn); });
  socket.on('round:start', ({ performer }) => {
    $('resultOverlay').classList.add('hidden');
    resetJudgePanel();
    toast(`${performer} さんの審査スタート！`);
  });
  socket.on('round:end', () => closeAllPeers());
  socket.on('round:cancel', ({ reason }) => toast(reason));
  socket.on('round:result', showResult);
  socket.on('vote:ok', ({ score }) => {
    $('voteStatus').textContent = `${score}点で採点しました（時間内なら変更できます）`;
    $('voteBtn').textContent = '採点を変更';
  });
}

// ---------- 画面描画 ----------
function render() {
  if (!state) return;
  const isPerformer = state.performer?.id === myId;
  const isJudge = state.judgeIds.includes(myId);
  const inQueue = state.queue.some(q => q.id === myId);
  const live = state.phase === 'live';

  $('viewerCount').textContent = `👀 ${state.viewers}`;
  $('stageIdle').classList.toggle('hidden', live || state.phase === 'result');
  $('stageTop').classList.toggle('hidden', !live);
  $('timerText').classList.toggle('hidden', !live);
  $('perfName').textContent = state.performer?.name || '';
  $('voteProgress').textContent = `採点 ${state.votedCount}/${state.judgeIds.length}`;

  if (state.phase === 'idle') {
    $('stageVideo').srcObject = null;
    const need = state.minJudges - (state.viewers - (state.queue.length ? 1 : 0));
    $('idleHint').textContent = state.queue.length === 0
      ? '「出演の列に並ぶ」で、あなたが出演できます'
      : need > 0 ? `審査員があと${need}人必要です（観客が${state.minJudges}人以上で開始）` : 'まもなく開始…';
  }

  $('judgePanel').classList.toggle('hidden', !(live && isJudge));
  $('performerPanel').classList.toggle('hidden', !(live && isPerformer));
  $('watchPanel').classList.toggle('hidden', !(live && !isJudge && !isPerformer));

  // 出演者は自分の映像をステージに表示
  if (live && isPerformer && localStream && $('stageVideo').srcObject !== localStream) {
    $('stageVideo').srcObject = localStream; $('stageVideo').muted = true; $('stageVideo').classList.add('mirror');
  }
  if (!isPerformer) $('stageVideo').classList.remove('mirror');

  $('queueBtn').classList.toggle('hidden', inQueue || isPerformer);
  $('leaveQueueBtn').classList.toggle('hidden', !inQueue);
  $('rankOptIn').disabled = inQueue || isPerformer;
  const pos = state.queue.findIndex(q => q.id === myId);
  $('queueMsg').textContent = pos >= 0 ? (pos === 0 ? 'あなたが次の出演者です' : `あなたは${pos + 1}番目です`) : '';

  const ql = $('queueList'); ql.replaceChildren();
  if (!state.queue.length) ql.append(li('（いません）', 'muted'));
  state.queue.forEach(q => ql.append(li(q.name + (q.id === myId ? '（あなた）' : ''))));

  if (!isPerformer && !inQueue && localStream) stopLocal();

  clearInterval(timerInt);
  if (live) {
    const end = Date.now() + state.remainingMs;
    const tick = () => {
      const ms = Math.max(0, end - Date.now());
      const sec = Math.ceil(ms / 1000);
      $('timerText').textContent = sec;
      $('timerText').classList.toggle('hurry', sec <= 10);
      $('timerFill').style.width = `${(ms / (state.roundSec * 1000)) * 100}%`;
    };
    tick(); timerInt = setInterval(tick, 250);
  } else {
    $('timerFill').style.width = '0';
  }
}

function li(text, cls) { const e = document.createElement('li'); e.textContent = text; if (cls) e.className = cls; return e; }

// ---------- 出演 ----------
$('queueBtn').onclick = async () => {
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: true })
      .catch(() => navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' } }));
  } catch {
    return toast('カメラが使えません。ブラウザのカメラ許可を確認してください');
  }
  $('preview').srcObject = localStream; $('preview').classList.remove('hidden');
  socket.emit('queue:join', { rankOptIn: $('rankOptIn').checked });
};
$('leaveQueueBtn').onclick = () => { socket.emit('queue:leave'); stopLocal(); };
$('quitBtn').onclick = () => { if (confirm('出演をやめますか？')) { socket.emit('perf:quit'); stopLocal(); } };

function stopLocal() {
  localStream?.getTracks().forEach(t => t.stop());
  localStream = null;
  $('preview').srcObject = null; $('preview').classList.add('hidden');
}

// ---------- 審査 ----------
QUICK.forEach(text => {
  const b = document.createElement('button'); b.textContent = text;
  b.onclick = () => { $('commentInput').value = text; };
  $('quickComments').append(b);
});
$('scoreRange').oninput = () => { $('scoreOut').textContent = $('scoreRange').value; };
$('voteBtn').onclick = () => socket.emit('vote', { score: +$('scoreRange').value, comment: $('commentInput').value });
function resetJudgePanel() {
  $('scoreRange').value = 50; $('scoreOut').textContent = '50';
  $('commentInput').value = ''; $('voteStatus').textContent = ''; $('voteBtn').textContent = '採点する';
}

// ---------- 結果 ----------
function showResult(r) {
  $('resName').textContent = `${r.name} さんの結果`;
  $('resMeta').textContent = r.judges ? `審査員 ${r.judges}人の平均` : '採点はありませんでした';
  const line = $('spreadLine'); line.replaceChildren();
  r.scores.forEach(s => { const d = document.createElement('div'); d.className = 'dot'; d.style.left = s + '%'; d.title = s + '点'; line.append(d); });
  $('spreadNote').textContent = r.judges > 1 ? `いちばん高い点と低い点の差：${r.spread}点。同じ顔でも、見る人によってこれだけ違います。` : '';
  const cl = $('resComments'); cl.replaceChildren();
  r.comments.forEach(c => cl.append(li('💬 ' + c)));
  $('resRank').textContent = r.ranked && r.rank ? `ランキング ${r.rank}位に入りました` : '';
  $('resultOverlay').classList.remove('hidden');
  $('stageVideo').srcObject = null;
  // 点数カウントアップ演出
  const target = r.avg ?? 0; const t0 = performance.now();
  const step = now => {
    const p = Math.min(1, (now - t0) / 1500);
    $('resAvg').textContent = r.avg == null ? '-' : (target * (1 - Math.pow(1 - p, 3))).toFixed(1);
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
// 次のラウンドが始まるか待機に戻ったら結果を閉じる
setInterval(() => { if (state && state.phase === 'idle') $('resultOverlay').classList.add('hidden'); }, 500);

// ---------- ランキング ----------
function renderRanking() {
  const mini = $('miniRanking'); mini.replaceChildren();
  if (!ranking.length) mini.append(li('まだ記録がありません', 'muted'));
  ranking.slice(0, 5).forEach(r => {
    const e = li(r.name); const b = document.createElement('b'); b.textContent = r.avg.toFixed(1); e.append(b); mini.append(e);
  });
  const body = $('rankingBody'); body.replaceChildren();
  ranking.forEach((r, i) => {
    const tr = document.createElement('tr');
    [i + 1, r.name, r.avg.toFixed(1), `${r.judges}人`, new Date(r.at).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })]
      .forEach(v => { const td = document.createElement('td'); td.textContent = v; tr.append(td); });
    body.append(tr);
  });
}
$('rankingBtn').onclick = () => $('rankingModal').classList.remove('hidden');
$('closeRanking').onclick = () => $('rankingModal').classList.add('hidden');

// ---------- WebRTC（出演者 → 観客全員へ映像配信） ----------
function newPeer(id) {
  pcs.get(id)?.close();
  const pc = new RTCPeerConnection(ICE);
  pc.onicecandidate = e => e.candidate && socket.emit('signal', { to: id, data: { candidate: e.candidate } });
  pc.ontrack = e => {
    const v = $('stageVideo');
    if (v.srcObject !== e.streams[0]) {
      v.srcObject = e.streams[0]; v.muted = false;
      v.play().catch(() => { v.muted = true; v.play(); $('unmuteBtn').classList.remove('hidden'); });
    }
  };
  pcs.set(id, pc);
  return pc;
}
async function callPeer(id) {
  if (!localStream) return;
  const pc = newPeer(id);
  localStream.getTracks().forEach(t => pc.addTrack(t, localStream));
  await pc.setLocalDescription(await pc.createOffer());
  socket.emit('signal', { to: id, data: { sdp: pc.localDescription } });
}
async function handleSignal({ from, data }) {
  if (data.sdp) {
    if (data.sdp.type === 'offer') {
      const pc = newPeer(from);
      await pc.setRemoteDescription(data.sdp);
      await pc.setLocalDescription(await pc.createAnswer());
      socket.emit('signal', { to: from, data: { sdp: pc.localDescription } });
    } else {
      await pcs.get(from)?.setRemoteDescription(data.sdp);
    }
  } else if (data.candidate) {
    await pcs.get(from)?.addIceCandidate(data.candidate).catch(() => {});
  }
}
function closeAllPeers() {
  pcs.forEach(pc => pc.close()); pcs.clear();
  if (state?.performer?.id === myId || !localStream) {} // 出演者のカメラは render() で停止
}
$('unmuteBtn').onclick = () => { $('stageVideo').muted = false; $('unmuteBtn').classList.add('hidden'); };

// 映像の右クリック・ドラッグ保存を抑止（完全な録画防止はできません）
$('stageVideo').addEventListener('contextmenu', e => e.preventDefault());

let toastT;
function toast(msg) {
  $('toast').textContent = msg; $('toast').classList.remove('hidden');
  clearTimeout(toastT); toastT = setTimeout(() => $('toast').classList.add('hidden'), 3000);
}
