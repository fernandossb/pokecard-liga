(() => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const norm = value => String(value || '').replace(/\s+/g, ' ').trim();
  const clean = value => norm(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const visible = element => {
    if (!element) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
  };
  const parsePrice = text => {
    const values = [...String(text || '').replace(/[Oo]/g, '0').matchAll(/(?:R\s*\$\s*)?((?:\d{1,3}(?:\.\d{3})+|\d+)[,.]\d{2})/gi)];
    if (!values.length) return null;
    // The Liga listing is ordered by price; keep the first amount in this row.
    // Prices normally use the Brazilian decimal comma, but visual text can
    // also arrive with a dot (e.g. "1.70"). Treat dots as thousands only
    // when a comma is present as the decimal separator.
    const raw = values[0][1];
    const normalized = raw.includes(',')
      ? raw.replaceAll('.', '').replace(',', '.')
      : raw;
    const number = Number(normalized);
    return Number.isFinite(number) && number >= 0.01 && number <= 1_000_000 ? number : null;
  };
  const normalizeLanguage = row => {
    const labels = [...row.querySelectorAll('img,[aria-label],[title]')].map(el => [
      el.alt, el.title, el.getAttribute('aria-label'), el.getAttribute('src'), el.getAttribute('data-src'),
    ].join(' ')).join(' ').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if (/portugues.{0,20}ingles|ingles.{0,20}portugues|pt.?en|pten/.test(labels)) return 'PTEN';
    if (/japones|nihongo|\/ja\//.test(labels)) return 'JP';
    if (/ingles|english|\/en\//.test(labels)) return 'EN';
    if (/portugues|brazil|brasil|\/pt\//.test(labels)) return 'PT';
    return '';
  };
  const normalizeExtras = row => {
    const parts = [...row.querySelectorAll('span,small,label,[class*="extra"],[class*="foil"],[class*="finish"],[class*="acab"]')]
      .filter(el => !el.closest('button,a[role="button"],.btn'))
      .map(el => norm(el.textContent))
      .filter(value => value && !/^comprar$/i.test(value) && !/^(NM|SP|MP|HP|M|D)$/i.test(value));
    const attributes = [...row.querySelectorAll('img,[aria-label],[title]')]
      .map(el => [el.alt, el.title, el.getAttribute('aria-label'), el.getAttribute('src'), el.getAttribute('data-src')].filter(Boolean).join(' '));
    return [...parts, ...attributes].join(' ');
  };
  const normalizeFinishText = value => {
    let tokens = clean(value).replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean)
      .filter(token => !['comprar', 'nm', 'sp', 'mp', 'hp', 'm', 'd'].includes(token));
    for (let size = 1; size <= Math.floor(tokens.length / 2); size += 1) {
      if (tokens.length % size === 0 && tokens.every((token, index) => token === tokens[index % size])) {
        tokens = tokens.slice(0, size);
        break;
      }
    }
    return tokens.join(' ');
  };
  const enumForRow = (row, extras, availableEnums, requestedFinish) => {
    const available = new Set(availableEnums.map(item => String(item?.value || '')));
    const rowLabels = [...row.querySelectorAll('[class*="foil"],[class*="holo"],img,[aria-label],[title]')]
      .map(el => [el.className, el.alt, el.title, el.getAttribute('aria-label'), el.getAttribute('src'), el.getAttribute('data-src')].join(' ')).join(' ');
    const description = normalizeFinishText(`${extras || ''} ${rowLabels}`);
    const specialEnums = [...available].filter(value => /-holofoil$/.test(value)
      && !['holofoil', 'reverse-holofoil', '1st-edition-holofoil'].includes(value)).sort((a, b) => b.length - a.length);
    for (const value of specialEnums) {
      const slug = value.replace(/-reverse-holofoil$|-holofoil$/, '').replace(/-/g, ' ');
      if (slug && description.includes(slug)) return value;
    }
    if (/reverse|reversa|reverso/.test(description)) {
      if (available.has('reverse-holofoil')) return 'reverse-holofoil';
      if (available.has('reverse')) return 'reverse';
      return null;
    }
    if (/1st edition|first edition|primeira edicao/.test(description)) {
      if (available.has('1st-edition-holofoil')) return '1st-edition-holofoil';
      if (available.has('firstEdition')) return 'firstEdition';
      return null;
    }
    if (/poke ?ball/.test(description) && available.has('pokeball-holofoil')) return 'pokeball-holofoil';
    if (/master ?ball/.test(description) && available.has('masterball-holofoil')) return 'masterball-holofoil';
    if (/cosmos/.test(description) && available.has('cosmos-holofoil')) return 'cosmos-holofoil';
    if (/cracked ice/.test(description) && available.has('cracked-ice-holofoil')) return 'cracked-ice-holofoil';
    const foil = /foil|holo|brilh/i.test(description) || /foil|holo/i.test(rowLabels);
    if (!foil) return available.has('normal') ? 'normal' : null;
    if (/(etched|cosmos|cracked|galaxy|radiant|texture|poke ?ball|master ?ball)/.test(description)) return null;
    // Some TCGdex records expose both legacy `holo` and canonical `holofoil`
    // enums for the same marketplace finish. Match the task's enum so the
    // requested holo variant is not silently discarded as a different finish.
    if (requestedFinish === 'holo' && available.has('holo')) return 'holo';
    if (requestedFinish === 'holofoil' && available.has('holofoil')) return 'holofoil';
    if (available.has('holofoil')) return 'holofoil';
    if (available.has('holo')) return 'holo';
    return null;
  };
  const getPriceRect = row => {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      // Liga can render the currency and amount as one text node ("R$ 1,70")
      // or as separate nodes. Anchor the crop to either representation.
      if (!/(?:R\s*\$\s*\d|\d+[,.]\d{2})/i.test(node.nodeValue || '')
        || !visible(node.parentElement) || isStruckPrice(node, row)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const x = Math.max(0, rect.left - 8);
        const y = Math.max(0, rect.top - 8);
        return { x, y, width: Math.min(innerWidth - x, Math.max(80, Math.ceil(rect.right - x + 12))), height: Math.min(innerHeight - y, Math.max(44, Math.ceil(rect.bottom - y + 12))), viewportWidth: innerWidth };
      }
    }
    // The narrow marketplace layout stacks the price beneath the shop.
    // Scan that column first, then check the wide layout used on larger screens.
    const rect = row.getBoundingClientRect();
    const crop = (left, top, right, bottom) => {
      const x = Math.max(0, left);
      const y = Math.max(0, top);
      const width = Math.min(innerWidth, right) - x;
      const height = Math.min(innerHeight, bottom) - y;
      return width > 0 && height > 0 ? { x, y, width, height, viewportWidth: innerWidth } : null;
    };
    const priceElement = [...row.querySelectorAll('[class*="price" i],[class*="preco" i],canvas')]
      .find(el => visible(el) && !el.closest('del,s,strike') &&
        el.getBoundingClientRect().width <= 160 && el.getBoundingClientRect().height <= 65);
    const price = priceElement?.getBoundingClientRect();
    return [
      price && crop(price.left - 4, price.top - 4, price.right + 4, price.bottom + 4),
      crop(rect.left, rect.top + rect.height * 0.58, rect.left + Math.min(150, rect.width * 0.38), rect.bottom),
      crop(rect.left + rect.width * 0.38, rect.top, rect.left + rect.width * 0.61, rect.bottom),
    ].filter(Boolean);
  };
  const isStruckPrice = (node, row) => {
    for (let element = node.parentElement; element && element !== row; element = element.parentElement) {
      if (['DEL', 'S', 'STRIKE'].includes(element.tagName)) return true;
      if (getComputedStyle(element).textDecorationLine.split(/\s+/).includes('line-through')) return true;
    }
    return false;
  };
  const getCurrentPriceText = row => {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!/(?:R\s*\$\s*\d|\d+[,.]\d{2})/i.test(node.nodeValue || '')
        || !visible(node.parentElement) || isStruckPrice(node, row)) continue;
      return node.nodeValue;
    }
    return '';
  };
  const getSeller = row => {
    const link = [...row.querySelectorAll('a[href]')].find(anchor => anchor.querySelector('img')) || row.querySelector('a[href]');
    const image = link?.querySelector('img');
    const seller = norm([link?.getAttribute('aria-label'), link?.title, image?.alt, image?.title, link?.innerText]
      .find(value => norm(value)));
    let sellerId = '';
    try {
      const url = new URL(link?.href || '');
      if (url.hostname === location.hostname) sellerId = url.searchParams.get('id') || url.pathname + url.search;
    } catch {}
    const listingId = row.id.match(/^mpline_1_(.+)$/)?.[1] || '';
    return { seller: seller || (sellerId ? `Loja ${sellerId}` : 'Loja sem identificação'), sellerId: sellerId || `listing:${listingId}`, listingId };
  };
  const isChallenge = () => /cloudflare|captcha|just a moment|checking your browser|verify you are human|verifique.{0,30}humano|access denied|acesso negado|too many requests|muitas requisicoes|rate limit|429|request blocked|acesso temporariamente bloqueado/
    .test(clean(`${document.title} ${document.body?.innerText?.slice(0, 1800) || ''}`));

  window.__pokecardScanCard = async ({ cardId, finish, availableEnums }) => {
    if (isChallenge()) return { ready: false, reason: 'challenge_or_interstitial' };
    const container = document.querySelector('.container-buy-mkp') || document.querySelector('#container-buy-mkp');
    if (!container) {
      if (/nenhum anuncio|nao ha anuncios|sem anuncios/.test(clean(document.body?.innerText || ''))) {
        return { ready: true, candidate: null, reason: 'no-offers' };
      }
      return { ready: false, reason: 'marketplace_container_missing' };
    }

    for (let batch = 0; batch < 30; batch += 1) {
      if (isChallenge()) return { ready: false, reason: 'challenge_or_interstitial' };
      const rows = [...container.querySelectorAll('[id^="mpline_1_"]')].filter(visible);
      for (const row of rows) {
        const text = norm(row.innerText);
        const conditionValues = new Set(['NM', 'SP', 'MP', 'HP', 'M', 'D']);
        const condition = [...row.querySelectorAll('span,small,label,b,strong,[class*="condition"],[class*="estado"],[class*="qualidade"]')]
          .map(element => norm(element.textContent).toUpperCase())
          .find(value => conditionValues.has(value))
          || text.match(/(?:^|\s)(NM|SP|MP|HP|M|D)(?:\s|$)/i)?.[1]?.toUpperCase()
          || '';
        if (condition !== 'NM' || normalizeLanguage(row) !== 'PT') continue;
        const extras = normalizeExtras(row);
        const rowFinish = enumForRow(row, extras, availableEnums || [], finish);
        if (rowFinish !== finish) continue;
        row.scrollIntoView({ block: 'center', behavior: 'instant' });
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const priceBrl = parsePrice(getCurrentPriceText(row));
        const seller = getSeller(row);
        const inlinePrice = [...row.querySelectorAll('img,[aria-label],[title]')]
          .map(el => [el.alt, el.title, el.getAttribute('aria-label')].join(' ')).join(' ');
        const value = priceBrl ?? parsePrice(inlinePrice);
        return {
          ready: true,
          candidate: {
            cardId,
            finish: rowFinish,
            condition,
            language: 'PT',
            priceBrl: value,
            needsOcr: value == null,
            priceRect: value == null ? getPriceRect(row) : null,
            seller: seller.seller,
            sellerId: seller.sellerId,
            listingId: seller.listingId,
            url: location.href,
            displayText: text.slice(0, 220),
          },
          rowsRead: rows.length,
          batchesRead: batch + 1,
          ordering: 'first-matching-row',
        };
      }

      const more = [...document.querySelectorAll('.card-load-more-button,button,a,[role="button"],[onclick]')]
        .find(element => visible(element) && norm(element.textContent).toLocaleLowerCase('pt-BR') === 'mostrar mais');
      if (!more) return { ready: true, candidate: null, rowsRead: rows.length, reason: 'no-matching-offer' };
      const before = rows.length;
      more.scrollIntoView({ block: 'center', behavior: 'instant' });
      await sleep(100);
      more.click();
      let grew = false;
      for (let attempt = 0; attempt < 36; attempt += 1) {
        await sleep(250);
        if (container.querySelectorAll('[id^="mpline_1_"]').length > before) { grew = true; break; }
        if (isChallenge()) return { ready: false, reason: 'challenge_or_interstitial' };
      }
      if (!grew) return { ready: true, candidate: null, rowsRead: before, reason: 'no-matching-offer' };
    }
    return { ready: true, candidate: null, reason: 'listing-limit-reached' };
  };
})();
