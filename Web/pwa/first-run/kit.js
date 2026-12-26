"use strict";
// What the product page (Web/pwa/landing) and the first run (first-run.js) share: the sizes, what a
// month costs, the pictures of a size and of a day, and the marks.
(function () {
  // Sizes, prices an hour and storage: https://lizard.build/pricing (cloud.js SIZES has the same).
  const SIZES = {
    small: { label: "Small", cpus: 2, memoryGb: 4, perHour: 0.0162 },
    medium: { label: "Medium", cpus: 4, memoryGb: 8, perHour: 0.0324 },
    large: { label: "Large", cpus: 8, memoryGb: 16, perHour: 0.0648 },
    big: { label: "Big", cpus: 16, memoryGb: 32, perHour: 0.1296 },
  };
  const ORDER = ["small", "medium", "large", "big"];
  const RECOMMENDED = "medium";
  const DAYS = 30.4;        // days in a month
  const GB_MONTH = 0.14;    // files, for each GB used
  const FILES_GB = 10;      // what a bot in daily use keeps
  // How long our own bot is awake on a day of work, with a 30-minute sleep (Dec 10-25, 2026: 9.7 h).
  const HOURS = 10;
  const PRO_CENTS = 1900, TRIAL_CENTS = 500, TRIAL_DAYS = 7;

  // A month in dollars: { hours, compute, files, total }.
  function month(size, hoursADay = HOURS, gb = FILES_GB) {
    const hours = hoursADay * DAYS;
    const compute = Math.round(hours * SIZES[size].perHour * 100) / 100;
    const files = Math.round(gb * GB_MONTH * 100) / 100;
    return { hours: Math.round(hours), compute, files, total: Math.round((compute + files) * 100) / 100 };
  }
  const usd = (n) => "$" + (Math.round(n * 100) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dollars = (cents) => "$" + (cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100));

  // Which half hours of a day the computer is awake for: three stretches (morning, afternoon,
  // evening) that grow until they meet. An array of 48 booleans.
  function day(hours) {
    const centers = [[10.5, 1], [15.5, 0.95], [21, 0.7]];
    const score = (i) => Math.min(...centers.map(([c, w]) => Math.abs(i / 2 + 0.25 - c) / w));
    const first = Array.from({ length: 48 }, (_, i) => i).sort((a, b) => score(a) - score(b)).slice(0, Math.round(hours * 2));
    const on = new Array(48).fill(false);
    for (const i of first) on[i] = true;
    return on;
  }
  function dayStrip(hours) {
    return `<div class="bk-day" role="img" aria-label="Awake about ${hours} hours of 24">${day(hours).map((on) => `<i${on ? ' class="on"' : ""}></i>`).join("")}</div>
      <div class="bk-hours" aria-hidden="true"><span>0:00</span><span>6:00</span><span>12:00</span><span>18:00</span><span>24:00</span></div>`;
  }

  // One cube for each vCPU, as in the calculator on lizard.build.
  const CUBE = `<symbol id="pc-cube" viewBox="26.4 84.3 47.2 52.6"><path d="M70.08 95.85L52.67 86.02C50.95 85.04 48.84 85.05 47.12 86.03L29.86 95.85C28.11 96.85 27.02 98.72 27.02 100.74V120.6C27.02 122.62 28.09 124.47 29.84 125.48L47.09 135.43C48.82 136.44 50.96 136.44 52.7 135.44L70.11 125.48C71.86 124.47 72.94 122.61 72.94 120.59V100.75C72.94 98.72 71.84 96.85 70.08 95.85Z" style="fill:var(--pc-cube-side)" stroke="white" vector-effect="non-scaling-stroke"></path><path d="M47.03 85.87C48.8 84.86 50.98 84.86 52.76 85.86L70.16 95.7C71.13 96.24 71.89 97.04 72.4 97.98L51.75 109.96C50.6 110.63 49.18 110.62 48.03 109.95L27.55 97.98C28.05 97.04 28.82 96.24 29.78 95.69L47.03 85.87Z" style="fill:var(--pc-cube-top)"></path><path d="M54.28 117.53C54.33 117.3 54.47 117.1 54.67 116.99L60.05 113.88C60.67 113.52 61.43 114.07 61.28 114.77C61.23 115 61.08 115.19 60.88 115.31L55.5 118.42C54.88 118.78 54.13 118.23 54.28 117.53Z" fill="#D9D9D9"></path><path d="M63.02 113.17C62.93 112.82 63.09 112.45 63.41 112.27L64.31 111.74C64.79 111.47 65.4 111.73 65.53 112.27C65.61 112.62 65.46 112.99 65.14 113.17L64.23 113.7C63.75 113.97 63.14 113.71 63.02 113.17Z" fill="#D9D9D9"></path><path d="M67.24 110.71C67.15 110.36 67.31 109.99 67.63 109.8L68.53 109.28C69.01 109 69.62 109.27 69.75 109.8C69.84 110.16 69.68 110.53 69.36 110.71L68.45 111.23C67.98 111.51 67.37 111.25 67.24 110.71Z" fill="#D9D9D9"></path><path d="M52.28 124.57C52.33 124.34 52.47 124.14 52.67 124.02L58.06 120.92C58.68 120.56 59.43 121.11 59.28 121.81C59.23 122.03 59.08 122.23 58.88 122.35L53.5 125.46C52.88 125.81 52.13 125.27 52.28 124.57Z" fill="#D9D9D9"></path><path d="M60.96 119.64C61.01 119.41 61.15 119.22 61.36 119.1L66.74 115.99C67.36 115.63 68.11 116.18 67.96 116.88C67.91 117.11 67.77 117.31 67.57 117.42L62.18 120.53C61.56 120.89 60.81 120.34 60.96 119.64Z" fill="#D9D9D9"></path></symbol>`;
  const CUBES = {
    small: `<svg class="bk-cubes" viewBox="0 0 184.42 131.77" aria-hidden="true" focusable="false"><use href="#pc-cube" x="53.69" y="31.43" width="47.2" height="52.6"></use><use href="#pc-cube" x="83.53" y="47.74" width="47.2" height="52.6"></use></svg>`,
    medium: `<svg class="bk-cubes" viewBox="0 0 184.42 131.77" aria-hidden="true" focusable="false"><use href="#pc-cube" x="68.61" y="23.27" width="47.2" height="52.6"></use><use href="#pc-cube" x="38.76" y="39.59" width="47.2" height="52.6"></use><use href="#pc-cube" x="98.46" y="39.59" width="47.2" height="52.6"></use><use href="#pc-cube" x="68.61" y="55.90" width="47.2" height="52.6"></use></svg>`,
    large: `<svg class="bk-cubes" viewBox="0 0 184.42 131.77" aria-hidden="true" focusable="false"><use href="#pc-cube" x="68.61" y="40.04" width="47.2" height="52.6"></use><use href="#pc-cube" x="38.76" y="56.36" width="47.2" height="52.6"></use><use href="#pc-cube" x="98.46" y="56.36" width="47.2" height="52.6"></use><use href="#pc-cube" x="68.61" y="6.50" width="47.2" height="52.6"></use><use href="#pc-cube" x="68.61" y="72.67" width="47.2" height="52.6"></use><use href="#pc-cube" x="38.76" y="22.82" width="47.2" height="52.6"></use><use href="#pc-cube" x="98.46" y="22.82" width="47.2" height="52.6"></use><use href="#pc-cube" x="68.61" y="39.13" width="47.2" height="52.6"></use></svg>`,
    big: `<svg class="bk-cubes" viewBox="0 0 224 160" aria-hidden="true" focusable="false"><use href="#pc-cube" x="58.55" y="37.84" width="47.2" height="52.6"></use><use href="#pc-cube" x="88.40" y="54.16" width="47.2" height="52.6"></use><use href="#pc-cube" x="28.70" y="54.16" width="47.2" height="52.6"></use><use href="#pc-cube" x="118.25" y="70.47" width="47.2" height="52.6"></use><use href="#pc-cube" x="58.55" y="70.47" width="47.2" height="52.6"></use><use href="#pc-cube" x="148.10" y="86.79" width="47.2" height="52.6"></use><use href="#pc-cube" x="88.40" y="86.79" width="47.2" height="52.6"></use><use href="#pc-cube" x="118.25" y="103.10" width="47.2" height="52.6"></use><use href="#pc-cube" x="58.55" y="4.30" width="47.2" height="52.6"></use><use href="#pc-cube" x="88.40" y="20.62" width="47.2" height="52.6"></use><use href="#pc-cube" x="28.70" y="20.62" width="47.2" height="52.6"></use><use href="#pc-cube" x="118.25" y="36.93" width="47.2" height="52.6"></use><use href="#pc-cube" x="58.55" y="36.93" width="47.2" height="52.6"></use><use href="#pc-cube" x="148.10" y="53.25" width="47.2" height="52.6"></use><use href="#pc-cube" x="88.40" y="53.25" width="47.2" height="52.6"></use><use href="#pc-cube" x="118.25" y="69.56" width="47.2" height="52.6"></use></svg>`,
  };
  function cubes(size) {
    if (!document.getElementById("pc-cube")) document.body.insertAdjacentHTML("beforeend", `<svg class="bk-defs" aria-hidden="true" focusable="false">${CUBE}</svg>`);
    return CUBES[size];
  }

  const line = (d) => `<svg class="bk-line" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const MARKS = {
    google: `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M23.5 12.27c0-.85-.08-1.67-.22-2.45H12v4.64h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.09 3.57-5.16 3.57-8.81Z"/><path fill="#34A853" d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3c-1.07.72-2.45 1.14-4.06 1.14-3.13 0-5.78-2.11-6.72-4.95H1.28v3.1A12 12 0 0 0 12 24Z"/><path fill="#FBBC05" d="M5.28 14.28a7.2 7.2 0 0 1 0-4.56v-3.1h-4a12 12 0 0 0 0 10.76l4-3.1Z"/><path fill="#EA4335" d="M12 4.77c1.76 0 3.34.61 4.59 1.8l3.43-3.44A11.5 11.5 0 0 0 12 0 12 12 0 0 0 1.28 6.62l4 3.1C6.22 6.88 8.87 4.77 12 4.77Z"/></svg>`,
    github: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .5C5.65.5.5 5.65.5 12a11.5 11.5 0 0 0 7.86 10.92c.58.1.79-.25.79-.56v-1.96c-3.2.7-3.87-1.54-3.87-1.54-.52-1.33-1.28-1.68-1.28-1.68-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.03 1.76 2.7 1.25 3.35.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.28 1.18-3.09-.12-.29-.51-1.46.11-3.04 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.16-1.18 3.16-1.18.63 1.58.23 2.75.12 3.04.74.8 1.18 1.83 1.18 3.09 0 4.42-2.7 5.4-5.26 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z"/></svg>`,
    claude: `<svg viewBox="0 0 125 125" fill="#D97757" aria-hidden="true"><path d="M54.375 118.75L56.125 111L58.125 101L59.75 93L61.25 83.125L62.125 79.875L62 79.625L61.375 79.75L53.875 90L42.5 105.375L33.5 114.875L31.375 115.75L27.625 113.875L28 110.375L30.125 107.375L42.5 91.5L50 81.625L54.875 76L54.75 75.25H54.5L21.5 96.75L15.625 97.5L13 95.125L13.375 91.25L14.625 90L24.5 83.125L49.125 69.375L49.5 68.125L49.125 67.5H47.875L43.75 67.25L29.75 66.875L17.625 66.375L5.75 65.75L2.75 65.125L0 61.375L0.25 59.5L2.75 57.875L6.375 58.125L14.25 58.75L26.125 59.5L34.75 60L47.5 61.375H49.5L49.75 60.5L49.125 60L48.625 59.5L36.25 51.25L23 42.5L16 37.375L12.25 34.75L10.375 32.375L9.625 27.125L13 23.375L17.625 23.75L18.75 24L23.375 27.625L33.25 35.25L46.25 44.875L48.125 46.375L49 45.875V45.5L48.125 44.125L41.125 31.375L33.625 18.375L30.25 13L29.375 9.75C29.0417 8.625 28.875 7.375 28.875 6L32.75 0.750006L34.875 0L40.125 0.750006L42.25 2.625L45.5 10L50.625 21.625L58.75 37.375L61.125 42.125L62.375 46.375L62.875 47.75H63.75V47L64.375 38L65.625 27.125L66.875 13.125L67.25 9.125L69.25 4.375L73.125 1.87501L76.125 3.25L78.625 6.875L78.25 9.125L76.875 18.75L73.875 33.875L72 44.125H73.125L74.375 42.75L79.5 36L88.125 25.25L91.875 21L96.375 16.25L99.25 14H104.625L108.5 19.875L106.75 26L101.25 33L96.625 38.875L90 47.75L86 54.875L86.375 55.375H87.25L102.125 52.125L110.25 50.75L119.75 49.125L124.125 51.125L124.625 53.125L122.875 57.375L112.625 59.875L100.625 62.25L82.75 66.5L82.5 66.625L82.75 67L90.75 67.75L94.25 68H102.75L118.5 69.125L122.625 71.875L125 75.125L124.625 77.75L118.25 80.875L109.75 78.875L89.75 74.125L83 72.5H82V73L87.75 78.625L98.125 88L111.25 100.125L111.875 103.125L110.25 105.625L108.5 105.375L97 96.625L92.5 92.75L82.5 84.375H81.875V85.25L84.125 88.625L96.375 107L97 112.625L96.125 114.375L92.875 115.5L89.5 114.875L82.25 104.875L74.875 93.5L68.875 83.375L68.25 83.875L64.625 121.625L63 123.5L59.25 125L56.125 122.625L54.375 118.75Z"></path></svg>`,
    codex: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"></path></svg>`,
    grok: `<svg viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" aria-hidden="true"><path d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815"/></svg>`,
    gemini: `<svg viewBox="0 0 24 24" fill="#8AB4F8" aria-hidden="true"><path d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z"/></svg>`,
    lizard: `<i class="bk-lizard" aria-hidden="true"></i>`,
    check: line('<path d="m5 12.5 4.6 4.500L19 7"/>'),
    moon: line('<path d="M20 14.500A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.500Z"/>'),
    file: line('<path d="M6 3.500h8l4.5 4.500v12.500H6ZM14 3.500V8h4.5"/>'),
    chip: line('<rect x="6.5" y="6.5" width="11" height="11" rx="2"/><path d="M10 3.500v3M14 3.500v3M10 17.500v3M14 17.500v3M3.5 10h3M3.5 14h3M17.5 10h3M17.5 14h3"/>'),
    card: line('<rect x="3" y="5.5" width="18" height="13" rx="2.5"/><path d="M3 10h18M7 15h3"/>'),
    down: line('<path d="m5 9 7 7 7-7"/>'),
    back: line('<path d="m14.5 5.5-6.5 6.5 6.5 6.5"/>'),
    out: line('<path d="M8 16 16.5 7.500M9.5 7.500h7v7"/>'),
    lock: line('<rect x="5" y="10.5" width="14" height="9.5" rx="2.5"/><path d="M8.5 10.500V8a3.5 3.5 0 0 1 7 0v2.5"/>'),
    clock: line('<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5.300l3.3 2"/>'),
  };

  window.BotKit = { SIZES, ORDER, RECOMMENDED, HOURS, FILES_GB, GB_MONTH, DAYS, PRO_CENTS, TRIAL_CENTS, TRIAL_DAYS, MARKS, month, usd, dollars, day, dayStrip, cubes };
})();
