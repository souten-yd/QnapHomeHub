// API token management (administrator login required). The token value is shown once and kept only in this page's memory.
const $ = selector => document.querySelector(selector);
const ACTION_LABELS = { power: 'power（PC電源の起動）', press: 'press（押す）', on: 'on', off: 'off' };

async function call(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { 'content-type': 'application/json', ...(options.headers || {}) } });
  const text = await response.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = { error: text }; } }
  if (!response.ok) throw new Error(data?.error || response.statusText);
  return data;
}

function checkbox(group, value, label) {
  const wrap = document.createElement('label');
  wrap.className = 'check';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.value = value;
  input.dataset.group = group;
  wrap.append(input, document.createTextNode(' ' + label));
  return wrap;
}

let deviceNames = new Map();

async function refresh() {
  const [devices, tokens] = await Promise.all([call('/api/devices'), call('/api/tokens')]);
  deviceNames = new Map(devices.devices.map(d => [d.id, d.name]));
  const checked = group => new Set([...document.querySelectorAll(`input[data-group="${group}"]:checked`)].map(i => i.value));
  const keepDevices = checked('device');
  const keepActions = checked('action');
  const devBox = $('#tokenDevices');
  devBox.replaceChildren(...devices.devices.map(d => checkbox('device', d.id, d.name)));
  if (!devices.devices.length) devBox.textContent = '登録済みデバイスがありません。';
  const actBox = $('#tokenActions');
  actBox.replaceChildren(...tokens.actions.map(a => checkbox('action', a, ACTION_LABELS[a] || a)));
  document.querySelectorAll('input[data-group]').forEach(i => {
    i.checked = (i.dataset.group === 'device' ? keepDevices : keepActions).has(i.value);
  });
  renderList(tokens.tokens);
}

function fmt(value) { return value ? new Date(value).toLocaleString('ja-JP') : 'まだ使われていません'; }

function renderList(tokens) {
  $('#tokenBadge').textContent = `${tokens.length}件`;
  const box = $('#tokenList');
  box.classList.toggle('empty', !tokens.length);
  if (!tokens.length) { box.textContent = '鍵はありません。'; return; }
  box.replaceChildren(...tokens.map(t => {
    const card = document.createElement('article');
    const title = document.createElement('h3');
    title.textContent = t.name;
    const meta = document.createElement('p');
    meta.className = 'meta';
    meta.textContent = `対象: ${t.devices.map(id => deviceNames.get(id) || id).join(', ')} / 操作: ${t.actions.join(', ')}\n作成: ${fmt(t.created_at)}\n最後に使用: ${fmt(t.last_used_at)}`;
    meta.style.whiteSpace = 'pre-line';
    const remove = document.createElement('button');
    remove.className = 'danger';
    remove.textContent = '取り消し';
    remove.onclick = async () => {
      if (!confirm(`鍵「${t.name}」を取り消します。この鍵を使う機械は操作できなくなります。`)) return;
      try { await call(`/api/tokens/${encodeURIComponent(t.id)}`, { method: 'DELETE' }); await refresh(); }
      catch (error) { $('#tokenMessage').textContent = '取り消しに失敗しました: ' + error.message; }
    };
    card.append(title, meta, remove);
    return card;
  }));
}

function hideReveal() {
  $('#tokenValue').textContent = '';
  $('#tokenReveal').classList.add('hidden');
}

$('#tokenCreate').onclick = async () => {
  const pick = group => [...document.querySelectorAll(`input[data-group="${group}"]:checked`)].map(i => i.value);
  $('#tokenMessage').textContent = '';
  try {
    const created = await call('/api/tokens', {
      method: 'POST',
      body: JSON.stringify({ name: $('#tokenName').value, devices: pick('device'), actions: pick('action') }),
    });
    $('#tokenValue').textContent = created.token;
    $('#tokenReveal').classList.remove('hidden');
    $('#tokenName').value = '';
    await refresh();
  } catch (error) { $('#tokenMessage').textContent = '作成できません: ' + error.message; }
};
$('#tokenCopy').onclick = async () => {
  try { await navigator.clipboard.writeText($('#tokenValue').textContent); $('#tokenMessage').textContent = 'コピーしました。'; }
  catch { $('#tokenMessage').textContent = 'コピーできません。表示された鍵を選択してコピーしてください。'; }
};
$('#tokenHide').onclick = hideReveal;
$('#tokenPanel').addEventListener('toggle', () => {
  if ($('#tokenPanel').open) refresh().catch(error => { $('#tokenMessage').textContent = '取得できません: ' + error.message; });
  else hideReveal();
});
