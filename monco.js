'use strict';
/* monco.js — Taskboards em modo monco: as boards vivem na fatia `taskboards` de um projecto monco no Supabase
 * (nimble-suite/docs/esquema-projecto.md §3.3), não no Drive nem no localStorage.
 *
 * - limparBoards(): nunca confiar no que vem da base — só os campos conhecidos, ids únicos, caps.
 *   Inclui os campos de incremento da board (tipo, feature, objectivo, inicio, fim) e do cartão (tipo, origem).
 * - featuresDe(): as features do roadmap do projecto (fatia `roadmaps`), só de leitura, para ligar um incremento.
 * - store(): a costura. abrir() carrega projecto, fatias e acesso; ler() devolve a memória; escrever(boards)
 *   actualiza a memória e agenda gravar_fatia (debounce) com a versão lida. Conflito → fica à espera do humano
 *   (usarDeles / gravarPorCima); nunca grava por cima sozinho. Mesmo desenho do store.monco do Veredicto.
 *
 * Sem DOM: corre no browser (window.TBMonco) e no Node (testes). */
(function (raiz) {
  var TIPOS_BOARD = ['incremento', 'idear', 'livre'];
  var ESTADOS = ['archive', 'todo', 'inprogress', 'done'];
  var RE_ID = /^[A-Za-z0-9_-]{1,64}$/;
  var RE_DATA = /^\d{4}-\d{2}-\d{2}$/;
  var RE_COR = /^#[0-9a-fA-F]{6}$/;
  var RE_HIP = /^hip_[A-Za-z0-9_-]{1,60}$/;
  var LIM = { boards: 200, cards: 2000, nome: 32, titulo: 200, dono: 80, nota: 500, objectivo: 300 };

  function texto(v, max) { return typeof v === 'string' ? v.trim().slice(0, max) : ''; }
  function instante(v) {
    var n = typeof v === 'string' && !/^\d+$/.test(v) ? Date.parse(v) : Number(v);
    return isFinite(n) && n > 0 ? n : 0;
  }

  /* campos de incremento da board (esquema §3.3) — só os válidos; os ausentes ficam ausentes */
  function camposBoard(b, out) {
    if (TIPOS_BOARD.indexOf(b.tipo) >= 0) out.tipo = b.tipo;
    if (typeof b.feature === 'string' && RE_ID.test(b.feature)) out.feature = b.feature;
    var obj = texto(b.objectivo, LIM.objectivo);
    if (obj) out.objectivo = obj;
    if (RE_DATA.test(b.inicio)) out.inicio = b.inicio;
    if (RE_DATA.test(b.fim)) out.fim = b.fim;
    return out;
  }

  /* campos novos do cartão: tipo tarefa|bug, origem hip_… (ajuste vindo do Veredicto) */
  function camposCard(c, out) {
    if (c.tipo === 'tarefa' || c.tipo === 'bug') out.tipo = c.tipo;
    if (typeof c.origem === 'string' && RE_HIP.test(c.origem)) out.origem = c.origem;
    return out;
  }

  function limparCards(raw, novoId, vistos) {
    return (Array.isArray(raw) ? raw : []).filter(function (c) {
      return c && typeof c === 'object' && typeof c.title === 'string' && c.title.trim() && ESTADOS.indexOf(c.status) >= 0;
    }).slice(0, LIM.cards).map(function (c) {
      var id = typeof c.id === 'string' && RE_ID.test(c.id) && !vistos[c.id] ? c.id : novoId('crt_');
      vistos[id] = true;
      var card = {
        id: id,
        title: texto(c.title, LIM.titulo),
        owner: texto(c.owner, LIM.dono),
        dueDate: RE_DATA.test(c.dueDate) ? c.dueDate : '',
        status: c.status,
        createdAt: instante(c.createdAt) || Date.now()
      };
      if (Number.isFinite(c.sortOrder)) card.sortOrder = c.sortOrder;
      if (Number.isFinite(c.updatedAt)) card.updatedAt = c.updatedAt;
      var nota = texto(c.note, LIM.nota);
      if (nota) card.note = nota;
      if (c.effort === 'low' || c.effort === 'high') card.effort = c.effort;
      if (c.impact === 'low' || c.impact === 'high') card.impact = c.impact;
      return camposCard(c, card);
    });
  }

  /* dados da fatia (ou um backup) → boards limpas. Lixo → []. Nunca lança. */
  function limparBoards(dados, novoId) {
    novoId = novoId || idNovo;
    var raw = Array.isArray(dados) ? dados : dados && Array.isArray(dados.boards) ? dados.boards : [];
    var idsBoards = {}, idsCards = {};
    return raw.filter(function (b) { return b && typeof b === 'object'; }).slice(0, LIM.boards).map(function (b, i) {
      var id = typeof b.id === 'string' && RE_ID.test(b.id) && !idsBoards[b.id] ? b.id : novoId('inc_');
      idsBoards[id] = true;
      var board = {
        id: id,
        name: texto(b.name, LIM.nome) || 'Board ' + (i + 1),
        cards: limparCards(b.cards, novoId, idsCards),
        createdAt: instante(b.createdAt) || Date.now()
      };
      if (RE_COR.test(b.color)) board.color = b.color;
      return camposBoard(b, board);
    });
  }

  /* o que se grava na fatia: o formato de exportação do Taskboards, sem estado de Drive (share, team, tomb) */
  function fatiaDe(boards) {
    return { app: 'taskboards', version: 1, boards: limparBoards(JSON.parse(JSON.stringify(boards || [])), function () { return 'x_' + Math.random().toString(36).slice(2, 10); }) };
  }

  /* features do roadmap do projecto (fatia `roadmaps`, esquema §3.2) → [{ id, title, coluna }] */
  function featuresDe(dadosRoadmaps) {
    var d = dadosRoadmaps || {};
    var lista = Array.isArray(d.roadmaps) ? d.roadmaps : [];
    var r = lista.filter(function (x) { return x && x.id === d.current; })[0] || lista[0];
    if (!r || typeof r !== 'object') return [];
    var out = [], vistos = {};
    ['now', 'next', 'later', 'shipped'].forEach(function (col) {
      (Array.isArray(r[col]) ? r[col] : []).forEach(function (it) {
        if (!it || typeof it.id !== 'string' || !RE_ID.test(it.id) || vistos[it.id]) return;
        var t = texto(it.title, 120);
        if (!t) return;
        vistos[it.id] = true;
        out.push({ id: it.id, title: t, coluna: col });
      });
    });
    return out.slice(0, 500);
  }

  function idNovo(prefixo) { return (prefixo || '') + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

  /* ── a costura ──────────────────────────────────────────────────────────────
     opts: { atraso (ms, omissão 800), documento (visibilitychange; omissão window.document), agora } */
  function store(supa, projecto, opts) {
    opts = opts || {};
    var atraso = opts.atraso == null ? 800 : opts.atraso;
    var documento = opts.documento !== undefined ? opts.documento : raiz.document;
    var agora = opts.agora || function () { return Date.now(); };

    var st = {
      aberto: false, nome: '', podeEscrever: false, acesso: null,
      boards: [], features: [], versao: 0, por: null, em: null, gravado: '',
      pendente: false, emVoo: null, repetir: false, conflito: null, erro: null
    };
    var timer = null;
    var ouvMudar = [], ouvEstado = [];
    var nomes = {};

    function eu() { var u = supa.utilizador(); return u ? u.id : null; }
    function assinatura(boards) { return JSON.stringify(fatiaDe(boards).boards); }

    function nomeDe(conta) {
      if (!conta) return Promise.resolve('someone');
      if (conta === eu()) return Promise.resolve('you, in another tab or browser');
      if (nomes[conta]) return Promise.resolve(nomes[conta]);
      return supa.perfis([conta]).then(function (r) {
        var n = r && r[0] && r[0].nome ? String(r[0].nome) : 'someone';
        nomes[conta] = n; return n;
      }, function () { return 'someone'; });
    }

    function estado() {
      return {
        fase: st.conflito ? 'conflito' : st.erro ? 'erro' : st.emVoo ? 'a-gravar' : st.pendente ? 'por-gravar' : 'gravado',
        podeEscrever: st.podeEscrever, acesso: st.acesso, versao: st.versao, por: st.por, em: st.em,
        conflito: st.conflito ? { versao: st.conflito.versao, por: st.conflito.por, em: st.conflito.em, nome: st.conflito.nome } : null,
        erro: st.erro
      };
    }
    function emitir() { var e = estado(); ouvEstado.forEach(function (cb) { cb(e); }); }

    function marcarConflito(c) {
      clearTimeout(timer);
      st.conflito = { versao: c.versao, dados: c.dados, por: c.por || null, em: c.em || null, nome: null };
      var este = st.conflito;
      emitir();
      return nomeDe(este.por).then(function (n) { if (st.conflito === este) { este.nome = n; emitir(); } });
    }

    function porApp(fatias) {
      var por = {};
      (Array.isArray(fatias) ? fatias : []).forEach(function (f) { if (f && f.app) por[f.app] = f; });
      return por;
    }

    function adoptar(f) {
      st.boards = limparBoards(f && f.dados);
      st.gravado = assinatura(st.boards);
      st.versao = f ? Number(f.versao) || 0 : 0;
      st.por = f ? f.por || null : null;
      st.em = f ? f.em || null : null;
    }

    function abrir() {
      return Promise.all([supa.lerProjecto(projecto), supa.lerFatias(projecto), supa.listarMembros(projecto)]).then(function (r) {
        var p = r[0];
        if (!p) { var e = new Error('this project does not exist or you have no access to it'); e.codigo = 'sem-acesso'; throw e; }
        var u = eu();
        var m = (Array.isArray(r[2]) ? r[2] : []).filter(function (x) { return x && x.conta === u; })[0] || null;
        st.nome = String(p.nome || '');
        st.acesso = m ? m.acesso : null;
        st.podeEscrever = !!m && (m.acesso === 'dono' || m.acesso === 'editor') && Array.isArray(m.apps) && m.apps.indexOf('taskboards') >= 0;
        var por = porApp(r[1]);
        adoptar(por.taskboards);
        st.features = featuresDe(por.roadmaps && por.roadmaps.dados);
        st.aberto = true;
        if (documento && documento.addEventListener) {
          documento.addEventListener('visibilitychange', function () { if (documento.visibilityState === 'visible') reler(); });
        }
        emitir();
        return { nome: st.nome, podeEscrever: st.podeEscrever, acesso: st.acesso, versao: st.versao };
      });
    }

    function ler() { return JSON.parse(JSON.stringify(st.boards)); }
    function features() { return st.features.slice(); }

    /* boards da interface → memória; só agenda gravação se a fatia mudou (mudar de board não grava) */
    function escrever(boards) {
      if (!st.aberto || !st.podeEscrever) return false;
      var limpas = limparBoards(JSON.parse(JSON.stringify(boards || [])));
      st.boards = limpas;
      if (assinatura(limpas) === st.gravado && !st.pendente) return true;
      st.pendente = true;
      st.erro = null;
      if (!st.conflito) { clearTimeout(timer); timer = setTimeout(function () { gravar(); }, atraso); }
      emitir();
      return true;
    }

    function gravar(versaoForcada) {
      clearTimeout(timer);
      if (st.emVoo) { st.repetir = true; return st.emVoo; }
      if (!st.pendente || !st.podeEscrever || (st.conflito && versaoForcada == null)) return Promise.resolve(estado());
      var versao = versaoForcada != null ? versaoForcada : st.versao;
      var fatia = fatiaDe(st.boards);
      var assin = JSON.stringify(fatia.boards);
      st.pendente = false;
      st.conflito = null;
      st.emVoo = supa.gravarFatia(projecto, 'taskboards', fatia, versao).then(function (r) {
        st.emVoo = null;
        if (r && r.ok) {
          st.versao = Number(r.versao) || versao + 1;
          st.por = eu(); st.em = new Date(agora()).toISOString();
          st.gravado = assin;
          st.erro = null;
          if (assinatura(st.boards) !== assin) st.pendente = true;   // mudou durante o voo
        } else if (r && r.conflito) {
          st.pendente = true;
          marcarConflito(r);
        } else {
          st.pendente = true;
          st.erro = 'unexpected server response';
        }
      }, function (e) {
        st.emVoo = null;
        st.pendente = true;
        st.erro = e && e.message ? e.message : 'network error';
      }).then(function () {
        emitir();
        st.repetir = false;
        if (st.pendente && !st.conflito && !st.erro) return gravar();   // o que mudou durante o voo
        return estado();
      });
      emitir();
      return st.emVoo;
    }

    function usarDeles() {
      var c = st.conflito;
      if (!c) return ler();
      clearTimeout(timer);
      adoptar({ dados: c.dados, versao: c.versao, por: c.por, em: c.em });
      st.conflito = null; st.pendente = false; st.erro = null;
      emitir();
      return ler();
    }

    function gravarPorCima() {
      var c = st.conflito;
      if (!c) return gravar();
      return gravar(c.versao);
    }

    /* ao voltar ao separador: versão nova sem alterações locais → adoptar e avisar; com alterações por gravar →
       conflito (o humano escolhe). As features do roadmap entram sempre. */
    function reler() {
      if (!st.aberto || st.emVoo) return Promise.resolve(null);
      return supa.lerFatias(projecto).then(function (fatias) {
        var por = porApp(fatias);
        st.features = featuresDe(por.roadmaps && por.roadmaps.dados);
        var t = por.taskboards;
        if (t && Number(t.versao) !== st.versao) {
          if (st.pendente || st.emVoo) { marcarConflito(t); return { conflito: true }; }
          adoptar(t);
          return nomeDe(st.por).then(function (n) {
            ouvMudar.forEach(function (cb) { cb(ler(), { versao: st.versao, nome: n }); });
            emitir();
            return { versao: st.versao, nome: n };
          });
        }
        return null;
      }, function () { return null; });
    }

    return {
      nome: 'monco',
      abrir: abrir, ler: ler, escrever: escrever, features: features,
      aoMudar: function (cb) { ouvMudar.push(cb); },
      aoEstado: function (cb) { ouvEstado.push(cb); },
      estado: estado,
      gravarJa: function () { return gravar(); },
      usarDeles: usarDeles, gravarPorCima: gravarPorCima, reler: reler,
      porGravar: function () { return st.pendente || !!st.emVoo; }
    };
  }

  var api = {
    TIPOS_BOARD: TIPOS_BOARD, limparBoards: limparBoards, camposBoard: camposBoard, camposCard: camposCard,
    fatiaDe: fatiaDe, featuresDe: featuresDe, idNovo: idNovo, store: store
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else raiz.TBMonco = api;
})(this);
