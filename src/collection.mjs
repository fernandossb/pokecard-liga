import { createHash } from 'node:crypto';

export const POKECARD_BACKUP_FORMAT = 'fichario-pokemon-br-plus-backup';

export function fingerprintBackup(text) {
  return createHash('sha256').update(text).digest('hex');
}

function ownedVariants(entry) {
  const variants = Array.isArray(entry?.variants) ? entry.variants : [];
  const owned = variants.filter(variant => Math.max(0, Math.trunc(Number(variant?.quantity) || 0)) > 0);
  if (variants.length) return owned;
  if (Math.max(0, Math.trunc(Number(entry?.quantity) || 0)) > 0) {
    return [{ quantity: entry.quantity, pricingVariant: 'normal', finish: 'normal' }];
  }
  return [];
}

function normalizeFinish(values, availableEnums) {
  for (const value of values) {
    const direct = availableEnums.find(item => item.value === String(value || '').trim());
    if (direct) return direct.value;
  }
  const aliases = new Map([
    ['normal', ['normal']], ['holo', ['holofoil', 'holo']], ['foil', ['holofoil', 'holo']],
    ['holographic', ['holofoil', 'holo']], ['reverse', ['reverse-holofoil', 'reverse']],
    ['reverse-holo', ['reverse-holofoil', 'reverse']], ['reverse-holofoil', ['reverse-holofoil', 'reverse']],
    ['reverso', ['reverse-holofoil', 'reverse']],
  ]);
  for (const value of values) {
    const text = String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/[_\s]+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-');
    for (const candidate of aliases.get(text) || [text]) {
      const found = availableEnums.find(item => item.value === candidate);
      if (found) return found.value;
    }
  }
  return null;
}

export function buildCollectionTasks(backup, queue) {
  if (!backup || backup.format !== POKECARD_BACKUP_FORMAT || !backup.state?.entries
    || typeof backup.state.entries !== 'object' || Array.isArray(backup.state.entries)) {
    throw new Error('Esse arquivo não parece ser um backup válido do POKECARD. Exporte o backup JSON em PB → Exportar backup.');
  }
  if (Number(backup.backupVersion) < 2) {
    throw new Error('Este executável precisa do backup POKECARD versão 2. Abra o app e exporte um backup novo.');
  }
  if (!Array.isArray(queue?.cards)) throw new Error('O índice interno da Liga está ausente ou inválido.');

  const ligaCards = new Map(queue.cards.map(card => [String(card.cardId), card]));
  const tasks = [];
  const missingCards = [];
  const seen = new Map();
  for (const [cardIdValue, entry] of Object.entries(backup.state.entries)) {
    const cardId = String(cardIdValue);
    const versions = ownedVariants(entry);
    if (!versions.length) continue;
    const ligaCard = ligaCards.get(cardId);
    if (!ligaCard) {
      missingCards.push({ cardId, name: String(entry?.name || cardId), reason: 'carta sem vínculo com uma impressão física da Liga' });
      continue;
    }
    const availableEnums = Array.isArray(ligaCard.availableEnums) ? ligaCard.availableEnums : [];
    for (const version of versions) {
      const requestedFinish = String(version?.pricingVariant || version?.finish || 'normal');
      const finish = normalizeFinish([version?.pricingVariant, version?.finish, 'normal'], availableEnums);
      const key = `${cardId}::${finish || requestedFinish}`;
      if (!finish) {
        if (!seen.has(key)) {
          seen.set(key, -1);
          missingCards.push({ cardId, name: ligaCard.name, finish: requestedFinish, reason: 'acabamento não disponível no índice da Liga' });
        }
        continue;
      }
      const quantity = Math.max(0, Math.trunc(Number(version?.quantity) || 0));
      if (seen.has(key)) {
        const existingIndex = seen.get(key);
        if (existingIndex >= 0) tasks[existingIndex].quantity += quantity;
        continue;
      }
      const taskId = `${cardId}::${finish}`;
      seen.set(key, tasks.length);
      tasks.push({
        taskId,
        cardId,
        name: ligaCard.name,
        setName: ligaCard.setName,
        number: ligaCard.number,
        setTotal: ligaCard.setTotal,
        finish,
        quantity,
        detailUrl: ligaCard.detailUrl,
        availableEnums,
      });
    }
  }
  return { tasks, missingCards };
}
