// scripts/sync-intercom.mjs
// Espelha no Bug Hunter os tickets do Intercom que batem com:
//   tipo de ticket (TICKET_TYPE_ID) + inbox da equipe (TEAM_ID) + estado (STATE_LABEL).
// Node 18+ (fetch nativo), sem dependências.
//
// Uso:
//   node scripts/sync-intercom.mjs discover   -> lista IDs de equipes e tipos de ticket
//   DRY_RUN=1 node scripts/sync-intercom.mjs  -> mostra o que faria, sem gravar
//   node scripts/sync-intercom.mjs            -> sincroniza
//
// IMPORTANTE: este repositório é público, então os logs do Actions também são.
// Por isso o script só imprime CONTAGENS, nunca títulos ou IDs de tickets.

const env = process.env;
const need = k => { if (!env[k]) { console.error(`Falta a variável ${k}`); process.exit(1); } return env[k]; };

const INTERCOM_TOKEN = need('INTERCOM_TOKEN');
const IC = env.INTERCOM_BASE || 'https://api.intercom.io'; // EU: https://api.eu.intercom.io
const ICH = {
  Authorization: `Bearer ${INTERCOM_TOKEN}`,
  'Content-Type': 'application/json',
  Accept: 'application/json',
  'Intercom-Version': env.INTERCOM_VERSION || '2.14',
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const fold = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

async function ic(path, init = {}) {
  for (let i = 0; i < 5; i++) {
    const r = await fetch(IC + path, { ...init, headers: ICH });
    if (r.status === 429) { await sleep((Number(r.headers.get('retry-after')) || 10) * 1000); continue; }
    if (!r.ok) throw new Error(`Intercom ${r.status} em ${path}: ${(await r.text()).slice(0, 300)}`);
    return r.json();
  }
  throw new Error('Intercom: limite de requisições persistente');
}

/* ---------- modo discover: descobrir os IDs ---------- */
if (process.argv[2] === 'discover') {
  const teams = await ic('/teams');
  console.log('\nEQUIPES (use o id em TEAM_ID)');
  for (const t of teams.teams ?? []) console.log(`  ${t.id}\t${t.name}`);
  const types = await ic('/ticket_types');
  console.log('\nTIPOS DE TICKET (use o id em TICKET_TYPE_ID)');
  for (const t of types.data ?? []) console.log(`  ${t.id}\t${t.name}${t.archived ? ' (arquivado)' : ''}`);
  process.exit(0);
}

const TEAM_ID = need('TEAM_ID');
const TICKET_TYPE_ID = need('TICKET_TYPE_ID');
const STATE_LABEL = env.STATE_LABEL || 'Backlog';
const DRY_RUN = env.DRY_RUN === '1';
const RESTORE_FROM_HISTORY = env.RESTORE_FROM_HISTORY !== '0'; // Intercom é a fonte da verdade

const SUPABASE_URL = need('SUPABASE_URL').replace(/\/$/, '');
const SKEY = need('SUPABASE_SERVICE_KEY'); // service_role / sb_secret: NUNCA no index.html
const SBH = { apikey: SKEY, 'Content-Type': 'application/json' };
if (!SKEY.startsWith('sb_')) SBH.Authorization = `Bearer ${SKEY}`;

/* ---------- regras copiadas do index.html (mantenha os dois em sincronia) ---------- */
const RULES = [
  [['lançamento', 'lancamento', 'concilia', 'financeiro'], 'Financeiro'], [['smartpos'], 'SmartPOS'], [['impress'], 'Impressão'],
  [['fiscal'], 'Fiscal'], [['saipos bot'], 'Saipos BOT'], [['mesa'], 'Mesas'], [['ifood'], 'iFood'], [['estoque'], 'Estoque'],
  [['garçom', 'garcom'], 'App Garçom'], [['kanban', 'pedido', 'leitor'], 'Pedidos'], [['vendas'], 'Relatórios'],
  [['site delivery'], 'Site Delivery'], [['totem', 'pixel', 'api', 'bairro'], 'Integrações'], [['rollback'], 'Outros']];
function detectTheme(title) {
  const m = String(title || '').match(/^\s*\[([^\]]+)\]/);
  const k = String(m ? m[1] : title).toLowerCase().trim();
  for (const [words, theme] of RULES) if (words.some(w => k.includes(w))) return theme;
  return 'Outros';
}
const BLOCK = [/\bapis?\b/, /homologacao|homologacoes/]; // mesma regra do botão Importar
const blocked = t => BLOCK.some(r => r.test(fold(t)));

/* ---------- Intercom ---------- */
async function fetchIntercomTickets() {
  const out = [];
  let cursor;
  do {
    const body = {
      query: {
        operator: 'AND',
        value: [
          { field: 'ticket_type_id', operator: '=', value: String(TICKET_TYPE_ID) },
          { field: 'team_assignee_id', operator: '=', value: String(TEAM_ID) },
          { field: 'open', operator: '=', value: true },
        ],
      },
      pagination: { per_page: 150, ...(cursor ? { starting_after: cursor } : {}) },
    };
    const d = await ic('/tickets/search', { method: 'POST', body: JSON.stringify(body) });
    out.push(...(d.tickets ?? []));
    cursor = d.pages?.next?.starting_after;
  } while (cursor);
  return out;
}

const toRow = t => {
  const title = String(t.ticket_attributes?._default_title_ ?? '').trim();
  return {
    id: String(t.ticket_id),          // número exibido no Intercom (#)
    conv_id: String(t.id),            // id interno, usado no link "Abrir na Intercom"
    title,
    theme: detectTheme(title),
    state: t.ticket_state?.internal_label ?? null,
  };
};

/* ---------- Supabase (REST) ---------- */
async function sb(path, init = {}) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { ...init, headers: { ...SBH, ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`Supabase ${r.status} em ${path.split('?')[0]}: ${(await r.text()).slice(0, 300)}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
async function sbAll(table, cols) {
  const out = [];
  for (let off = 0; ; off += 1000) {
    const rows = await sb(`${table}?select=${cols}&order=id&limit=1000&offset=${off}`);
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}
const upsert = (table, rows, conflict = 'id') => rows.length
  ? sb(`${table}?on_conflict=${conflict}`, { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(rows) })
  : null;
async function del(table, ids) {
  for (let i = 0; i < ids.length; i += 100) {
    const list = ids.slice(i, i + 100).map(x => `"${String(x).replace(/"/g, '')}"`).join(',');
    await sb(`${table}?id=in.(${encodeURIComponent(list)})`, { method: 'DELETE' });
  }
}

/* ---------- sincronização ---------- */
const tickets = await fetchIntercomTickets();
const byState = {};
for (const t of tickets) { const l = t.ticket_state?.internal_label ?? '(sem estado)'; byState[l] = (byState[l] || 0) + 1; }
console.log(`Intercom (tipo + equipe, abertos): ${tickets.length} | por estado: ${JSON.stringify(byState)}`);

const wanted = new Map();
for (const t of tickets) {
  if (fold(t.ticket_state?.internal_label) !== fold(STATE_LABEL)) continue;
  const r = toRow(t);
  if (!r.title || blocked(r.title)) continue;
  wanted.set(r.id, r);
}
console.log(`Correspondem ao estado "${STATE_LABEL}": ${wanted.size}`);

// Trava de segurança: filtro errado ou falha da API não pode esvaziar o board.
if (wanted.size === 0) {
  console.error('Nenhum ticket encontrado. Confira TEAM_ID, TICKET_TYPE_ID e o nome do estado (veja a contagem por estado acima). Nada foi alterado.');
  process.exit(1);
}

const board = await sbAll('tickets', 'id,conv_id,title,theme,state,added_at');
const hist = await sbAll('history', 'id');
const boardById = new Map(board.map(b => [b.id, b]));
const histIds = new Set(hist.map(h => h.id));

const toAdd = [...wanted.values()].filter(r => !boardById.has(r.id) && (RESTORE_FROM_HISTORY || !histIds.has(r.id)));
const fromHistory = toAdd.filter(r => histIds.has(r.id));
const toRetitle = [...wanted.values()].filter(r => boardById.has(r.id) && boardById.get(r.id).title !== r.title);
// cards manuais (id começa com "M") nunca são arquivados pelo job
const toArchive = board.filter(b => !wanted.has(b.id) && !String(b.id).startsWith('M'));

console.log(`Plano: +${toAdd.length} novos (${fromHistory.length} voltando do histórico) | ${toRetitle.length} títulos | -${toArchive.length} arquivar`);

if (toArchive.length > Math.max(10, board.length * 0.5) && env.FORCE !== '1') {
  console.error('Arquivaria mais da metade do board. Parece erro de filtro; abortando. Use FORCE=1 se for intencional.');
  process.exit(1);
}
if (DRY_RUN) { console.log('DRY_RUN: nada foi gravado.'); process.exit(0); }

const now = new Date().toISOString();

// 1) adicionar primeiro (se algo falhar depois, nada se perde)
await upsert('tickets', toAdd.map(r => ({ ...r, added_at: now })));
await del('history', fromHistory.map(r => r.id));

// 2) títulos atualizados (tema fica como está: pode ter sido movido à mão)
for (const r of toRetitle) await sb(`tickets?id=eq.${encodeURIComponent(r.id)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ title: r.title }) });

// 3) arquivar o que saiu do filtro (resolvido ou movido de estado/equipe no Intercom)
await upsert('history', toArchive.map(b => ({ ...b, removed_at: now })));
await del('tickets', toArchive.map(b => b.id));

// 4) rodapé "Última atualização"
await upsert('meta', [{ key: 'last_update', value: now }], 'key');

console.log('Sincronização concluída.');
