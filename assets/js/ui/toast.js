let _toastTimer = null;
export function toast(message, duration = 3200) {
  const old = document.querySelector('.toast');
  if (old) old.remove();
  clearTimeout(_toastTimer);
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  document.body.appendChild(el);
  // Animate in
  requestAnimationFrame(() => el.classList.add('toast--visible'));
  _toastTimer = setTimeout(() => {
    el.classList.remove('toast--visible');
    setTimeout(() => el.remove(), 300);
  }, duration);
}
