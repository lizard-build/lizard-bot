// The waves behind the hero of the homepage, /ci and /apps: React Bits GradientWaves in its Aurora preset
// (reactbits.dev/tools/background-studio?bg=gradient-waves&preset=aurora). After changing the look, make the loop
// and its first frame again: scripts/hero-waves-loop.c and scripts/render-hero-waves-poster.mjs.
export const LOOK = {
  horizonColor: '#064E3B',
  waveColor: '#34D399',
  crestColor: '#D1FAE5',
  speed: 0.35,
  amplitude: 2.6,
  waveScale: 0.7,
  swell: 38,
  turbulence: 24,
  fogDepth: 12,
  lightAngle: 170,
  start: 7 // the loop's first frame
};

// A 24-second loop of the same waves, over its own first frame. A phone decodes video apart from the GPU work of the
// page, so scrolling stays smooth. Reduced motion, data saving and a refused autoplay keep the first frame.
// Computers pass `levelControl`: there the CPU may have to draw every frame of the film, so where the page starts to
// stutter, the film stops on the frame it shows.
function showLoop(box, levelControl) {
  const shape = box.clientWidth < box.clientHeight ? 'tall' : 'wide';
  const add = (tag, props) => {
    const layer = Object.assign(document.createElement(tag), props);
    layer.className = 'gradient-waves-canvas';
    box.append(layer);
    return layer;
  };
  box.classList.add('is-loop');
  const picture = add('img', { alt: '', src: `/pwa/landing/assets/hero-waves-${shape}.webp` });
  const shown = picture.decode().catch(() => {}).then(() => picture.classList.add('is-on'));
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || navigator.connection?.saveData) return shown;
  const start = () => {
    const film = add('video', { muted: true, loop: true, playsInline: true, src: `/pwa/landing/assets/hero-waves-${shape}.mp4` });
    film.addEventListener('playing', () => film.classList.add('is-on'), { once: true });
    const inView = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) film.play().catch(() => {}); // iPhones in Low Power Mode refuse
      else film.pause();
    });
    inView.observe(box);
    if (!levelControl) return;
    let watching = false;
    film.addEventListener('playing', () => { // comes again on every turn of the loop
      if (watching) return;
      watching = true;
      const pace = levelControl(Infinity, { first: 0, last: 0 });
      let last = 0;
      const step = now => {
        if (film.paused) { watching = false; return; }
        if (last) pace.gap(now - last);
        last = now;
        if (!pace.stopped) return requestAnimationFrame(step);
        inView.disconnect();
        film.pause();
      };
      requestAnimationFrame(step);
    });
  };
  if (document.readyState === 'complete') start();
  else addEventListener('load', start, { once: true });
  return shown;
}

export async function initHeroWaves(box) {
  if (!box) return;
  // Touch and reduced-motion visitors never load the shader.
  if (matchMedia('(prefers-reduced-motion: reduce), (hover: none) and (pointer: coarse)').matches) {
    showLoop(box);
    return;
  }
  const { initGradientWaves, levelControl } = await import('./gradient-waves.js?v=frozen1');
  initGradientWaves(box, {
    ...LOOK,
    showPoster: () => showLoop(box, levelControl),
    whenSlow: removeCanvas => showLoop(box, levelControl).then(() => setTimeout(removeCanvas, 600)) // once the picture has faded in over it
  });
}
