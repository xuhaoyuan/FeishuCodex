// Same interactive card format as the approval flow. Pagination, active nonces
// and the mapping from button indices to local objects belong to the bridge.
const tones = new Set(['blue','wathet','turquoise','green','yellow','orange','red','carmine','violet','purple','indigo','grey']);
const actionCode = /^[a-z][a-z0-9-]{0,23}(?::[0-9]{1,5})?$/;
const graphemes = new Intl.Segmenter('zh', {granularity:'grapheme'});
const plain = content => ({tag:'plain_text', content});

// Bound both the input scanned and the output in UTF-16 units. Break only
// between grapheme clusters so a short title never ends in half an emoji.
function text(value, limit, lines = 1) {
  if (typeof value !== 'string') return '';
  const parts = value.slice(0, limit * 8).toWellFormed()
    .replace(/[\u00ad\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu, '')
    .replace(/\r\n?/gu, '\n')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/gu, ' ')
    .replace(/[^\S\n]+/gu, ' ')
    .split('\n').map(line => line.trim()).filter(Boolean);
  // Preserve short status lines, flatten excess breaks in pasted content.
  const clean = [...parts.slice(0, lines - 1), parts.slice(lines - 1).join(' ')].join('\n').trimEnd();
  if (clean.length <= limit) return clean;
  let prefix = '';
  for (const {segment} of graphemes.segment(clean)) {
    if (prefix.length + segment.length >= limit) break;
    prefix += segment;
  }
  return prefix.trimEnd() + '…';
}

function button(spec, nonce, fallback = '') {
  if (!nonce || typeof spec?.action !== 'string' || !actionCode.test(spec.action)) return;
  const label = text(spec.label, 8) || fallback;
  if (!label) return;
  return {
    tag:'button', text:plain(label), type:spec.danger ? 'danger' : spec.primary ? 'primary' : 'default',
    value:{fc:'panel-v1', nonce, action:spec.action},
  };
}

// In card JSON 1.0 the form is a root element. Only its submit button
// triggers a callback, with the user's input in event.action.form_value.query.
function searchForm(nonce) {
  return {
    tag:'form', name:'session_search',
    elements:[
      {
        tag:'input', name:'query', required:true, max_length:64, input_type:'text', width:'fill',
        label:plain('搜索会话'), placeholder:plain('多个关键词用空格分隔'),
        fallback:{tag:'fallback_text', text:plain('发送 /会话 关键词 或 /分区 关键词 搜索。')},
      },
      {
        ...button({label:'搜索', action:'query', primary:true}, nonce),
        name:'search_submit', action_type:'form_submit',
      },
    ],
  };
}

export function panelCard({title, subtitle, rows = [], page = 0, actions = [], note = '', tone = 'blue', nonce, search = false} = {}) {
  // The caller has already sliced the page and put its counters in subtitle.
  const key = typeof nonce === 'string' && /^[a-f0-9]{32}$/.test(nonce) ? nonce : null;
  const elements = [];
  for (const row of Array.isArray(rows) ? rows.slice(0, 5) : []) {
    const heading = text(row?.title, 64);
    const detail = text(row?.detail, 160, 3);
    const content = [heading, detail].filter(Boolean).join('\n');
    if (!content) continue;
    const block = {tag:'div', text:plain(content)};
    const extra = button(row, key, '选择');
    if (extra) block.extra = extra;
    elements.push(block);
  }
  const intro = text(subtitle, 240, 6);
  if (intro) {
    // Use a quiet caption for lists and a full body for standalone statuses.
    elements.unshift(elements.length ? {tag:'note', elements:[plain(intro)]} : {tag:'div', text:plain(intro)});
  }
  if (search === true && key) elements.splice(intro ? 1 : 0, 0, searchForm(key));
  const buttons = (Array.isArray(actions) ? actions.slice(0, 4) : [])
    .map(item => button(item, key)).filter(Boolean);
  for (let i = 0; i < buttons.length; i += 2) {
    elements.push({tag:'action', actions:buttons.slice(i, i + 2)});
  }
  const hint = text(note, 180, 3);
  if (!elements.length) elements.push({tag:'div', text:plain(hint || '暂无内容')});
  else if (hint) elements.push({tag:'note', elements:[plain(hint)]});
  return {
    config:{wide_screen_mode:true, enable_forward:false, update_multi:true},
    header:{template:tones.has(tone) ? tone : 'blue', title:plain(text(title, 36) || 'AgentLink')},
    elements,
  };
}
