// The product page: the waves, the hero's loop, the month's price and the set-up to try.
import { initHeroWaves } from './hero-waves.js';

const K = window.BotKit;
const $ = (s, root = document) => root.querySelector(s);
const line = d => `<svg class="bk-line" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const MARKS = {
  ...K.MARKS,
  terminal: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="1.5" y="3" width="21" height="18" rx="4" fill="#17332a"/><rect x="2" y="3.5" width="20" height="17" rx="3.5" fill="none" stroke="#2c6b55"/><path d="m6.5 9 3 3-3 3M12 15.5h5" fill="none" stroke="#34d399" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  globe: line('<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.6 2.4 3.9 5.2 3.9 8.5s-1.3 6.1-3.9 8.5c-2.6-2.4-3.9-5.2-3.9-8.5S9.4 5.9 12 3.5Z"/>'),
  send: line('<path d="M12 19V5.5M6 11l6-6 6 6"/>'),
  folder: line('<path d="M3.5 6.500h6l2 2.500h9v10h-17Z"/>'),
  menu: line('<path d="M4 8h16M4 16h11"/>'),
  pen: line('<path d="m4.5 19.5 1-4.2L16.3 4.500a2.1 2.1 0 0 1 3 3L8.700 18.500ZM14.4 6.400l3 3"/>'),
};
for (const el of document.querySelectorAll('[data-mark]')) el.innerHTML = MARKS[el.dataset.mark];
for (const el of document.querySelectorAll('.lp-faq summary')) el.insertAdjacentHTML('beforeend', MARKS.down);

// Signed in here already: the buttons open the app. The app itself keeps this flag (real.js).
let signedIn = false;
try { signedIn = !!localStorage.getItem('lizardBot.signedIn'); } catch {}
if (signedIn) for (const a of document.querySelectorAll('[data-app]')) { if (a.classList.contains('lp-in')) a.hidden = true; else a.textContent = a.dataset.app; }
if (!/Macintosh/.test(navigator.userAgent) || navigator.maxTouchPoints > 1) { // the Mac app is no use here
  const a = $('[data-mac]');
  a.href = '#price';
  a.textContent = 'See the price';
}

initHeroWaves($('.lp-waves'));
fetch('https://lizard.build/api/public/stats').then(r => r.json()).then(({ developers }) => {
  if (!(developers > 0)) return;
  $('[data-developers]').textContent = developers.toLocaleString('en-US') + ' ';
  $('.lp-trust').hidden = false;
}).catch(() => {});

// ---- the hero's slabs -------------------------------------------------------------------------
// The two edges you see of a slab: its outline, w by h with corners of r, swept down and to the left by its thickness.
function side(w, h, r = 16, t = 14) {
  const k = +(r - r / Math.SQRT2).toFixed(2);
  return `M${t + k} ${k}L${k} ${k + t}A${r} ${r} 0 0 0 0 ${r + t}V${h - r + t}A${r} ${r} 0 0 0 ${r} ${h + t}H${w - r}A${r} ${r} 0 0 0 ${w - k} ${h - k + t}L${w + t - k} ${h - k}L${w + t - r} ${h - r}L${r + t} ${r}Z`;
}
for (const slab of document.querySelectorAll('[data-side]')) {
  const [w, h, r] = slab.dataset.side.split(',').map(Number);
  slab.style.width = w + 'px';
  slab.style.height = h + 'px';
  const edge = document.createElement('i');
  edge.className = 'lp-side';
  edge.style.clipPath = `path('${side(w, h, r)}')`;
  slab.prepend(edge);
}
// The page shows the finished task. Then the phone asks again, step by step, while the scene is in view.
const machine = $('.lp-machine');
const parts = [...machine.querySelectorAll('[data-at]')];
if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
  const at = n => { for (const p of parts) p.classList.toggle('is-out', p.dataset.at > n); };
  const beam = () => { machine.classList.remove('is-live'); void machine.offsetWidth; machine.classList.add('is-live'); };
  const PLAY = [[-1, 500], [0, 800, true], [1, 800], [2, 900], [3, 1000, true], [4, 12000]];
  let i = 0, timer = 0;
  const next = () => {
    const [step, ms, falls] = PLAY[i];
    i = (i + 1) % PLAY.length;
    at(step);
    if (falls) beam();
    timer = setTimeout(next, ms);
  };
  new IntersectionObserver(([e]) => {
    clearTimeout(timer);
    if (e.isIntersecting) timer = setTimeout(next, i ? 600 : 3500);
    else { at(4); i = 0; }
  }).observe(machine);
}

// ---- the month ----------------------------------------------------------------------------------
const month = { size: K.RECOMMENDED, hours: K.HOURS, idle: 30 };
const IDLE = [[15, '15 minutes'], [30, '30 minutes'], [60, '1 hour'], [120, '2 hours'], [0, 'Never']];
const slider = $('#lp-hours'), stops = $('.lp-stops');
const place = h => ((h - 1) / 23).toFixed(4);
$('.lp-sizes').innerHTML = K.ORDER.map(id => `<label><input type="radio" name="lp-size" value="${id}"${id === month.size ? ' checked' : ''}>${K.cubes(id)}<b>${K.SIZES[id].label}${id === K.RECOMMENDED ? '<em class="bk-chip">Recommended</em>' : ''}</b><span>${K.SIZES[id].cpus} vCPU, ${K.SIZES[id].memoryGb} GB</span><span class="fr-price"><span data-price="${id}"></span><small>a month</small></span></label>`).join('');
stops.innerHTML = [1, 4, 10, 16, 24].map(h => `<button type="button" data-h="${h}" style="--at:${place(h)}">${h} h</button>`).join('');
const idle = $('.lp-idle select');
idle.innerHTML = IDLE.map(([m, name]) => `<option value="${m}"${m === month.idle ? ' selected' : ''}>${name}</option>`).join('');

function drawMonth() {
  const { size, idle: sleep } = month, hours = sleep ? month.hours : 24;
  const m = K.month(size, hours), most = K.month(size, 24), pro = K.PRO_CENTS / 100, over = Math.max(0, m.total - pro);
  slider.value = hours;
  slider.disabled = !sleep;
  slider.style.setProperty('--at', place(hours));
  slider.setAttribute('aria-valuetext', `${hours} hours a day`);
  $('.lp-slide output').textContent = hours === 24 ? 'All day and night' : `${hours} hour${hours === 1 ? '' : 's'}`;
  for (const b of stops.children) b.setAttribute('aria-pressed', +b.dataset.h === hours);
  $('.lp-idle p span').textContent = sleep ? 'with nothing to do. Your next message wakes it.' : 'It stays awake day and night.';
  for (const el of document.querySelectorAll('[data-price]')) el.textContent = K.usd(K.month(el.dataset.price, hours).compute);
  $('.lp-sum strong').textContent = K.usd(pro + over);
  $('.lp-day').innerHTML = K.dayStrip(hours) + `<p class="fr-key"><span><i class="on"></i>Awake, ${hours} h a day</span>${hours < 24 ? `<span><i></i>Asleep, ${24 - hours} h. No charge for the computer</span>` : ''}</p>`;
  const row = (icon, name, sub, value) => `<div class="fr-row"><dt>${icon}${name}<small>${sub}</small></dt><dd>${value}</dd></div>`;
  $('.is-month dl').innerHTML = row(MARKS.card, 'Lizard Pro', `Includes ${K.dollars(K.PRO_CENTS)} of usage`, K.usd(pro))
    + `<div class="fr-in">${row(MARKS.chip, 'The computer', `${K.SIZES[size].label}, awake ${m.hours} h a month at $${K.SIZES[size].perHour} an hour`, K.usd(m.compute))}${row(MARKS.file, 'Your files', `About ${K.FILES_GB} GB at $${K.GB_MONTH}, kept while it sleeps`, K.usd(m.files))}</div>`
    + `<div class="fr-meter"><i style="width:${Math.min(100, m.total / pro * 100).toFixed(1)}%"></i></div><p class="fr-meter-say">${over ? `${K.usd(pro)} of this is included in Pro` : `All of it is included in Pro. ${K.usd(pro - m.total)} is left for other things on Lizard.`}</p>`
    + (over ? `<div class="fr-row"><dt>Above the included usage</dt><dd>${K.usd(over)}</dd></div>` : '');
  $('.lp-note').innerHTML = `<b>The most it can cost:</b> ${K.usd(Math.max(pro, most.total))} a month, if a ${K.SIZES[size].label} computer never slept. The AI’s own plan is not in these numbers: you pay its maker.`;
}
$('.is-setup').addEventListener('input', e => {
  if (e.target.name === 'lp-size') month.size = e.target.value;
  else if (e.target === slider) month.hours = +slider.value;
  else if (e.target === idle) month.idle = +idle.value;
  drawMonth();
});
stops.addEventListener('click', e => {
  const h = +e.target.dataset.h;
  if (!h) return;
  if (!month.idle) { month.idle = 30; idle.value = '30'; }
  month.hours = h;
  drawMonth();
});
drawMonth();

// Hours a day the Lizard Crew that builds Lizard Crew had work, plus the 30 minutes before it falls asleep:
// its chats' records, 10 to 25 December 2026.
const DAYS = [5.1, 10.6, 13.2, 3.1, 4.7, 10.4, 12.6, 10.9, 11.6, 6.4, 5.0, 11.9, 11.8, 11.8, 12.3, 13.6];
$('.lp-days').innerHTML = DAYS.map((h, i) => `<i style="--h:${h}" data-h="${h}" data-r="${Math.round(h)}" data-d="${i + 10}"></i>`).join('');

// ---- the set-up, to try ---------------------------------------------------------------------------
const WHO = [['new', 'New here', 'No Lizard account yet'], ['pro', 'On Lizard Pro', 'Sign in with Lizard'], ['enterprise', 'Enterprise', 'It goes on your invoice'], ['back', 'Coming back', 'From another phone or computer']];
const who = $('.lp-who');
let demo = null;
who.innerHTML = WHO.map(([id, name, sub]) => `<button type="button" role="radio" data-who="${id}" aria-checked="${id === 'new'}"><b>${name}</b>${sub}</button>`).join('');
const start = id => { if (demo) demo.again(id); else demo = window.BotFlow.mount($('#lp-app'), $('#fl-page'), id); };
who.addEventListener('click', e => {
  const b = e.target.closest('[data-who]');
  if (!b) return;
  for (const x of who.children) x.setAttribute('aria-checked', x === b);
  start(b.dataset.who);
});
new IntersectionObserver(([e], io) => { if (e.isIntersecting) { io.disconnect(); if (!demo) start('new'); } }, { rootMargin: '800px' }).observe(who);
