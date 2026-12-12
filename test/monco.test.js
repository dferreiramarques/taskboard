'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../monco.js');

const PROJ = '5e3e47e0-0000-4000-8000-000000000001';
const EU = { id: 'u-eu', email: 'eu@monco.io' };

/* Supabase falso em memória: as chamadas que o store usa */
function supaFalso(o = {}) {
  const st = {
    fatias: o.fatias || [{ app: 'taskboards', dados: {}, versao: 1, por: null, em: null }],
    membros: o.membros || [{ conta: EU.id, acesso: 'editor', apps: ['casca', 'roadmaps', 'taskboards', 'diagramico', 'veredicto'] }],
    gravacoes: [],
    falhar: false
  };
  return {
    st,
    utilizador: () => EU,
    perfis: () => Promise.resolve([{ conta: 'u-ana', nome: 'Ana' }]),
    lerProjecto: () => Promise.resolve(o.semProjecto ? null : { id: PROJ, nome: 'Receitas' }),
    lerFatias: () => Promise.resolve(JSON.parse(JSON.stringify(st.fatias))),
    listarMembros: () => Promise.resolve(st.membros),
    gravarFatia: (p, app, dados, versaoLida) => {
      if (st.falhar) return Promise.reject(new Error('falha de rede'));
      st.gravacoes.push({ app, dados, versaoLida });
      const f = st.fatias.find(x => x.app === app);
      if (f.versao !== versaoLida) return Promise.resolve({ ok: false, conflito: true, versao: f.versao, dados: f.dados, por: f.por, em: f.em });
      f.dados = dados; f.versao++; f.por = EU.id; f.em = new Date().toISOString();
      return Promise.resolve({ ok: true, versao: f.versao });
    }
  };
}

const board = (extra = {}) => ({ id: 'inc_a1', name: 'Sprint 1', createdAt: 1, cards: [], ...extra });
const espera = ms => new Promise(r => setTimeout(r, ms));

test('limparBoards: lixo dá [] e nunca lança', () => {
  for (const x of [null, undefined, 42, 'x', {}, { boards: 'x' }, { boards: [null, 3, 'a'] }]) assert.deepEqual(M.limparBoards(x), []);
});

test('limparBoards: campos de incremento e de cartão; o resto cai', () => {
  const [b] = M.limparBoards({ boards: [{
    id: 'inc_a1', name: '  Sprint 1  ', createdAt: '2026-11-09T10:00:00Z', color: '#ff0000', share: { fileId: 'x' }, team: { role: 'owner' },
    tipo: 'incremento', feature: 'fea_x1', objectivo: ' primeiro roadmap ', inicio: '2026-11-09', fim: '2026-11-20', lixo: 1,
    cards: [
      { id: 'crt_1', title: 'Fazer', status: 'todo', tipo: 'bug', origem: 'hip_abc', owner: 'Ana', dueDate: 'ontem', x: 1 },
      { id: 'crt_2', title: 'Sem estado', status: 'feito' },
      { title: '', status: 'todo' },
      { id: 'crt_3', title: 'Origem má', status: 'done', tipo: 'epico', origem: 'fea_x' }
    ]
  }] });
  assert.equal(b.name, 'Sprint 1');
  assert.equal(b.createdAt, Date.parse('2026-11-09T10:00:00Z'));
  assert.equal(b.color, '#ff0000');
  assert.equal(b.tipo, 'incremento');
  assert.equal(b.feature, 'fea_x1');
  assert.equal(b.objectivo, 'primeiro roadmap');
  assert.equal(b.inicio, '2026-11-09');
  assert.equal(b.fim, '2026-11-20');
  assert.ok(!('share' in b) && !('team' in b) && !('lixo' in b));
  assert.deepEqual(b.cards.map(c => c.id), ['crt_1', 'crt_3']);
  assert.equal(b.cards[0].tipo, 'bug');
  assert.equal(b.cards[0].origem, 'hip_abc');
  assert.equal(b.cards[0].dueDate, '');
  assert.ok(!('x' in b.cards[0]));
  assert.ok(!('tipo' in b.cards[1]) && !('origem' in b.cards[1]));
});

test('limparBoards: ids repetidos ou inseguros ganham id novo com prefixo', () => {
  const r = M.limparBoards([board(), board({ cards: [{ id: 'a b', title: 't', status: 'todo' }] })]);
  assert.equal(r[0].id, 'inc_a1');
  assert.match(r[1].id, /^inc_/);
  assert.match(r[1].cards[0].id, /^crt_/);
});

test('featuresDe: features do roadmap actual, só de leitura', () => {
  const f = M.featuresDe({ current: 'r2', roadmaps: [
    { id: 'r1', now: [{ id: 'fea_x', title: 'Outro' }] },
    { id: 'r2', now: [{ id: 'fea_a', title: 'Login' }], next: [{ id: 'fea_b', title: 'Pesquisa' }, { id: 'fea_a', title: 'dup' }], later: [{ id: 'mau id', title: 'x' }, { id: 'fea_c', title: '' }] }
  ] });
  assert.deepEqual(f, [{ id: 'fea_a', title: 'Login', coluna: 'now' }, { id: 'fea_b', title: 'Pesquisa', coluna: 'next' }]);
  assert.deepEqual(M.featuresDe(null), []);
  assert.deepEqual(M.featuresDe({ roadmaps: 'x' }), []);
});

test('fatiaDe: formato de exportação do Taskboards, sem estado de Drive', () => {
  const f = M.fatiaDe([board({ share: { fileId: 'x' }, team: {}, tomb: {} })]);
  assert.equal(f.app, 'taskboards');
  assert.equal(f.version, 1);
  assert.equal(f.boards.length, 1);
  assert.ok(!('share' in f.boards[0]) && !('team' in f.boards[0]) && !('tomb' in f.boards[0]));
});

test('store: abrir lê boards, features e acesso', async () => {
  const supa = supaFalso({ fatias: [
    { app: 'taskboards', dados: { boards: [board({ tipo: 'incremento' })] }, versao: 3 },
    { app: 'roadmaps', dados: { roadmaps: [{ id: 'r', now: [{ id: 'fea_a', title: 'Login' }] }] }, versao: 1 }
  ] });
  const s = M.store(supa, PROJ, { documento: null, atraso: 0 });
  const info = await s.abrir();
  assert.deepEqual(info, { nome: 'Receitas', podeEscrever: true, acesso: 'editor', versao: 3 });
  assert.equal(s.ler()[0].tipo, 'incremento');
  assert.deepEqual(s.features(), [{ id: 'fea_a', title: 'Login', coluna: 'now' }]);
});

test('store: projecto sem acesso → erro claro', async () => {
  const s = M.store(supaFalso({ semProjecto: true }), PROJ, { documento: null });
  await assert.rejects(s.abrir(), /no access/);
});

test('store: gravar com a versão lida; mudar só de board não grava', async () => {
  const supa = supaFalso();
  const s = M.store(supa, PROJ, { documento: null, atraso: 5 });
  await s.abrir();
  assert.equal(s.escrever([]), true);           // fatia vazia → [] → igual ao gravado: nada a gravar
  await espera(20);
  assert.equal(supa.st.gravacoes.length, 0);
  s.escrever([board({ tipo: 'incremento', objectivo: 'x' })]);
  assert.equal(s.estado().fase, 'por-gravar');
  await espera(20);
  assert.equal(supa.st.gravacoes.length, 1);
  assert.equal(supa.st.gravacoes[0].versaoLida, 1);
  assert.equal(supa.st.gravacoes[0].app, 'taskboards');
  assert.equal(supa.st.gravacoes[0].dados.boards[0].objectivo, 'x');
  assert.equal(s.estado().fase, 'gravado');
  assert.equal(s.estado().versao, 2);
  s.escrever(s.ler());                          // o mesmo outra vez → não grava
  await espera(20);
  assert.equal(supa.st.gravacoes.length, 1);
});

test('store: conflito fica à espera; usar a versão deles ou gravar por cima', async () => {
  const supa = supaFalso();
  const s = M.store(supa, PROJ, { documento: null, atraso: 0 });
  await s.abrir();
  // outra pessoa grava entretanto
  Object.assign(supa.st.fatias[0], { versao: 5, por: 'u-ana', em: new Date().toISOString(), dados: { boards: [board({ name: 'Da Ana' })] } });
  s.escrever([board({ name: 'Meu' })]);
  await espera(15);
  const e = s.estado();
  assert.equal(e.fase, 'conflito');
  assert.equal(e.conflito.versao, 5);
  assert.equal(e.conflito.nome, 'Ana');
  s.escrever([board({ name: 'Meu 2' })]);       // em conflito, editar não grava sozinho
  await espera(15);
  assert.equal(supa.st.gravacoes.length, 1);
  assert.equal(s.usarDeles()[0].name, 'Da Ana');
  assert.equal(s.estado().fase, 'gravado');
  assert.equal(s.estado().versao, 5);
  // e agora o outro caminho
  supa.st.fatias[0].versao = 6;
  s.escrever([board({ name: 'Meu 3' })]);
  await espera(15);
  assert.equal(s.estado().fase, 'conflito');
  await s.gravarPorCima();
  assert.equal(s.estado().fase, 'gravado');
  assert.equal(supa.st.fatias[0].dados.boards[0].name, 'Meu 3');
  assert.equal(supa.st.fatias[0].versao, 7);
});

test('store: leitor (ou editor sem taskboards) não grava', async () => {
  for (const m of [{ conta: EU.id, acesso: 'leitor', apps: ['taskboards'] }, { conta: EU.id, acesso: 'editor', apps: ['veredicto'] }]) {
    const supa = supaFalso({ membros: [m] });
    const s = M.store(supa, PROJ, { documento: null, atraso: 0 });
    const info = await s.abrir();
    assert.equal(info.podeEscrever, false);
    assert.equal(s.escrever([board()]), false);
    await espera(10);
    assert.equal(supa.st.gravacoes.length, 0);
  }
});

test('store: falha de rede guarda o pendente e deixa tentar de novo', async () => {
  const supa = supaFalso();
  const s = M.store(supa, PROJ, { documento: null, atraso: 0 });
  await s.abrir();
  supa.st.falhar = true;
  s.escrever([board()]);
  await espera(10);
  assert.equal(s.estado().fase, 'erro');
  assert.equal(s.porGravar(), true);
  supa.st.falhar = false;
  await s.gravarJa();
  assert.equal(s.estado().fase, 'gravado');
  assert.equal(s.porGravar(), false);
});

test('store: reler adopta versão nova sem alterações locais e avisa quem gravou', async () => {
  const supa = supaFalso();
  const s = M.store(supa, PROJ, { documento: null, atraso: 1000 });
  await s.abrir();
  let visto = null;
  s.aoMudar((boards, info) => { visto = { boards, info }; });
  Object.assign(supa.st.fatias[0], { versao: 2, por: 'u-ana', dados: { boards: [board({ name: 'Da Ana' })] } });
  const r = await s.reler();
  assert.deepEqual(r, { versao: 2, nome: 'Ana' });
  assert.equal(visto.boards[0].name, 'Da Ana');
  // com alterações por gravar → conflito, não adopta
  s.escrever([board({ name: 'Meu' })]);
  supa.st.fatias[0].versao = 3;
  assert.deepEqual(await s.reler(), { conflito: true });
  assert.equal(s.estado().fase, 'conflito');
});
