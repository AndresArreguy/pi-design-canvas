/**
 * pi-design — annotation overlay, injected into every variant iframe.
 *
 * Plain browser script (no imports, no build step). The server injects it into
 * the variant HTML and replaces the selector placeholder below with the source
 * of `selectorFor` from `lib/core.ts`, so the DOM path that names
 * a mark is the same function the unit tests cover.
 *
 * Talks to the board (its parent frame) with postMessage:
 *   out: dc:ready, dc:mark, dc:remove
 *   in:  dc:assigned {tempId, id}, dc:remove {id}, dc:mode {picking}
 */
(() => {
  if (window.parent === window) return;
  if (window.__piDesignOverlay) return;
  window.__piDesignOverlay = true;

  /** @type {(el: any) => string} */
  const selectorFor = /*__PI_DESIGN_SELECTOR__*/ null;

  const SENTIMENTS = [
    ['like', '👍', 'Me gusta'],
    ['dislike', '👎', 'No me gusta'],
    ['question', '❓', 'Duda'],
    ['note', '✎', 'Nota'],
  ];

  let picking = true;
  let card = null;
  let pending = null;
  let tempSeq = 0;

  // --- shadow host so the overlay never inherits or leaks artifact styles ---
  const host = document.createElement('div');
  host.setAttribute('data-pi-design', 'ui');
  host.style.cssText = 'position:absolute;top:0;left:0;width:0;height:0;z-index:2147483647';
  const root = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = `
    :host { all: initial }
    .box, .card, .pin, .tip { position: absolute; }
    .box { border: 2px solid #f5c84c; background: rgba(245,200,76,.10); border-radius: 4px; pointer-events: none; display: none;
           transition: left 90ms ease-out, top 90ms ease-out, width 90ms ease-out, height 90ms ease-out }
    .tip { background: #111; color: #f5c84c; border: 1px solid #3a3220; border-radius: 4px; padding: 2px 6px;
           font: 500 10.5px ui-monospace, SFMono-Regular, Menlo, monospace; pointer-events: none; display: none; white-space: nowrap }
    .pin { width: 22px; height: 22px; border-radius: 50%; background: #f5c84c; color: #111; display: flex;
           align-items: center; justify-content: center; font: 700 11px ui-monospace, monospace; cursor: pointer;
           box-shadow: 0 2px 8px rgba(0,0,0,.5); border: 1px solid #111;
           animation: pin-in 260ms cubic-bezier(0.34, 1.56, 0.64, 1) both; transition: transform 120ms ease }
    .pin:hover { transform: scale(1.14) }
    @keyframes pin-in { from { opacity: 0; transform: scale(0.4) } to { opacity: 1; transform: none } }
    @keyframes card-in { from { opacity: 0; transform: translateY(6px) scale(0.985) } to { opacity: 1; transform: none } }
    @media (prefers-reduced-motion: no-preference) {
      .card { animation: card-in 160ms cubic-bezier(0.22, 1, 0.36, 1) both }
    }
    @media (prefers-reduced-motion: reduce) {
      .box, .pin { transition: none }
      .pin { animation: none }
    }
    .pin.dislike { background: #ff7a6b }
    .pin.question { background: #7ab6ff }
    .card { display: none; width: 320px; background: #101010; border: 1px solid #2a2a2a; border-radius: 10px;
            box-shadow: 0 18px 60px rgba(0,0,0,.65); font: 13px/1.45 ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif;
            color: #ededed; padding: 12px }
    .card .sel { font: 500 10.5px ui-monospace, monospace; color: #8a8a8a; margin-bottom: 6px;
                 white-space: nowrap; overflow: hidden; text-overflow: ellipsis }
    .card .snip { color: #c9c9c9; margin-bottom: 10px; max-height: 54px; overflow: hidden }
    .card .sents { display: flex; gap: 6px; margin-bottom: 10px; flex-wrap: wrap }
    .card .sents button { background: #191919; border: 1px solid #2c2c2c; color: #c9c9c9; border-radius: 6px;
                          padding: 5px 9px; font: inherit; font-size: 12px; cursor: pointer }
    .card .sents button[aria-pressed="true"] { border-color: #f5c84c; color: #f5c84c; background: #1e1a0f }
    .card textarea { width: 100%; box-sizing: border-box; min-height: 64px; resize: vertical; background: #0a0a0a;
                     border: 1px solid #2c2c2c; border-radius: 6px; color: #ededed; font: inherit; padding: 8px;
                     outline: none }
    .card textarea:focus { border-color: #f5c84c }
    .card .row { display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px }
    .card button { border-radius: 6px; font: inherit; font-size: 12px; padding: 6px 12px; cursor: pointer }
    .card .cancel { background: none; border: 1px solid #2c2c2c; color: #8a8a8a }
    .card .save { background: #f5c84c; border: 1px solid #f5c84c; color: #111; font-weight: 600 }
    .card .hint { margin-top: 8px; font: 10px ui-monospace, monospace; color: #6f6f6f }
  `;

  const box = document.createElement('div');
  box.className = 'box';
  const tip = document.createElement('div');
  tip.className = 'tip';
  const cardEl = document.createElement('div');
  cardEl.className = 'card';
  root.append(style, box, tip, cardEl);

  const post = (msg) => window.parent.postMessage(msg, '*');

  const attach = () => {
    if (!document.body) return;
    document.body.appendChild(host);
    post({ type: 'dc:ready' });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attach, { once: true });
  else attach();

  const absoluteRect = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + window.scrollX, y: r.top + window.scrollY, w: r.width, h: r.height };
  };

  const drawBox = (el) => {
    const r = absoluteRect(el);
    box.style.display = 'block';
    box.style.left = r.x + 'px';
    box.style.top = r.y + 'px';
    box.style.width = r.w + 'px';
    box.style.height = r.h + 'px';
    tip.style.display = 'block';
    tip.textContent = selectorFor(el);
    tip.style.left = r.x + 'px';
    tip.style.top = Math.max(0, r.y - 20) + 'px';
  };

  const hideBox = () => {
    box.style.display = 'none';
    tip.style.display = 'none';
  };

  const closeCard = () => {
    card = null;
    pending = null;
    cardEl.style.display = 'none';
    cardEl.innerHTML = '';
  };

  const sentimentLabel = (value) => {
    const found = SENTIMENTS.find(([key]) => key === value);
    return found ? found[2] : 'Nota';
  };

  const openCard = (el, point) => {
    pending = { el, rect: absoluteRect(el), selector: selectorFor(el), snippet: snippetOf(el), sentiment: 'dislike' };
    cardEl.innerHTML = '';
    const sel = document.createElement('div');
    sel.className = 'sel';
    sel.textContent = pending.selector;
    const snip = document.createElement('div');
    snip.className = 'snip';
    snip.textContent = pending.snippet || '(sin texto)';
    const sents = document.createElement('div');
    sents.className = 'sents';
    for (const [key, glyph, label] of SENTIMENTS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = glyph + ' ' + label;
      button.setAttribute('aria-pressed', String(key === pending.sentiment));
      button.addEventListener('click', () => {
        pending.sentiment = key;
        for (const other of sents.children) other.setAttribute('aria-pressed', 'false');
        button.setAttribute('aria-pressed', 'true');
      });
      sents.append(button);
    }
    const textarea = document.createElement('textarea');
    textarea.placeholder = '¿Qué cambio acá?';
    const row = document.createElement('div');
    row.className = 'row';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cancel';
    cancel.textContent = 'Cancelar';
    cancel.addEventListener('click', () => {
      closeCard();
      post({ type: 'dc:cancel' });
    });
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'save';
    save.textContent = 'Guardar';
    save.addEventListener('click', () => commit(textarea.value));
    row.append(cancel, save);
    const hint = document.createElement('div');
    hint.className = 'hint';
    hint.textContent = 'Enter guarda · Esc cancela';
    cardEl.append(sel, snip, sents, textarea, row, hint);
    cardEl.style.display = 'block';
    const left = Math.min(point.x, window.innerWidth - 340);
    cardEl.style.left = Math.max(8, left) + 'px';
    cardEl.style.top = point.y + 'px';
    card = { textarea };
    textarea.focus();
  };

  const snippetOf = (el) => {
    const text = typeof el.textContent === 'string' ? el.textContent : '';
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length > 140 ? flat.slice(0, 139) + '…' : flat;
  };

  const addPin = (mark) => {
    const pin = document.createElement('div');
    pin.className = 'pin' + (mark.sentiment === 'like' ? '' : ' ' + mark.sentiment);
    pin.dataset.markId = String(mark.id ?? mark.tempId);
    pin.textContent = String(mark.id ?? '…');
    pin.title = (mark.comment || sentimentLabel(mark.sentiment)) + '\n' + mark.selector;
    pin.style.left = Math.max(0, mark.rect.x + mark.rect.w - 11) + 'px';
    pin.style.top = Math.max(0, mark.rect.y - 11) + 'px';
    pin.addEventListener('click', (event) => {
      event.stopPropagation();
      post({ type: 'dc:pin', id: pin.dataset.markId });
    });
    root.append(pin);
    return pin;
  };

  const commit = (comment) => {
    if (!pending) return;
    const tempId = 't' + ++tempSeq;
    const mark = {
      tempId,
      variant: '',
      selector: pending.selector,
      snippet: pending.snippet,
      sentiment: pending.sentiment,
      comment: String(comment || '').trim(),
      rect: pending.rect,
    };
    addPin(mark);
    post({ type: 'dc:mark', mark });
    closeCard();
  };

  // --- element picking -----------------------------------------------------
  const pickable = (node) => {
    if (!node || node.nodeType !== 1) return null;
    if (node === host || host.contains(node)) return null;
    return node;
  };

  document.addEventListener(
    'mouseover',
    (event) => {
      if (!picking || card) return;
      const target = pickable(event.target);
      if (target) drawBox(target);
    },
    true,
  );

  document.addEventListener(
    'mouseout',
    () => {
      if (!card) hideBox();
    },
    true,
  );

  document.addEventListener(
    'click',
    (event) => {
      if (!picking || card) return;
      const target = pickable(event.target);
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      const r = target.getBoundingClientRect();
      openCard(target, { x: r.left + window.scrollX, y: r.bottom + window.scrollY + 8 });
      hideBox();
    },
    true,
  );

  document.addEventListener('keydown', (event) => {
    if (!card) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeCard();
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      commit(card.textarea.value);
    }
  });

  window.addEventListener(
    'message',
    (event) => {
      const data = event.data || {};
      if (data.type === 'dc:mode') {
        picking = Boolean(data.picking);
        if (!picking) hideBox();
      }
      if (data.type === 'dc:assigned') {
        const pin = root.querySelector('.pin[data-mark-id="' + data.tempId + '"]');
        if (pin) {
          pin.dataset.markId = String(data.id);
          pin.textContent = String(data.id);
        }
      }
      if (data.type === 'dc:remove') {
        const pin = root.querySelector('.pin[data-mark-id="' + String(data.id) + '"]');
        if (pin) pin.remove();
      }
    },
    false,
  );
})();
