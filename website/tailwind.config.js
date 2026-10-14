/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        havells: '#E31E24',
        amber: { DEFAULT: '#F2A900' },
        ok: '#22C55E',
        ink: '#0E0E10',
        paper: '#F6F4EF',
      },
      fontFamily: {
        sans: ['Inter', 'system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'sans-serif'],
        display: ['Anton', 'Impact', 'Haettenschweiler', 'Arial Narrow Bold', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
      },
      transitionTimingFunction: {
        stage: 'cubic-bezier(0.4,0,0.2,1)',
      },
    },
  },
  plugins: [],
};
