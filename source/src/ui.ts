// Help text stays out of the way: every <p class="note"> becomes a small "?" that opens it.
export function installTips(root: HTMLElement) {
  const fix = () => {
    root.querySelectorAll<HTMLElement>('.note:not([data-tip])').forEach((note) => {
      note.dataset.tip = '1';
      note.hidden = true;
      note.classList.add('tip-text');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'qtip';
      btn.textContent = '?';
      btn.title = 'Help';
      btn.setAttribute('aria-label', 'Show help');
      btn.onclick = (e) => { e.stopPropagation(); note.hidden = !note.hidden; btn.classList.toggle('on', !note.hidden); };
      const prev = note.previousElementSibling as HTMLElement | null;
      if (prev && /^H[1-4]$/.test(prev.tagName) && !prev.querySelector('.qtip')) prev.append(btn);
      else note.before(btn);
    });
  };
  fix();
  new MutationObserver(fix).observe(root, { childList: true, subtree: true });
}
