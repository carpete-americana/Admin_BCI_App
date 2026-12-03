'use strict';

/**
 * Lê a verificação (KYC) da conta sem abrir o formulário: entra, bloqueia o host do formulário e lê só o src do iframe
 * ou um ecrã conhecido. O link nunca vai a progresso nem a motivos; só sai no resultado ou em entregarLink, que a API cifra.
 * Ao vivo (o dono pediu-a): entrega o link, fica com a janela aberta até o dono terminar, espera 30 s e lê outra vez.
 */

const C = require('./vendor/casinos.js');
const { entrar, seguro, falhada, verificar } = require('./sessaoCasino');

// Repetido do lerVerificacao: o resultado da página não se aceita sem voltar a validar.
const LINK_RE = /^https:\/\/forms\.kycaid\.com\/[A-Za-z0-9]{20,64}$/;
// 40 voltas de 250 ms: até 10 s pelo iframe ou por um ecrã.
const LIMITE_LEITURA = 40;
// Depois de o dono terminar dá-se mais tempo: «sem formulário» só vale no fim, quando o iframe já teria aparecido.
const LIMITE_CONFIRMACAO = 60;
// O site da LeBull leva uns segundos a receber o resultado da KYCAID.
const ESPERA_DEPOIS_DO_DONO_MS = 30 * 1000;
const ESTADOS = ['precisa', 'feita', 'em-analise', 'recusada'];
const PARADO = 'Mandaram parar (um admin ou o consentimento retirado): parou antes de ler a verificação';

/** Lê a página aberta até um estado. semFormulario só se a última leitura o disse (a página pode desenhar o iframe tarde). */
async function ler(driver, cfg, voltas) {
  let ultima = null;
  for (let i = 0; i < voltas; i++) {
    const r = await seguro(() => driver.naPagina('lerVerificacao', cfg), null);
    ultima = r;
    const expirado = r?.expirado === true ? { expirado: true } : {};
    if (r?.estado === 'precisa' && typeof r.link === 'string' && LINK_RE.test(r.link)) return { verificacao: 'precisa', link: r.link, ...expirado };
    if (r?.estado && r.estado !== 'precisa' && ESTADOS.includes(r.estado)) {
      return { verificacao: r.estado, ...expirado, motivo: typeof r.motivo === 'string' ? r.motivo.slice(0, 160) : null };
    }
    await driver.esperar(250);
  }
  return { verificacao: null, semFormulario: ultima?.semFormulario === true };
}

/**
 * aoVivo: { entregarLink(link) → bool, esperarDono() → 'terminou' | 'tempo' | 'parar' } quando o dono está à espera.
 */
async function verificarConta(driver, { casino, fluxo, credencial, deveParar, pedirCodigo, aoVivo = null }, aoPasso) {
  const cfg = C.CASINOS[casino]?.verificacao;
  if (!cfg) return falhada('casino', 'Este casino não tem leitura da verificação');
  // Sem bloqueio o formulário carregava na janela e o link contava como aberto: uma app antiga nem navega.
  if (typeof driver?.bloquear !== 'function') return verificar('verificacao', 'Esta versão da app não consegue bloquear o formulário da verificação');
  const passo = async (nome) => { await seguro(() => aoPasso?.(nome), null); };
  const parado = () => { try { return deveParar?.() === true; } catch (e) { return false; } };

  try {
    if (parado()) return falhada('parado', PARADO);
    // Antes de qualquer navegação: um redirecionamento depois do login também não pode abrir o formulário.
    try { await driver.bloquear(cfg.bloquear); } catch (e) { return falhada('bloqueio', 'Não foi possível bloquear o formulário da verificação'); }

    await passo('a-entrar');
    const semEntrar = await entrar(driver, casino, fluxo, credencial, { pedirCodigo });
    if (semEntrar) return semEntrar;

    if (parado()) return falhada('parado', PARADO);
    await passo('a-abrir');
    await driver.navegar(cfg.url);
    const lida = await ler(driver, cfg, LIMITE_LEITURA);
    if (!lida.verificacao) return verificar('verificacao', 'Ecrã da verificação não reconhecido');
    if (lida.verificacao !== 'precisa' || !aoVivo) {
      const { semFormulario, ...r } = lida;
      return { estado: 'ensaio', ...r, motivo: r.motivo || 'Verificação lida' };
    }

    // Ao vivo: o link vai para o dono e esta janela (a sessão que o leu) fica aberta até ele acabar.
    if (!(await seguro(() => aoVivo.entregarLink(lida.link), false))) return falhada('link', 'Não foi possível entregar o link ao dono da conta');
    const fim = await seguro(() => aoVivo.esperarDono(), 'tempo');
    if (fim === 'parar' || parado()) return falhada('parado', PARADO);
    if (fim === 'terminou') await driver.esperar(ESPERA_DEPOIS_DO_DONO_MS);
    if (parado()) return falhada('parado', PARADO);

    await passo('a-confirmar');
    await driver.navegar(cfg.url);
    const depois = await ler(driver, cfg, LIMITE_CONFIRMACAO);
    if (depois.verificacao === 'precisa') {
      const motivo = fim === 'terminou' ? 'O formulário continua na página: a LeBull não recebeu a verificação' : 'O dono não terminou a tempo';
      return { estado: 'ensaio', verificacao: 'precisa', link: depois.link, ...(depois.expirado ? { expirado: true } : {}), motivo };
    }
    if (depois.verificacao) {
      const { semFormulario, ...r } = depois;
      return { estado: 'ensaio', ...r, motivo: r.motivo || 'Verificação lida' };
    }
    // A página só mostra o iframe enquanto a conta não tem estado de KYC: sem ele, depois do dono, foi recebida.
    if (depois.semFormulario) return { estado: 'ensaio', verificacao: 'em-analise', motivo: 'O formulário saiu da página depois de o dono terminar' };
    return verificar('verificacao', 'Ecrã da verificação não reconhecido depois de o dono terminar');
  } catch (e) {
    return falhada('erro', 'Erro inesperado ao ler a verificação');
  }
}

module.exports = { verificarConta, ESPERA_DEPOIS_DO_DONO_MS };
