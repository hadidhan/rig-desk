// Help text stays out of the way: every <p class="note"> becomes a small "?" that opens it.
export function installTips(root: HTMLElement) {
  // one floating bubble for every "?": shows on hover (mouse) or tap (touch), never pushes the layout
  let pop = document.getElementById('tipPop') as HTMLElement | null;
  if (!pop) { pop = document.createElement('div'); pop.id = 'tipPop'; pop.hidden = true; document.body.append(pop); }
  const bubble = pop;
  let owner: HTMLElement | null = null;
  const hide = () => { bubble.hidden = true; owner?.classList.remove('on'); owner = null; };
  const show = (btn: HTMLElement, html: string) => {
    owner?.classList.remove('on');
    owner = btn; btn.classList.add('on');
    bubble.innerHTML = html; bubble.hidden = false;
    const r = btn.getBoundingClientRect();
    const w = Math.min(320, window.innerWidth - 16);
    bubble.style.width = `${w}px`;
    let x = r.left + r.width / 2 - w / 2;
    x = Math.max(8, Math.min(window.innerWidth - w - 8, x));
    bubble.style.left = `${x}px`;
    const bh = bubble.offsetHeight;
    const below = r.bottom + 8 + bh < window.innerHeight;
    bubble.style.top = `${below ? r.bottom + 8 : Math.max(8, r.top - 8 - bh)}px`;
  };
  document.addEventListener('pointerdown', (e) => { if (owner && !(e.target as HTMLElement).closest('.qtip, #tipPop')) hide(); }, true);
  window.addEventListener('scroll', hide, true);
  const fix = () => {
    root.querySelectorAll<HTMLElement>('.note:not([data-tip])').forEach((note) => {
      note.dataset.tip = '1';
      note.hidden = true;
      note.classList.add('tip-text');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'qtip';
      btn.textContent = '?';
      btn.setAttribute('aria-label', 'Help');
      btn.onpointerenter = (e) => { if (e.pointerType === 'mouse') show(btn, note.innerHTML); };
      btn.onpointerleave = (e) => { if (e.pointerType === 'mouse' && owner === btn) hide(); };
      btn.onclick = (e) => { e.stopPropagation(); e.preventDefault(); if (owner === btn && !bubble.hidden && (e as PointerEvent).pointerType !== 'mouse') hide(); else show(btn, note.innerHTML); };
      const prev = note.previousElementSibling as HTMLElement | null;
      if (prev && /^H[1-4]$/.test(prev.tagName) && !prev.querySelector('.qtip')) prev.append(btn);
      else note.before(btn);
    });
  };
  fix();
  new MutationObserver(fix).observe(root, { childList: true, subtree: true });
}
