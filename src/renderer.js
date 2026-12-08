const $ = id => document.getElementById(id);
let lastState = null;
let etaRemainingMs = 0;
let etaUpdatedAt = 0;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function formatPrice(value) {
  if (!Number.isFinite(Number(value))) return '—';
  return Number(value).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function formatDuration(ms) {
  const minutes = Math.ceil(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'menos de 1 min';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const remainingMinutes = minutes % 60;
  return [days && `${days} d`, hours && `${hours} h`, remainingMinutes && `${remainingMinutes} min`]
    .filter(Boolean).join(' ');
}

function updateEta() {
  const element = $('eta');
  if (!lastState?.imported || !lastState.total) {
    element.textContent = '';
    element.hidden = true;
    return;
  }
  element.hidden = false;
  if (lastState.completed >= lastState.total) {
    element.textContent = 'Precificação concluída.';
    return;
  }
  const elapsedWhileRunning = lastState.running ? Date.now() - etaUpdatedAt : 0;
  const remainingMs = Math.max(0, etaRemainingMs - elapsedWhileRunning);
  const duration = formatDuration(remainingMs);
  if (lastState.running) {
    const end = new Date(Date.now() + remainingMs).toLocaleString('pt-BR', {
      day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
    });
    const prefix = lastState.estimateSampleCount ? 'Previsão aproximada' : 'Estimativa inicial';
    element.textContent = `${prefix}: ~${duration} (por volta de ${end})`;
  } else {
    element.textContent = `Tempo estimado restante ao retomar: ~${duration}`;
  }
}

function render(state) {
  if (!state) return;
  lastState = state;
  etaRemainingMs = Number(state.estimatedRemainingMs) || 0;
  etaUpdatedAt = Date.now();
  const total = Number(state.total) || 0;
  const completed = Number(state.completed) || 0;
  $('count').textContent = `${completed.toLocaleString('pt-BR')} / ${total.toLocaleString('pt-BR')} acabamentos`;
  $('progressFill').style.width = `${total ? Math.min(100, completed / total * 100) : 0}%`;
  if (state.quantityMetadataReady) {
    $('collectionValue').textContent = formatPrice(state.collectionValueBrl || 0);
    $('collectionValueHelp').textContent = `${Number(state.pricedQuantity || 0).toLocaleString('pt-BR')} de ${Number(state.totalOwnedQuantity || 0).toLocaleString('pt-BR')} unidades com preço encontrado`;
  } else {
    $('collectionValue').textContent = '—';
    $('collectionValueHelp').textContent = 'Reimporte o mesmo backup para carregar as quantidades; os preços já salvos serão mantidos.';
  }
  $('backupName').textContent = state.backupName ? `Backup: ${state.backupName}` : 'Nenhum backup carregado';
  $('status').textContent = state.message || state.pauseReason || (state.needsReimport
    ? 'O índice de cartas mudou. Reimporte o mesmo backup para atualizar a fila.'
    : state.running ? 'Pesquisa em andamento…' : 'Pronto.');
  $('updatedAt').textContent = state.updatedAt ? `Salvo ${new Date(state.updatedAt).toLocaleString('pt-BR')}` : '';
  $('missingCount').textContent = state.missingCount ? `${state.missingCount} sem vínculo/acabamento` : '';
  $('browserState').textContent = state.pageUrl?.includes('ligapokemon.com.br') ? 'Liga aberta' : 'Conectando';
  $('import').disabled = state.running;
  $('start').disabled = state.running || !state.imported || state.needsReimport || !total;
  $('pause').disabled = !state.running;
  $('restart').disabled = $('start').disabled;
  $('export').disabled = state.running || completed === 0;
  updateEta();

  const rows = (state.results || []).slice(-80).reverse();
  $('results').innerHTML = rows.length ? rows.map(item => {
    const idSuffix = String(item.cardId || '').split('-').pop();
    const inferredNumber = /^[a-z]{0,4}\d[a-z0-9]*$/i.test(idSuffix) ? idSuffix : '';
    const cardNumber = item.number || inferredNumber;
    return `<tr>
    <td><strong>${escapeHtml(item.name)}</strong>${cardNumber ? ` <span class="muted">(#${escapeHtml(cardNumber)}${item.setTotal ? `/${escapeHtml(item.setTotal)}` : ''})</span>` : ''}<br><span class="muted">${escapeHtml(item.setName || item.cardId)}</span></td>
    <td>${escapeHtml(item.finish)}</td>
    <td>${item.status === 'found' ? formatPrice(item.priceBrl) : 'Sem anúncio'}</td>
    <td>${escapeHtml(item.seller || item.message || '—')}<br><span class="muted">${escapeHtml(item.language || '')} · ${escapeHtml(item.condition || '')}${item.priceSource === 'ocr' ? (item.ocr?.consensus ? ' · OCR concordante' : ' · OCR') : ''}</span></td>
  </tr>`;
  }).join('') : '<tr><td colspan="4" class="muted empty">Ainda não há resultados.</td></tr>';

  const unmatched = state.missingCards || [];
  $('unmatchedPanel').hidden = unmatched.length === 0;
  $('unmatchedCount').textContent = unmatched.length ? `(${unmatched.length})` : '';
  $('unmatched').innerHTML = unmatched.slice(0, 500).map(item => `<li>${escapeHtml(item.name || item.cardId)} · ${escapeHtml(item.finish || '')} — ${escapeHtml(item.reason)}</li>`).join('');
}

function updateBrowserBounds() {
  const rect = $('browserSlot').getBoundingClientRect();
  window.pokecard.setBrowserBounds({ x: rect.left, y: rect.top, width: rect.width, height: rect.height });
}

window.pokecard.onProgress(render);
setInterval(updateEta, 1000);
window.addEventListener('resize', updateBrowserBounds);
new ResizeObserver(updateBrowserBounds).observe($('browserSlot'));

$('import').addEventListener('click', async () => {
  $('status').textContent = 'Abrindo o seletor de backup…';
  try {
    const state = await window.pokecard.importCollection();
    if (!state.canceled) render(state);
  } catch (error) { $('status').textContent = error.message || 'Não foi possível ler o backup.'; }
});
$('start').addEventListener('click', async () => {
  try { render(await window.pokecard.start()); }
  catch (error) { $('status').textContent = error.message || 'Não foi possível iniciar.'; }
});
$('pause').addEventListener('click', async () => {
  try { render(await window.pokecard.pause()); $('status').textContent = 'A pausa será aplicada ao concluir a leitura atual.'; }
  catch (error) { $('status').textContent = error.message || 'Não foi possível pausar.'; }
});
$('export').addEventListener('click', async () => {
  try {
    const result = await window.pokecard.exportResults();
    if (!result.canceled) $('status').textContent = `Resultados salvos em ${result.filePath}`;
  } catch (error) { $('status').textContent = error.message || 'Não foi possível exportar.'; }
});
$('openLiga').addEventListener('click', async () => {
  try { await window.pokecard.openLigaHome(); $('browserState').textContent = 'Liga aberta'; }
  catch (error) { $('status').textContent = error.message || 'Não consegui abrir a Liga.'; }
});

window.pokecard.status().then(render).catch(() => {});
requestAnimationFrame(() => setTimeout(updateBrowserBounds, 250));

$('restart').addEventListener('click', async () => {
  try { render(await window.pokecard.restart()); }
  catch (error) { $('status').textContent = error.message || 'Não foi possível recomeçar.'; }
});
