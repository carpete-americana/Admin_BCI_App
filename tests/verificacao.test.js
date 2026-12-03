'use strict';

/** Ler a verificação (KYC) da conta sem abrir o formulário: bloqueio antes de navegar, estados, o link fora do progresso e o despacho no executor. */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { verificarConta } = require('../src/main/verificacao');
const { levantarDaConta } = require('../src/main/levantar');
const { criarExecutorReal } = require('../src/main/executorReal');
const { criarDriver, fixture } = require('./ajuda/paginaJsdom');
const vetor = require('./fixtures/entrega-vetor.json');

const LB_LOGIN = 'https://www.lebull.pt/#login';
const LB_KYC = 'https://www.lebull.pt/profile/kyc';
const LB_LEVANTAR = 'https://www.lebull.pt/profile/wallet/withdrawal';
const LINK = 'https://forms.kycaid.com/000000000000000000000000000000000000';
const CREDENCIAL = { username: 'joao', password: 'segredo-9X!' };

// Login da LeBull pelo modal; `kyc` é a fixture da página da verificação. `bloquear: false` faz de app antiga.
// `depois`: a fixture da página da verificação a partir da segunda visita (ao vivo, depois do dono).
function cenario({ kyc = 'lebull-kyc-precisa', depois = null, bloquear = true, falharBloqueio = false, preparar } = {}) {
  let dentro = false;
  let visitas = 0;
  const d = criarDriver({
    paginas: {
      [LB_LOGIN]: () => ({ fixture: dentro ? 'lebull-com-sessao' : 'lebull-login' }),
      [LB_KYC]: depois ? () => ({ fixture: visitas++ === 0 ? kyc : depois, preparar }) : { fixture: kyc, preparar },
      [LB_LEVANTAR]: { fixture: 'lebull-levantar-iban', caixa: fixture('lebull-levantar-iban'), caixaUrl: LB_LEVANTAR }
    },
    aoChamar: (nome, dr) => { if (nome === 'clicarEntrar' && !dentro) { dentro = true; dr.abrir(LB_LOGIN); } }
  });
  if (bloquear) {
    d.bloquear = async (hosts) => {
      d.chamadas.push({ nome: 'bloquear', args: [hosts] });
      if (falharBloqueio) throw new Error('bloquear rebentou');
    };
  }
  return d;
}
const pedido = (extra = {}) => ({ casino: 'lebull', fluxo: null, credencial: CREDENCIAL, ...extra });
const indice = (d, nome, arg) => d.chamadas.findIndex(c => c.nome === nome && (arg === undefined || c.args?.[0] === arg));

test('precisa: bloqueia forms.kycaid.com antes de abrir a página da verificação e devolve o link', async () => {
  const d = cenario();
  const r = await verificarConta(d, pedido());
  assert.deepEqual(r, { estado: 'ensaio', verificacao: 'precisa', link: LINK, motivo: 'Verificação lida' });
  const bloqueio = d.chamadas.find(c => c.nome === 'bloquear');
  assert.deepEqual(bloqueio.args, [['forms.kycaid.com']]);
  assert.ok(indice(d, 'bloquear') >= 0 && indice(d, 'bloquear') < indice(d, 'navegar', LB_KYC));
  // Antes de qualquer navegação: nem o login chega a correr sem o bloqueio.
  assert.ok(indice(d, 'bloquear') < indice(d, 'navegar'));
});

test('sem iframe nem ecrã conhecido: verificar, ao fim da espera de ~10 s', async () => {
  const d = cenario({ kyc: 'lebull-kyc-sem-iframe' });
  const r = await verificarConta(d, pedido());
  assert.deepEqual(r, { estado: 'verificar', fase: 'verificacao', motivo: 'Ecrã da verificação não reconhecido' });
  assert.equal(d.chamadas.filter(c => c.nome === 'lerVerificacao').length, 40);
});

test('iframe com outro endereço: verificar, nunca precisa', async () => {
  const d = cenario({ preparar: (w) => w.document.querySelector('iframe').setAttribute('src', 'https://evil.pt/x') });
  const r = await verificarConta(d, pedido());
  assert.equal(r.estado, 'verificar');
  assert.equal(r.link, undefined);
});

test('app sem driver.bloquear: verificar sem abrir o casino', async () => {
  const d = cenario({ bloquear: false });
  const r = await verificarConta(d, pedido());
  assert.equal(r.estado, 'verificar');
  assert.equal(r.fase, 'verificacao');
  assert.match(r.motivo, /bloquear/);
  assert.equal(indice(d, 'navegar'), -1);
});

test('bloqueio que rebenta: falhada sem navegar', async () => {
  const d = cenario({ falharBloqueio: true });
  const r = await verificarConta(d, pedido());
  assert.equal(r.estado, 'falhada');
  assert.equal(indice(d, 'navegar'), -1);
});

test('o link nunca vai no progresso', async () => {
  const passos = [];
  const r = await verificarConta(cenario(), pedido(), (...a) => passos.push(a));
  assert.equal(r.verificacao, 'precisa');
  assert.ok(passos.length > 0);
  assert.ok(!JSON.stringify(passos).includes('kycaid'));
});

test('deveParar: falhada «parado» antes de entrar', async () => {
  const d = cenario();
  const r = await verificarConta(d, pedido({ deveParar: () => true }));
  assert.deepEqual([r.estado, r.fase], ['falhada', 'parado']);
  assert.equal(indice(d, 'navegar'), -1);
});

test('casino sem verificação: falhada «casino»', async () => {
  const r = await verificarConta(cenario(), pedido({ casino: 'placard' }));
  assert.deepEqual([r.estado, r.fase], ['falhada', 'casino']);
});

test('levantamento com o aviso do IBAN: falhada «verificacao-pedida»', async () => {
  const d = cenario();
  const r = await levantarDaConta(d, { ...pedido(), parametros: { modo: 'igual', valor: 20, minimo: 10 }, ensaio: false });
  assert.deepEqual([r.estado, r.fase], ['falhada', 'verificacao-pedida']);
  assert.ok(!d.nomes().includes('prepararLevantamento'));
});

// ---------- executor ----------

function montarExecutor(motor) {
  const registo = [];
  const chamadas = { levantar: 0, verificar: 0 };
  const executar = criarExecutorReal({
    api: { post: async () => ({ status: 200, corpo: { result: { data: { ...vetor.entrega, username: 'joao', fluxo: null } } } }) },
    raiz: (id) => `/users/me/devices/${id}`,
    criarJanela: () => ({ driver: {}, fechar: () => {} }),
    levantar: async () => { chamadas.levantar++; return { estado: 'ensaio', saldo: 1, link: LINK }; },
    depositar: async () => ({ estado: 'falhada' }),
    verificar: async (driver, p, aoPasso) => { chamadas.verificar++; await aoPasso('a-entrar'); return motor(p); },
    sair: async () => null
  });
  const io = {
    iniciar: async () => {},
    progresso: async (p) => registo.push({ p }),
    concluir: async (estado, resultado) => registo.push({ estado, resultado })
  };
  const ctx = { deviceId: 'D1', privada: async () => vetor.privada };
  return { correr: (tarefa) => executar(tarefa, io, ctx), registo, chamadas };
}
const TAREFA = { tarefaId: vetor.tarefaId, casino: 'LeBull', tipo: 'levantar', parametros: { verificacao: true, ensaio: true } };

test('executor: parametros.verificacao chama verificar e não levantar, e o link chega ao concluir', async () => {
  const { correr, registo, chamadas } = montarExecutor(async () => ({ estado: 'ensaio', verificacao: 'precisa', link: LINK, motivo: 'Verificação lida' }));
  await correr(TAREFA);
  assert.deepEqual(chamadas, { levantar: 0, verificar: 1 });
  const fim = registo.find(x => x.estado);
  assert.equal(fim.estado, 'ensaio');
  assert.equal(fim.resultado.verificacao, 'precisa');
  assert.equal(fim.resultado.link, LINK);
  assert.equal(fim.resultado.saldo, undefined);
});

test('executor: verificação não reconhecida chega como verificar, com a fase', async () => {
  const { correr, registo } = montarExecutor(async () => ({ estado: 'verificar', fase: 'verificacao', motivo: 'Ecrã da verificação não reconhecido' }));
  await correr(TAREFA);
  const fim = registo.find(x => x.estado);
  assert.equal(fim.estado, 'verificar');
  assert.deepEqual([fim.resultado.fase, fim.resultado.motivo], ['verificacao', 'Ecrã da verificação não reconhecido']);
});

test('executor: um levantamento nunca deixa sair um link, mesmo que o motor o devolva', async () => {
  const { correr, registo, chamadas } = montarExecutor(async () => ({}));
  await correr({ ...TAREFA, parametros: { modo: 'igual', valor: 20 } });
  assert.deepEqual(chamadas, { levantar: 1, verificar: 0 });
  assert.equal(registo.find(x => x.estado).resultado.link, undefined);
});

// ---------- ao vivo ----------

/** O dono do outro lado: guarda o link entregue e responde ao esperarDono. */
function dono({ fim = 'terminou', entrega = true } = {}) {
  const d = { links: [], esperas: 0 };
  d.aoVivo = {
    entregarLink: async (link) => { d.links.push(link); return entrega; },
    esperarDono: async () => { d.esperas++; return fim; }
  };
  return d;
}

test('ao vivo: entrega o link, espera pelo dono, lê outra vez e sem formulário fica em análise', async () => {
  const d = cenario({ depois: 'lebull-kyc-sem-iframe' });
  const esperas = [];
  const esperar = d.esperar.bind(d);
  d.esperar = async (ms) => { esperas.push(ms); return esperar(ms); };
  const o = dono();
  const passos = [];
  const r = await verificarConta(d, pedido({ aoVivo: o.aoVivo }), (p) => passos.push(p));
  assert.deepEqual(r, { estado: 'ensaio', verificacao: 'em-analise', motivo: 'O formulário saiu da página depois de o dono terminar' });
  assert.deepEqual(o.links, [LINK]);
  assert.equal(o.esperas, 1);
  // A mesma janela volta à página: nenhum login novo pelo meio.
  assert.equal(d.chamadas.filter(c => c.nome === 'navegar' && c.args[0] === LB_KYC).length, 2);
  assert.equal(d.chamadas.filter(c => c.nome === 'clicarEntrar').length, 1);
  assert.ok(passos.includes('a-confirmar'));
  // Os 30 s para a LeBull receber o resultado da KYCAID.
  assert.ok(esperas.includes(30000));
  assert.ok(!JSON.stringify(passos).includes('kycaid'));
});

test('ao vivo: o formulário continua lá depois do dono → precisa, com o motivo', async () => {
  const r = await verificarConta(cenario({ depois: 'lebull-kyc-precisa' }), pedido({ aoVivo: dono().aoVivo }));
  assert.equal(r.verificacao, 'precisa');
  assert.match(r.motivo, /não recebeu/);
});

test('ao vivo: «Verificação completa» depois do dono → feita', async () => {
  const r = await verificarConta(cenario({ depois: 'lebull-kyc-feita' }), pedido({ aoVivo: dono().aoVivo }));
  assert.deepEqual([r.estado, r.verificacao], ['ensaio', 'feita']);
});

test('ao vivo: sem «Já terminei» a tempo lê na mesma, sem os 30 s', async () => {
  const d = cenario({ depois: 'lebull-kyc-precisa' });
  const esperas = [];
  d.esperar = async (ms) => { esperas.push(ms); };
  const r = await verificarConta(d, pedido({ aoVivo: dono({ fim: 'tempo' }).aoVivo }));
  assert.ok(!esperas.includes(30000));
  assert.equal(r.verificacao, 'precisa');
  assert.match(r.motivo, /não terminou a tempo/);
});

test('ao vivo: mandaram parar enquanto esperava → falhada parado, sem voltar à página', async () => {
  const d = cenario({ depois: 'lebull-kyc-sem-iframe' });
  const r = await verificarConta(d, pedido({ aoVivo: dono({ fim: 'parar' }).aoVivo }));
  assert.deepEqual([r.estado, r.fase], ['falhada', 'parado']);
  assert.equal(d.chamadas.filter(c => c.nome === 'navegar' && c.args[0] === LB_KYC).length, 1);
});

test('ao vivo: link não entregue → falhada, sem esperar pelo dono', async () => {
  const o = dono({ entrega: false });
  const r = await verificarConta(cenario(), pedido({ aoVivo: o.aoVivo }));
  assert.deepEqual([r.estado, r.fase], ['falhada', 'link']);
  assert.equal(o.esperas, 0);
});

test('ao vivo: conta que já não precisa acaba logo, sem entregar nada', async () => {
  const o = dono();
  const r = await verificarConta(cenario({ kyc: 'lebull-kyc-feita' }), pedido({ aoVivo: o.aoVivo }));
  assert.equal(r.verificacao, 'feita');
  assert.deepEqual(o.links, []);
});

test('executor ao vivo: o link vai por /verificacao/link e o PC pergunta por /verificacao/dono', async () => {
  const rotas = [];
  const executar = criarExecutorReal({
    api: {
      post: async (rota, corpo) => {
        rotas.push(['post', rota, corpo]);
        return rota.endsWith('/credenciais') ? { status: 200, corpo: { result: { data: { ...vetor.entrega, username: 'joao', fluxo: null } } } } : { status: 200, corpo: {} };
      },
      get: async (rota) => {
        rotas.push(['get', rota]);
        return { status: 200, corpo: { result: { data: { estado: rotas.filter(r => r[0] === 'get').length >= 2 ? 'terminou' : 'a-espera' } } } };
      }
    },
    raiz: (id) => `/users/me/devices/${id}`,
    criarJanela: () => ({ driver: {}, fechar: () => {} }),
    levantar: async () => ({ estado: 'falhada' }),
    depositar: async () => ({ estado: 'falhada' }),
    verificar: async (driver, p) => {
      assert.equal(await p.aoVivo.entregarLink(LINK), true);
      assert.equal(await p.aoVivo.esperarDono(), 'terminou');
      return { estado: 'ensaio', verificacao: 'em-analise', motivo: 'x' };
    },
    sair: async () => null
  });
  const fim = [];
  const io = { iniciar: async () => {}, progresso: async () => {}, concluir: async (e, r) => fim.push([e, r]), esperar: async () => {} };
  await executar({ ...TAREFA, parametros: { verificacao: true, ensaio: true, aoVivo: true } }, io, { deviceId: 'D1', privada: async () => vetor.privada });
  const base = `/users/me/devices/D1/tarefas/${vetor.tarefaId}`;
  assert.deepEqual(rotas.find(r => r[1] === `${base}/verificacao/link`), ['post', `${base}/verificacao/link`, { link: LINK }]);
  assert.equal(rotas.filter(r => r[1] === `${base}/verificacao/dono`).length, 2);
  assert.equal(fim[0][0], 'ensaio');
});

test('executor: sem aoVivo não há entregarLink', async () => {
  let visto;
  const { correr } = montarExecutor(async (p) => { visto = p.aoVivo; return { estado: 'ensaio', verificacao: 'feita' }; });
  await correr(TAREFA);
  assert.equal(visto, null);
});
