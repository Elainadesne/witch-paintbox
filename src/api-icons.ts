/**
 * Hand-drawn brown-ink + watercolor icons for the two API configuration pages.
 * Model API follows SillyTavern's classic plug (🔌) convention; Image API pairs
 * it with a painter's palette and brush in the same 40×40 studio style.
 */

export function imageApiIcon(className = 'api-icon api-icon--image'): string {
  return `<svg class="${className}" viewBox="0 0 40 40" aria-hidden="true" focusable="false">
    <path class="api-wash" d="M8 27c2-8 10-16 19-14s9 12 1 17-22 5-20-3z"/>
    <path class="api-palette" d="M19.5 7.8C11.2 7.8 5.4 14 5.4 21.6c0 6.4 4.8 11.2 11.6 11.2 2.9 0 4.6-1.4 4.6-3.3 0-1.4-.7-2.2-.7-3.3 0-1.5 1.2-2.6 3.1-2.6h2.7c4.3 0 7-2.5 7-6.2 0-5.6-6.2-9.6-14.2-9.6z"/>
    <circle class="api-hole" cx="14.8" cy="27.2" r="2.1"/>
    <circle class="api-dot-gold" cx="11.6" cy="18.6" r="2.4"/>
    <circle class="api-dot-rose" cx="17.2" cy="13.2" r="2.3"/>
    <circle class="api-dot-teal" cx="24.2" cy="13.8" r="2.2"/>
    <path class="api-handle" d="M27.3 18.7 35.4 7.6c.7-1 2.2.1 1.4 1.1L29.1 20.1z"/>
    <path class="api-metal" d="M27.1 18.6 29.3 20.2 27.8 22.2 25.6 20.6z"/>
    <path class="api-tip" d="M25.6 20.6 27.8 22.2c-1.2 2.6-3.4 4.3-6 4.8 1.1-2.4 2.3-4.6 3.8-6.4z"/>
  </svg>`;
}

export function modelApiIcon(className = 'api-icon api-icon--model'): string {
  return `<svg class="${className}" viewBox="0 0 40 40" aria-hidden="true" focusable="false">
    <path class="api-wash" d="M16 9c7-4 16 0 17 7s-5 11-12 11-11-14-5-18z"/>
    <path class="api-cord" d="M12.2 27.8c-2.6 2.6-1.4 5.2-6 6.7"/>
    <path class="api-prong" d="M21 15.3 27.6 8.7c.9-.9 2.3.5 1.4 1.4L22.4 16.7z"/>
    <path class="api-prong" d="M25.6 19.9 32.2 13.3c.9-.9 2.3.5 1.4 1.4L27 21.3z"/>
    <path class="api-body" d="M15.6 14 26 24.4l-3.8 3.8a7.35 7.35 0 0 1-10.4-10.4z"/>
    <path class="api-metal" d="M17.2 11.4 28.6 22.8l-2.3 2.3L14.9 13.7z"/>
    <path class="api-highlight" d="M15.8 18.8c-1.2 1.3-1.4 3-.4 4.3"/>
    <circle class="api-spark" cx="33.5" cy="7.8" r="1.4"/>
  </svg>`;
}
