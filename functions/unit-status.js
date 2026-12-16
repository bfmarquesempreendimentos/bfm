'use strict';

/**
 * Regra única de status de unidade (site, admin, Bia, reservas).
 * Override operacional (Firestore / reservas) prevalece sobre o catálogo estático.
 * Sem override, usa o status do catálogo (ex.: importação inicial amarelo/vermelho).
 */
function isCatalogStatusLocked(catalogStatus) {
  var st = String(catalogStatus || '').toLowerCase();
  return st === 'reservado' || st === 'assinado';
}

function resolveUnitStatus(catalogStatus, overrideStatus) {
  var cat = String(catalogStatus || 'disponivel').toLowerCase();
  if (overrideStatus != null && overrideStatus !== '') {
    var ov = String(overrideStatus).toLowerCase();
    // Override operacional prevalece, mas "disponivel" antigo não reabre
    // unidade já travada no catálogo (ex.: bloco para locação).
    if (ov === 'disponivel' && isCatalogStatusLocked(cat)) {
      return cat;
    }
    return ov;
  }
  return cat;
}

/** Unidade já fechada — não publicar valor de engenharia na vitrine. */
function isUnitSoldOrSigned(unitStatus) {
  var st = String(unitStatus || '').toLowerCase();
  return st === 'assinado' || st === 'vendido' || st === 'entregue';
}

/** Vitrine: disponível e reservado mostram engenharia vigente; assinado/vendido não. */
function shouldShowEngineeringOnVitrine(unitStatus) {
  return !isUnitSoldOrSigned(unitStatus);
}

module.exports = {
  isCatalogStatusLocked: isCatalogStatusLocked,
  resolveUnitStatus: resolveUnitStatus,
  isUnitSoldOrSigned: isUnitSoldOrSigned,
  shouldShowEngineeringOnVitrine: shouldShowEngineeringOnVitrine,
};
